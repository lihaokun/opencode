import os from "os"
import path from "node:path"
import { Context, Deferred, Effect, Layer, Scope } from "effect"
import { EventV2 } from "@opencode-ai/core/event"
import { Flag } from "@opencode-ai/core/flag/flag"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Location } from "@opencode-ai/core/location"
import { Project } from "@opencode-ai/core/project"
import { AbsolutePath } from "@opencode-ai/core/schema"
import { Wildcard } from "@opencode-ai/core/util/wildcard"
import { ConfigPermissionV1 } from "@opencode-ai/core/v1/config/permission"
import { PermissionV1 } from "@opencode-ai/core/v1/permission"
import { WorkspaceV2 } from "@opencode-ai/core/workspace"
import { CanonicalDirectoryRef, provideWorkspace } from "@/effect/instance-ref"
import { InstanceState } from "@/effect/instance-state"
import { EventV2Bridge } from "@/event-v2-bridge"
import type { InstanceContext } from "@/project/instance-context"

export const Event = PermissionV1.Event

export interface Interface {
  readonly ask: (input: PermissionV1.AskInput) => Effect.Effect<void, PermissionV1.Error>
  readonly reply: (input: PermissionV1.ReplyInput) => Effect.Effect<void, PermissionV1.NotFoundError>
  readonly list: () => Effect.Effect<ReadonlyArray<PermissionV1.Request>>
}

interface PendingEntry {
  readonly info: PermissionV1.Request
  readonly ruleset: PermissionV1.Ruleset
  readonly location: Location.Info
  readonly deferred: Deferred.Deferred<void, PermissionV1.RejectedError | PermissionV1.CorrectedError>
}

function toPermissionLocation(ctx: InstanceContext, ws: WorkspaceV2.ID | undefined): Location.Info {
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
  readonly pendingByWs: Map<string, Map<PermissionV1.ID, PendingEntry>>
  readonly approvedByWs: Map<string, PermissionV1.Rule[]>
  disposed: boolean
}

const DEFAULT_WS_KEY = ""
const domainPermissionStates = new Map<string | symbol, Set<State>>()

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

function getPendingBucket(state: State, wsKey: string): Map<PermissionV1.ID, PendingEntry> {
  const existing = state.pendingByWs.get(wsKey)
  if (existing !== undefined) return existing
  const created = new Map<PermissionV1.ID, PendingEntry>()
  state.pendingByWs.set(wsKey, created)
  return created
}

function getApprovedBucket(state: State, wsKey: string): PermissionV1.Rule[] {
  const existing = state.approvedByWs.get(wsKey)
  if (existing !== undefined) return existing
  const created: PermissionV1.Rule[] = []
  state.approvedByWs.set(wsKey, created)
  return created
}

function matchingDomainStates(
  domainToken: string | symbol,
  callerCanon: string,
  ws: WorkspaceV2.ID | undefined,
): ReadonlyArray<State> {
  const states = domainPermissionStates.get(domainToken)
  if (!states) return []
  const out: State[] = []
  for (const s of states) {
    if (s.disposed) continue
    if (ws !== undefined || s.canonicalDirectory === callerCanon) out.push(s)
  }
  return out
}

export function evaluate(permission: string, pattern: string, ...rulesets: PermissionV1.Ruleset[]): PermissionV1.Rule {
  return (
    rulesets
      .flat()
      .findLast((rule) => Wildcard.match(permission, rule.permission) && Wildcard.match(pattern, rule.pattern)) ?? {
      action: "ask",
      permission,
      pattern: "*",
    }
  )
}

export class Service extends Context.Service<Service, Interface>()("@opencode/Permission") {}

const layer = Layer.effect(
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
          approvedByWs: new Map(),
          disposed: false,
        }
        let domainSet = domainPermissionStates.get(domainToken)
        if (!domainSet) {
          domainSet = new Set()
          domainPermissionStates.set(domainToken, domainSet)
        }
        domainSet.add(s)

        yield* Scope.addFinalizer(
          entryScope,
          Effect.gen(function* () {
            s.disposed = true
            const set = domainPermissionStates.get(domainToken)
            set?.delete(s)
            if (set?.size === 0) domainPermissionStates.delete(domainToken)
            const pending: PendingEntry[] = []
            for (const bucket of s.pendingByWs.values()) {
              for (const item of bucket.values()) pending.push(item)
              bucket.clear()
            }
            s.pendingByWs.clear()
            s.approvedByWs.clear()
            for (const item of pending) {
              yield* Deferred.fail(item.deferred, new PermissionV1.RejectedError()).pipe(Effect.ignore)
            }
          }),
        )

        return s
      }),
    )

    const ask = Effect.fn("Permission.ask")(function* (input: PermissionV1.AskInput) {
      const local = yield* state.get({ forAdmission: true })
      if (!local) return yield* new PermissionV1.RejectedError()
      const ws = yield* resolveEffectiveWs
      const wsKey = wsBucketKey(ws)
      const callerCanon = yield* resolveCallerCanon
      const domainApproved = matchingDomainStates(domainToken, callerCanon, ws).flatMap(
        (s) => s.approvedByWs.get(wsKey) ?? [],
      )
      const ruleset = input.ruleset
      let needsAsk = false

      for (const pattern of input.patterns) {
        const baseRule = evaluate(input.permission, pattern, ruleset)
        const rule = baseRule.action === "ask" ? evaluate(input.permission, pattern, ruleset, domainApproved) : baseRule
        yield* Effect.logInfo("evaluated", { permission: input.permission, pattern, action: rule })
        if (rule.action === "deny") {
          return yield* new PermissionV1.DeniedError({
            ruleset: ruleset.filter((r) => Wildcard.match(input.permission, r.permission)),
          })
        }
        if (rule.action === "allow") continue
        needsAsk = true
      }

      if (!needsAsk) return

      const id = input.id ?? PermissionV1.ID.ascending()
      const info: PermissionV1.Request = {
        id,
        sessionID: input.sessionID,
        permission: input.permission,
        patterns: input.patterns,
        metadata: input.metadata,
        always: input.always,
        tool: input.tool,
      }
      yield* Effect.logInfo("asking", { id, permission: info.permission, patterns: info.patterns })

      const ctx = yield* InstanceState.context
      const location = toPermissionLocation(ctx, ws)
      const deferred = yield* Deferred.make<void, PermissionV1.RejectedError | PermissionV1.CorrectedError>()
      const entry: PendingEntry = { info, ruleset, location, deferred }
      return yield* Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          if (local.disposed) return yield* new PermissionV1.RejectedError()
          if (matchingDomainStates(domainToken, callerCanon, ws).some((s) => s.pendingByWs.get(wsKey)?.has(id) === true)) {
            return yield* new PermissionV1.RejectedError()
          }
          const currentApproved = matchingDomainStates(domainToken, callerCanon, ws).flatMap(
            (s) => s.approvedByWs.get(wsKey) ?? [],
          )
          const stillNeedsAsk = input.patterns.some((pattern) => {
            const baseRule = evaluate(input.permission, pattern, ruleset)
            const rule =
              baseRule.action === "ask" ? evaluate(input.permission, pattern, ruleset, currentApproved) : baseRule
            return rule.action !== "allow"
          })
          if (!stillNeedsAsk) return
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

    const reply = Effect.fn("Permission.reply")(function* (input: PermissionV1.ReplyInput) {
      const ws = yield* resolveEffectiveWs
      const wsKey = wsBucketKey(ws)
      const callerCanon = yield* resolveCallerCanon
      const candidates = matchingDomainStates(domainToken, callerCanon, ws)

      return yield* Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          let targetState: State | undefined
          let existing: PendingEntry | undefined
          for (const s of candidates) {
            const hit = s.pendingByWs.get(wsKey)?.get(input.requestID)
            if (hit === undefined) continue
            targetState = s
            existing = hit
            break
          }
          if (!targetState || !existing) {
            return yield* new PermissionV1.NotFoundError({ requestID: input.requestID })
          }

          const bucket = targetState.pendingByWs.get(wsKey)
          if (bucket !== undefined && bucket.get(input.requestID) === existing) {
            bucket.delete(input.requestID)
            if (targetState.pendingByWs.get(wsKey) === bucket && bucket.size === 0) {
              targetState.pendingByWs.delete(wsKey)
            }
          }

          // Synchronously claim primary AND all eligible cascade entries before the first publication,
          // then install one settlement finalizer covering every claimed deferred before restoring.
          const cascaded: PendingEntry[] = []
          if (input.reply === "reject") {
            for (const s of matchingDomainStates(domainToken, callerCanon, ws)) {
              const b = s.pendingByWs.get(wsKey)
              if (!b) continue
              for (const [id, item] of [...b.entries()]) {
                if (item.info.sessionID !== existing.info.sessionID) continue
                if (b.get(id) !== item) continue
                b.delete(id)
                cascaded.push(item)
              }
              if (s.pendingByWs.get(wsKey) === b && b.size === 0) s.pendingByWs.delete(wsKey)
            }
          }
          if (input.reply === "always") {
            if (!targetState.disposed) {
              const approved = getApprovedBucket(targetState, wsKey)
              for (const pattern of existing.info.always) {
                approved.push({
                  permission: existing.info.permission,
                  pattern,
                  action: "allow",
                })
              }
            }
            const liveStates = matchingDomainStates(domainToken, callerCanon, ws)
            const domainApproved = liveStates.flatMap((s) => s.approvedByWs.get(wsKey) ?? [])
            for (const s of liveStates) {
              const b = s.pendingByWs.get(wsKey)
              if (!b) continue
              for (const [id, item] of [...b.entries()]) {
                if (item.info.sessionID !== existing.info.sessionID) continue
                const ok = item.info.patterns.every((pattern) => {
                  const baseRule = evaluate(item.info.permission, pattern, item.ruleset)
                  const finalRule =
                    baseRule.action === "ask"
                      ? evaluate(item.info.permission, pattern, item.ruleset, domainApproved)
                      : baseRule
                  return finalRule.action === "allow"
                })
                if (!ok || b.get(id) !== item) continue
                b.delete(id)
                cascaded.push(item)
              }
              if (s.pendingByWs.get(wsKey) === b && b.size === 0) s.pendingByWs.delete(wsKey)
            }
          }

          const settleExisting =
            input.reply === "reject"
              ? Deferred.fail(
                  existing.deferred,
                  input.message
                    ? new PermissionV1.CorrectedError({ feedback: input.message })
                    : new PermissionV1.RejectedError(),
                ).pipe(Effect.ignore)
              : Deferred.succeed(existing.deferred, undefined).pipe(Effect.ignore)

          const settleCascadedItem = (item: PendingEntry) =>
            input.reply === "reject"
              ? Deferred.fail(item.deferred, new PermissionV1.RejectedError()).pipe(Effect.ignore)
              : Deferred.succeed(item.deferred, undefined).pipe(Effect.ignore)

          const settleAll = settleExisting.pipe(
            Effect.andThen(Effect.forEach(cascaded, settleCascadedItem, { discard: true })),
          )

          yield* restore(
            provideWorkspace(
              ws,
              events.publish(
                Event.Replied,
                {
                  sessionID: existing.info.sessionID,
                  requestID: existing.info.id,
                  reply: input.reply,
                },
                { location: existing.location },
              ),
            ).pipe(
              Effect.andThen(settleExisting),
              Effect.andThen(
                Effect.forEach(
                  cascaded,
                  (item) =>
                    provideWorkspace(
                      ws,
                      events.publish(
                        Event.Replied,
                        {
                          sessionID: item.info.sessionID,
                          requestID: item.info.id,
                          reply: input.reply,
                        },
                        { location: item.location },
                      ),
                    ).pipe(Effect.andThen(settleCascadedItem(item))),
                  { discard: true },
                ),
              ),
            ),
          ).pipe(Effect.ensuring(settleAll))
        }),
      )
    })

    const list = Effect.fn("Permission.list")(function* () {
      const ws = yield* resolveEffectiveWs
      const wsKey = wsBucketKey(ws)
      const callerCanon = yield* resolveCallerCanon
      const out: PermissionV1.Request[] = []
      for (const s of matchingDomainStates(domainToken, callerCanon, ws)) {
        const b = s.pendingByWs.get(wsKey)
        if (!b) continue
        for (const item of b.values()) out.push(item.info)
      }
      return out
    })

    return Service.of({ ask, reply, list })
  }),
)

function expand(pattern: string): string {
  if (pattern.startsWith("~/")) return os.homedir() + pattern.slice(1)
  if (pattern === "~") return os.homedir()
  if (pattern.startsWith("$HOME/")) return os.homedir() + pattern.slice(5)
  if (pattern.startsWith("$HOME")) return os.homedir() + pattern.slice(5)
  return pattern
}

export const LEGACY_AGENT_PERMISSION_KEY = "task"
export const AGENT_PERMISSION_KEY = "agent"

function rulesFor(permission: string, value: ConfigPermissionV1.Info[string]): PermissionV1.Rule[] {
  if (typeof value === "string") return [{ permission, action: value, pattern: "*" }]
  return Object.entries(value).map(([pattern, action]) => ({ permission, pattern: expand(pattern), action }))
}

export function fromConfig(permission: ConfigPermissionV1.Info) {
  const canonical = permission[AGENT_PERMISSION_KEY]
  const explicitPatterns = new Set(
    canonical === undefined ? [] : rulesFor(AGENT_PERMISSION_KEY, canonical).map((rule) => rule.pattern),
  )

  const ruleset: PermissionV1.Rule[] = []
  for (const [key, value] of Object.entries(permission)) {
    if (key === LEGACY_AGENT_PERMISSION_KEY) {
      ruleset.push(...rulesFor(AGENT_PERMISSION_KEY, value).filter((rule) => !explicitPatterns.has(rule.pattern)))
      continue
    }
    ruleset.push(...rulesFor(key, value))
  }
  return ruleset
}

export function merge(...rulesets: PermissionV1.Ruleset[]): PermissionV1.Rule[] {
  return rulesets.flat()
}

export function disabled(tools: string[], ruleset: PermissionV1.Ruleset): Set<string> {
  const edits = ["edit", "write"]
  const reads = ["list_mcp_resources", "list_mcp_resource_templates", "read_mcp_resource"]
  const aliases: Record<string, string> = {
    agent_status: "agent_list",
  }
  const shellTools = new Set(["shell_output", "shell_kill"])
  return new Set(
    tools.filter((tool) => {
      const permission = edits.includes(tool) ? "edit" : reads.includes(tool) ? "read" : (aliases[tool] ?? tool)
      const rule = ruleset.findLast((rule) =>
        shellTools.has(tool)
          ? Wildcard.match(tool, rule.permission) || Wildcard.match("bash", rule.permission)
          : Wildcard.match(permission, rule.permission),
      )
      return rule?.pattern === "*" && rule.action === "deny"
    }),
  )
}

export function visibleTools<T>(tools: Record<string, T>, ruleset: PermissionV1.Ruleset): Record<string, T> {
  const hidden = disabled(Object.keys(tools), ruleset)
  return Object.fromEntries(Object.entries(tools).filter(([name]) => !hidden.has(name)))
}

export const node = LayerNode.make({ service: Service, layer: layer, deps: [EventV2Bridge.node] })

export * as Permission from "."
