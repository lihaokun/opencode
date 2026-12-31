import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Location } from "@opencode-ai/core/location"
import { Project } from "@opencode-ai/core/project"
import { AbsolutePath } from "@opencode-ai/core/schema"
import { WorkspaceV2 } from "@opencode-ai/core/workspace"
import { InstanceRef, WorkspaceRef } from "@/effect/instance-ref"
import type { InstanceContext } from "@/project/instance-context"
import { InstanceState } from "@/effect/instance-state"
import { SessionID } from "./schema"
import { Context, Effect, Layer, Scheduler, Scope } from "effect"
import { EventV2Bridge } from "@/event-v2-bridge"
import { SessionStatusEvent } from "@opencode-ai/schema/session-status-event"
import { SessionTreeActivity } from "./tree-activity"

export const Info = SessionStatusEvent.Info
export type Info = SessionStatusEvent.Info

export const Event = SessionStatusEvent

/**
 * A status as the projection holds it: the wire status plus when it was set,
 * epoch ms. In memory only — the event carries the status alone. `at` is
 * absent for the idle default, which nothing ever set; for a running session
 * it is the start of its last step, because the loop sets busy at every step.
 */
export type Projected = Info & { readonly at?: number }

export interface Interface {
  readonly get: (sessionID: SessionID) => Effect.Effect<Projected>
  readonly list: () => Effect.Effect<Map<SessionID, Projected>>
  readonly set: (sessionID: SessionID, status: Info) => Effect.Effect<void>
  readonly clearLocal: (sessionID: SessionID, expected?: Projected | null) => Effect.Effect<boolean>
  readonly setIdleIf: (
    sessionID: SessionID,
    shouldPublish: () => boolean,
    opts?: {
      readonly gateLocalClear?: boolean
      readonly expectedLocal?: Projected | null
    },
  ) => Effect.Effect<void>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/SessionStatus") {}

function toLocation(ctx: InstanceContext | undefined, ws: WorkspaceV2.ID | undefined): Location.Info | undefined {
  if (!ctx) return undefined
  return new Location.Info({
    directory: AbsolutePath.make(ctx.directory),
    ...(ws ? { workspaceID: ws } : {}),
    project: {
      id: Project.ID.make(ctx.project.id),
      directory: AbsolutePath.make(ctx.worktree),
    },
  })
}

// InstanceState.makeSync, atomic generation deferPostDrain, and yield-free busy/idle transitions
const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const events = yield* EventV2Bridge.Service
    const activity = yield* SessionTreeActivity.Service
    const gen = yield* activity.beginGeneration("status")

    const state = yield* InstanceState.makeSync(() => Effect.succeed(new Map<SessionID, Projected>()), {
      deferPostDrain: gen.registerPostDrain,
      onPendingDrain: gen.trackPendingDrain,
    }).pipe(Scope.provide(gen.scope))

    const get = Effect.fn("SessionStatus.get")(function* (sessionID: SessionID) {
      const data = yield* state.peek()
      return data?.get(sessionID) ?? { type: "idle" as const }
    })

    const list = Effect.fn("SessionStatus.list")(function* () {
      const data = yield* state.peek()
      return new Map(data)
    })

    const set = Effect.fn("SessionStatus.set")(function* (sessionID: SessionID, status: Info) {
      if (status.type === "idle") {
        yield* setIdleIf(sessionID, () => true)
        return
      }
      yield* Effect.gen(function* () {
        const ctx = yield* InstanceRef
        const ws = yield* WorkspaceRef
        const location = toLocation(ctx, ws)
        const committed = yield* state.updateIfLive((map) => {
          map.set(sessionID, { ...status, at: Date.now() })
        })
        if (!committed) return
        yield* events.publish(Event.Status, { sessionID, status }, location ? { location } : undefined)
      }).pipe(Effect.provideService(Scheduler.PreventSchedulerYield, true))
    })

    const matchesExpectedProjection = (
      current: Projected | undefined,
      expected: Projected | null | undefined,
    ): boolean => {
      if (expected === null) return current === undefined
      if (expected !== undefined && current !== undefined) return current === expected
      return true
    }

    const clearLocal = Effect.fn("SessionStatus.clearLocal")(function* (
      sessionID: SessionID,
      expected?: Projected | null,
    ) {
      const map = yield* state.peek()
      if (!map) return true
      const current = map.get(sessionID)
      if (!matchesExpectedProjection(current, expected)) return false
      if (current === undefined) return true
      map.delete(sessionID)
      if (map.size === 0) yield* state.deleteIfEmpty((m) => m.size === 0)
      return true
    })

    const setIdleIf = Effect.fn("SessionStatus.setIdleIf")(function* (
      sessionID: SessionID,
      shouldPublish: () => boolean,
      opts?: {
        readonly gateLocalClear?: boolean
        readonly expectedLocal?: Projected | null
      },
    ) {
      const useGatedLocalClear = opts?.gateLocalClear === true || opts?.expectedLocal !== undefined
      const isLocalStillAbsent = Effect.fnUntraced(function* () {
        const map = yield* state.peek()
        return map?.get(sessionID) === undefined
      })
      yield* Effect.gen(function* () {
        if (useGatedLocalClear) {
          if (!shouldPublish()) return
          const map = yield* state.peek()
          const current = map?.get(sessionID)
          if (!matchesExpectedProjection(current, opts?.expectedLocal)) return
          if (map && current !== undefined) {
            map.delete(sessionID)
            if (map.size === 0) yield* state.deleteIfEmpty((m) => m.size === 0 && shouldPublish())
          }
        }
        if (!useGatedLocalClear) {
          yield* clearLocal(sessionID)
        }
        if (!shouldPublish() || !(yield* isLocalStillAbsent())) return
        yield* events.publish(Event.Status, { sessionID, status: { type: "idle" } })
        if (!shouldPublish() || !(yield* isLocalStillAbsent())) return
        yield* events.publish(Event.Idle, { sessionID })
      }).pipe(Effect.provideService(Scheduler.PreventSchedulerYield, true))
    })

    return Service.of({ get, list, set, clearLocal, setIdleIf })
  }),
)

export const node = LayerNode.make({
  service: Service,
  layer: layer,
  deps: [EventV2Bridge.node, SessionTreeActivity.node],
})

export * as SessionStatus from "./status"
