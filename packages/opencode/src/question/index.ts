import path from "node:path"
import { Context, Deferred, Effect, Layer, Schema, Scope } from "effect"
import { EventV2 } from "@opencode-ai/core/event"
import { Flag } from "@opencode-ai/core/flag/flag"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Location } from "@opencode-ai/core/location"
import { Project } from "@opencode-ai/core/project"
import { AbsolutePath } from "@opencode-ai/core/schema"
import { QuestionV1 } from "@opencode-ai/schema/question-v1"
import { WorkspaceV2 } from "@opencode-ai/core/workspace"
import { CanonicalDirectoryRef, provideWorkspace } from "@/effect/instance-ref"
import { InstanceState } from "@/effect/instance-state"
import { EventV2Bridge } from "@/event-v2-bridge"
import type { InstanceContext } from "@/project/instance-context"
import { SessionID } from "../session/schema"
import { QuestionID } from "./schema"

export const Option = QuestionV1.Option
export type Option = typeof Option.Type
export const Info = QuestionV1.Info
export type Info = typeof Info.Type
export const Prompt = QuestionV1.Prompt
export type Prompt = typeof Prompt.Type
export const Tool = QuestionV1.Tool
export type Tool = typeof Tool.Type
export const Request = QuestionV1.Request
export type Request = typeof Request.Type
export const Answer = QuestionV1.Answer
export type Answer = typeof Answer.Type
export const Reply = QuestionV1.Reply
export type Reply = typeof Reply.Type
export const Replied = QuestionV1.Replied
export const Rejected = QuestionV1.Rejected
export const Event = QuestionV1.Event

export class RejectedError extends Schema.TaggedErrorClass<RejectedError>()("QuestionRejectedError", {}) {
  override get message() {
    return "The user dismissed this question"
  }
}

export class NotFoundError extends Schema.TaggedErrorClass<NotFoundError>()("Question.NotFoundError", {
  requestID: QuestionID,
}) {}

interface PendingEntry {
  readonly info: Request
  readonly location: Location.Info
  readonly deferred: Deferred.Deferred<ReadonlyArray<Answer>, RejectedError>
}

function toQuestionLocation(ctx: InstanceContext, ws: WorkspaceV2.ID | undefined): Location.Info {
  return new Location.Info({
    directory: AbsolutePath.make(ctx.directory),
    ...(ws ? { workspaceID: ws } : {}),
    project: {
      id: Project.ID.make(ctx.project.id),
      directory: AbsolutePath.make(ctx.worktree),
    },
  })
}

interface State {
  readonly canonicalDirectory: string
  readonly pendingByWs: Map<string, Map<QuestionID, PendingEntry>>
  disposed: boolean
}

const DEFAULT_WS_KEY = ""
const domainQuestionStates = new Map<string | symbol, Set<State>>()

function canonicalDir(directory: string): string {
  try {
    return FSUtil.resolve(directory)
  } catch {
    return path.resolve(directory)
  }
}

function wsBucketKey(ws: WorkspaceV2.ID | undefined): string {
  return ws ?? DEFAULT_WS_KEY
}

function getPendingBucket(state: State, wsKey: string): Map<QuestionID, PendingEntry> {
  const existing = state.pendingByWs.get(wsKey)
  if (existing !== undefined) return existing
  const created = new Map<QuestionID, PendingEntry>()
  state.pendingByWs.set(wsKey, created)
  return created
}

function matchingDomainStates(
  domainToken: string | symbol,
  callerCanon: string,
  ws: WorkspaceV2.ID | undefined,
): ReadonlyArray<State> {
  const states = domainQuestionStates.get(domainToken)
  if (!states) return []
  const out: State[] = []
  for (const s of states) {
    if (s.disposed) continue
    if (ws !== undefined || s.canonicalDirectory === callerCanon) out.push(s)
  }
  return out
}

export interface Interface {
  readonly ask: (input: {
    sessionID: SessionID
    questions: ReadonlyArray<Info>
    tool?: Tool
  }) => Effect.Effect<ReadonlyArray<Answer>, RejectedError>
  readonly reply: (input: {
    requestID: QuestionID
    answers: ReadonlyArray<Answer>
  }) => Effect.Effect<void, NotFoundError>
  readonly reject: (requestID: QuestionID) => Effect.Effect<void, NotFoundError>
  readonly list: () => Effect.Effect<ReadonlyArray<Request>>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/Question") {}

export const makeLayer = (nextID: () => QuestionID = QuestionID.ascending) =>
  Layer.effect(
    Service,
    Effect.gen(function* () {
      const events = yield* EventV2Bridge.Service
      const domainToken = EventV2.domainTokenOf(events)

      const resolveEffectiveWs = Effect.gen(function* () {
        if (Flag.OPENCODE_WORKSPACE_ID) return WorkspaceV2.ID.make(Flag.OPENCODE_WORKSPACE_ID)
        return yield* InstanceState.workspaceID
      })

      const resolveCallerCanon = Effect.gen(function* () {
        const ctx = yield* InstanceState.context
        const pinned = yield* CanonicalDirectoryRef
        if (pinned !== undefined && pinned.directory === ctx.directory) return pinned.canonicalDirectory
        return canonicalDir(ctx.directory)
      })

      const state = yield* InstanceState.makeSync<State>((ctx, entryScope) =>
        Effect.gen(function* () {
          const pinned = yield* CanonicalDirectoryRef
          const canon = pinned !== undefined && pinned.directory === ctx.directory ? pinned.canonicalDirectory : canonicalDir(ctx.directory)
          const s: State = {
            canonicalDirectory: canon,
            pendingByWs: new Map(),
            disposed: false,
          }
          let domainSet = domainQuestionStates.get(domainToken)
          if (!domainSet) {
            domainSet = new Set()
            domainQuestionStates.set(domainToken, domainSet)
          }
          domainSet.add(s)

          yield* Scope.addFinalizer(
            entryScope,
            Effect.gen(function* () {
              s.disposed = true
              const set = domainQuestionStates.get(domainToken)
              set?.delete(s)
              if (set?.size === 0) domainQuestionStates.delete(domainToken)
              const pending: PendingEntry[] = []
              for (const bucket of s.pendingByWs.values()) {
                for (const item of bucket.values()) pending.push(item)
                bucket.clear()
              }
              s.pendingByWs.clear()
              for (const item of pending) {
                yield* Deferred.fail(item.deferred, new RejectedError()).pipe(Effect.ignore)
              }
            }),
          )

          return s
        }),
      )

      const ask: Interface["ask"] = Effect.fn("Question.ask")(function* (input) {
        const local = yield* state.get({ forAdmission: true })
        if (!local) return yield* new RejectedError()
        const ws = yield* resolveEffectiveWs
        const wsKey = wsBucketKey(ws)
        const callerCanon = yield* resolveCallerCanon
        const id = nextID()
        yield* Effect.logInfo("asking", { id, questions: input.questions.length })

        const ctx = yield* InstanceState.context
        const location = toQuestionLocation(ctx, ws)
        const deferred = yield* Deferred.make<ReadonlyArray<Answer>, RejectedError>()
        const info: Request = {
          id,
          sessionID: input.sessionID,
          questions: input.questions,
          tool: input.tool,
        }
        const entry: PendingEntry = { info, location, deferred }
        return yield* Effect.uninterruptibleMask((restore) =>
          Effect.gen(function* () {
            if (local.disposed) return yield* new RejectedError()
            if (matchingDomainStates(domainToken, callerCanon, ws).some((s) => s.pendingByWs.get(wsKey)?.has(id) === true)) {
              return yield* new RejectedError()
            }
            const bucket = getPendingBucket(local, wsKey)
            bucket.set(id, entry)
            return yield* restore(
              provideWorkspace(ws, events.publish(Event.Asked, info)).pipe(Effect.andThen(Deferred.await(deferred))),
            ).pipe(
              Effect.ensuring(
                Effect.sync(() => {
                  if (bucket.get(id) === entry) bucket.delete(id)
                  if (local.pendingByWs.get(wsKey) === bucket && bucket.size === 0) local.pendingByWs.delete(wsKey)
                }),
              ),
            )
          }),
        )
      })

      const takePending = (
        requestID: QuestionID,
        callerCanon: string,
        ws: WorkspaceV2.ID | undefined,
      ): PendingEntry | undefined => {
        const wsKey = wsBucketKey(ws)
        for (const s of matchingDomainStates(domainToken, callerCanon, ws)) {
          const bucket = s.pendingByWs.get(wsKey)
          const existing = bucket?.get(requestID)
          if (bucket === undefined || existing === undefined) continue
          bucket.delete(requestID)
          if (s.pendingByWs.get(wsKey) === bucket && bucket.size === 0) s.pendingByWs.delete(wsKey)
          return existing
        }
        return undefined
      }

      const reply: Interface["reply"] = Effect.fn("Question.reply")(function* (input) {
        const ws = yield* resolveEffectiveWs
        const callerCanon = yield* resolveCallerCanon
        return yield* Effect.uninterruptibleMask((restore) =>
          Effect.gen(function* () {
            const existing = takePending(input.requestID, callerCanon, ws)
            if (!existing) {
              yield* Effect.logWarning("reply for unknown request", { requestID: input.requestID })
              return yield* new NotFoundError({ requestID: input.requestID })
            }
            yield* restore(
              Effect.logInfo("replied", { requestID: input.requestID, answers: input.answers }).pipe(
                Effect.andThen(
                  provideWorkspace(
                    ws,
                    events.publish(
                      Event.Replied,
                      {
                        sessionID: existing.info.sessionID,
                        requestID: existing.info.id,
                        answers: input.answers.map((a) => [...a]),
                      },
                      { location: existing.location },
                    ),
                  ),
                ),
              ),
            ).pipe(Effect.ensuring(Deferred.succeed(existing.deferred, input.answers).pipe(Effect.ignore)))
          }),
        )
      })

      const reject: Interface["reject"] = Effect.fn("Question.reject")(function* (requestID) {
        const ws = yield* resolveEffectiveWs
        const callerCanon = yield* resolveCallerCanon
        return yield* Effect.uninterruptibleMask((restore) =>
          Effect.gen(function* () {
            const existing = takePending(requestID, callerCanon, ws)
            if (!existing) {
              yield* Effect.logWarning("reject for unknown request", { requestID })
              return yield* new NotFoundError({ requestID })
            }
            yield* restore(
              Effect.logInfo("rejected", { requestID }).pipe(
                Effect.andThen(
                  provideWorkspace(
                    ws,
                    events.publish(
                      Event.Rejected,
                      {
                        sessionID: existing.info.sessionID,
                        requestID: existing.info.id,
                      },
                      { location: existing.location },
                    ),
                  ),
                ),
              ),
            ).pipe(Effect.ensuring(Deferred.fail(existing.deferred, new RejectedError()).pipe(Effect.ignore)))
          }),
        )
      })

      const list: Interface["list"] = Effect.fn("Question.list")(function* () {
        const ws = yield* resolveEffectiveWs
        const wsKey = wsBucketKey(ws)
        const callerCanon = yield* resolveCallerCanon
        const out: Request[] = []
        for (const s of matchingDomainStates(domainToken, callerCanon, ws)) {
          const b = s.pendingByWs.get(wsKey)
          if (!b) continue
          for (const item of b.values()) out.push(item.info)
        }
        return out
      })

      return Service.of({ ask, reply, reject, list })
    }),
  )

const layer = makeLayer()

export const node = LayerNode.make({ service: Service, layer: layer, deps: [EventV2Bridge.node] })

export * as Question from "."
