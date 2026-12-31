import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import {
  BackgroundJobDisposedError,
  Service,
  makeWith,
  type CancelMatchingOptions,
  type Info,
  type Interface,
} from "@opencode-ai/core/background-job"
import { DrainGuard } from "@opencode-ai/core/drain-guard"
import { EventV2 } from "@opencode-ai/core/event"
import { Location } from "@opencode-ai/core/location"
import { Project } from "@opencode-ai/core/project"
import { AbsolutePath } from "@opencode-ai/core/schema"
import { NamedError } from "@opencode-ai/core/util/error"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { WorkspaceV2 } from "@opencode-ai/core/workspace"
import { Effect, Layer, Scope } from "effect"
import { WorkspaceRef } from "@/effect/instance-ref"
import type { InstanceContext } from "@/project/instance-context"
import { InstanceState } from "@/effect/instance-state"
import { RUNNER_INFRASTRUCTURE_ERROR_REF } from "@/effect/runner"
import { EventV2Bridge } from "@/event-v2-bridge"
import { SessionStatus } from "@/session/status"
import { SessionTreeActivity } from "@/session/tree-activity"
import { cancelSnapshot, shellTasks } from "@/tool/shell/tasks"

export {
  BackgroundJobDisposedError,
  Service,
  type CancelMatchMeta,
  type CancelMatchingOptions,
  type ExtendInput,
  type Info,
  type Interface,
  type StartInput,
  type Status,
  type WaitInput,
  type WaitResult,
} from "@opencode-ai/core/background-job"

const domainBackgroundAdapters = new Map<string | symbol, Set<ReadonlySet<Interface>>>()

function allDomainRegistries(token: string | symbol): ReadonlyArray<Interface> {
  const sets = domainBackgroundAdapters.get(token)
  if (!sets) return []
  return [...sets].flatMap((s) => [...s])
}

function toJobLocation(ctx: InstanceContext, ws: WorkspaceV2.ID | undefined): Location.Info {
  return new Location.Info({
    directory: AbsolutePath.make(ctx.directory),
    ...(ws ? { workspaceID: ws } : {}),
    project: {
      id: Project.ID.make(ctx.project.id),
      directory: AbsolutePath.make(ctx.worktree),
    },
  })
}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const activity = yield* SessionTreeActivity.Service
    const events = yield* EventV2Bridge.Service
    yield* SessionStatus.Service

    const gen = yield* activity.beginGeneration("background-job")
    const domainToken = EventV2.domainTokenOf(events)
    const registries = new Set<Interface>()
    let drainStarted = false
    let generationReleased = false
    let unregistered = false

    const unregisterDomainAdapter = () => {
      if (unregistered) return
      unregistered = true
      const set = domainBackgroundAdapters.get(domainToken)
      if (!set) return
      set.delete(registries)
      if (set.size === 0) domainBackgroundAdapters.delete(domainToken)
    }

    const retireDomainAdapterIfUnused = () => {
      if (!generationReleased || registries.size > 0) return
      unregisterDomainAdapter()
    }

    yield* Effect.acquireRelease(
      Effect.sync(() => {
        let set = domainBackgroundAdapters.get(domainToken)
        if (!set) {
          set = new Set()
          domainBackgroundAdapters.set(domainToken, set)
        }
        set.add(registries)
      }),
      () =>
        Effect.sync(() => {
          if (!drainStarted) {
            generationReleased = true
            retireDomainAdapterIfUnused()
          }
        }),
    ).pipe(Scope.provide(gen.scope))

    const prepareLease = Effect.fn("BackgroundJobAdapter.prepareLease")(function* (info: Info) {
      if (activity.isShuttingDown()) {
        return yield* Effect.die(new Error("SessionTreeActivity is shutting down"))
      }
      const ctx = yield* InstanceState.context
      const ws = yield* WorkspaceRef
      const jobLocation = toJobLocation(ctx, ws)
      const capturedShellEntry = info.type === "shell" ? shellTasks.get(info.id) : undefined
      const cleanupShellTask =
        capturedShellEntry !== undefined
          ? () => {
              if (shellTasks.get(info.id) === capturedShellEntry) shellTasks.delete(info.id)
            }
          : undefined
      const resolved = yield* activity.resolveJobRoot(info)
      if (resolved === undefined) {
        if (cleanupShellTask === undefined) return undefined
        return () => ({ release: () => {}, onCleanup: cleanupShellTask })
      }
      return () => {
        const handle = activity.tryAcquireSync(resolved.rootID, resolved.sessionID, {
          ancestors: resolved.ancestors,
        })
        if (!handle) return undefined
        return {
          release: handle.release,
          ancestors: resolved.ancestors,
          ...(cleanupShellTask !== undefined ? { onCleanup: cleanupShellTask } : {}),
          onDisposed: () => {
            events.publishSync(
              SessionV1.Event.Error,
              {
                sessionID: resolved.sessionID,
                error: new NamedError.Unknown({
                  message: "Background job interrupted by instance disposal",
                  ref: RUNNER_INFRASTRUCTURE_ERROR_REF,
                }).toObject(),
              },
              { location: jobLocation },
            )
          },
        }
      }
    })

    const state = yield* InstanceState.makeSync<Interface>(
      (_ctx, entryScope) =>
        Effect.gen(function* () {
          let reg: Interface | undefined
          let settled = false
          // Retain retiring registries in `registries` (and `domainBackgroundAdapters`) until
          // every live job lifecycle physically settles so cross-instance cancelMatching discovers them.
          const removeReg = () => {
            settled = true
            if (reg !== undefined) registries.delete(reg)
            retireDomainAdapterIfUnused()
          }
          reg = yield* makeWith({
            domainToken,
            prepareLease,
            onPendingDrain: gen.trackPendingDrain,
            onSettledEmpty: removeReg,
            cancelOutput: (job) =>
              job.type === "shell"
                ? cancelSnapshot(job.id, typeof job.metadata?.sessionId === "string" ? job.metadata.sessionId : undefined)
                : undefined,
          }).pipe(Scope.provide(entryScope))
          if (!settled) registries.add(reg)
          return reg
        }),
      {
        startDrain: (drain) => {
          const accepted = gen.startDrain(
            drain.pipe(
              Effect.ensuring(
                Effect.sync(() => {
                  generationReleased = true
                  retireDomainAdapterIfUnused()
                }),
              ),
            ),
          )
          if (accepted) drainStarted = true
          return accepted
        },
        onPendingDrain: gen.trackPendingDrain,
      },
    ).pipe(Scope.provide(gen.scope))

    const list: Interface["list"] = Effect.fn("BackgroundJobAdapter.list")(function* () {
      const reg = yield* state.peek()
      if (!reg) return []
      return yield* reg.list()
    })

    const listAll: Interface["listAll"] = Effect.fn("BackgroundJobAdapter.listAll")(function* () {
      const lists = yield* Effect.forEach(allDomainRegistries(domainToken), (reg) => reg.list(), {
        concurrency: "unbounded",
      })
      return lists.flat()
    })

    const snapshotTokens: Interface["snapshotTokens"] = Effect.fn("BackgroundJobAdapter.snapshotTokens")(function* (
      match,
    ) {
      const sets = yield* Effect.forEach(allDomainRegistries(domainToken), (reg) => reg.snapshotTokens(match), {
        concurrency: "unbounded",
      })
      const out = new Set<object>()
      for (const s of sets) {
        for (const t of s) out.add(t)
      }
      return out
    })

    const get: Interface["get"] = Effect.fn("BackgroundJobAdapter.get")(function* (id) {
      const reg = yield* state.peek()
      if (!reg) return undefined
      return yield* reg.get(id)
    })

    const start: Interface["start"] = Effect.fn("BackgroundJobAdapter.start")(function* (input) {
      yield* DrainGuard.assertNotInSqlTransaction("BackgroundJob.start")
      const reg = yield* state.get({ forAdmission: true })
      if (!reg) return yield* Effect.die(new BackgroundJobDisposedError({ id: input.id ?? "unknown" }))
      return yield* reg.start(input)
    })

    const extend: Interface["extend"] = Effect.fn("BackgroundJobAdapter.extend")(function* (input) {
      yield* DrainGuard.assertNotInSqlTransaction("BackgroundJob.extend")
      const reg = yield* state.peek()
      if (!reg) return false
      return yield* reg.extend(input)
    })

    const wait: Interface["wait"] = Effect.fn("BackgroundJobAdapter.wait")(function* (input) {
      yield* DrainGuard.assertNotInSqlTransaction("BackgroundJob.wait")
      const reg = yield* state.peek()
      if (!reg) return { timedOut: false }
      return yield* reg.wait(input)
    })

    const cancel: Interface["cancel"] = Effect.fn("BackgroundJobAdapter.cancel")(function* (id, cancelOpts) {
      yield* DrainGuard.assertNotInSqlTransaction("BackgroundJob.cancel")
      const reg = yield* state.peek()
      if (!reg) return undefined
      return yield* reg.cancel(id, cancelOpts)
    })

    const cancelMatching: Interface["cancelMatching"] = Effect.fn("BackgroundJobAdapter.cancelMatching")(function* (
      match,
      cancelOpts,
    ) {
      yield* DrainGuard.assertNotInSqlTransaction("BackgroundJob.cancelMatching")
      const results = yield* Effect.forEach(
        allDomainRegistries(domainToken),
        (reg) => reg.cancelMatching(match, cancelOpts),
        { concurrency: "unbounded" },
      )
      return results.flat()
    })

    return Service.of({ list, listAll, snapshotTokens, get, start, extend, wait, cancel, cancelMatching })
  }),
)

export const node = LayerNode.make({
  service: Service,
  layer,
  deps: [SessionTreeActivity.node, EventV2Bridge.node, SessionStatus.node],
})

export * as BackgroundJob from "./job"
