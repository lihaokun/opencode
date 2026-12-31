// propagate WorkspaceExplicitRef and CanonicalDirectoryRef across runtime attach boundaries
import { Context, Effect, Fiber, Layer, ManagedRuntime } from "effect"
import * as Observability from "@opencode-ai/core/observability"
import { memoMap } from "@opencode-ai/core/effect/memo-map"
import type { WorkspaceV2 } from "@opencode-ai/core/workspace"
import { WorkspaceContext } from "@/control-plane/workspace-context"
import type { InstanceContext } from "@/project/instance-context"
import {
  type CanonicalDirectoryPin,
  CanonicalDirectoryRef,
  InstanceRef,
  WorkspaceExplicitRef,
  WorkspaceRef,
  provideWorkspace,
} from "./instance-ref"

type Refs = {
  readonly instance?: InstanceContext
  readonly workspace?: WorkspaceV2.ID | undefined
  readonly workspaceExplicit?: boolean
  readonly hasCanonicalDirectory?: boolean
  readonly canonicalDirectory?: CanonicalDirectoryPin | undefined
}

export function attachWith<A, E, R>(effect: Effect.Effect<A, E, R>, refs: Refs): Effect.Effect<A, E, R> {
  let out = effect
  if (refs.instance !== undefined) out = out.pipe(Effect.provideService(InstanceRef, refs.instance))
  if (refs.workspaceExplicit) out = provideWorkspace(refs.workspace, out)
  if (!refs.workspaceExplicit && refs.workspace !== undefined) {
    out = out.pipe(Effect.provideService(WorkspaceRef, refs.workspace))
  }
  if (refs.hasCanonicalDirectory) {
    out = out.pipe(Effect.provideService(CanonicalDirectoryRef, refs.canonicalDirectory))
  }
  return out
}

export function attach<A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> {
  const fiber = Fiber.getCurrent()
  const instance = fiber ? Context.getReferenceUnsafe(fiber.context, InstanceRef) : undefined
  const fiberExplicit = fiber ? Context.getReferenceUnsafe(fiber.context, WorkspaceExplicitRef) : false
  const fiberWorkspace = fiber ? Context.getReferenceUnsafe(fiber.context, WorkspaceRef) : undefined
  const workspace = fiberExplicit ? fiberWorkspace : (WorkspaceContext.workspaceID ?? fiberWorkspace)
  const hasCanonicalDirectory = fiber !== undefined && fiber.context.mapUnsafe.has(CanonicalDirectoryRef.key)
  const canonicalDirectory = fiber ? Context.getReferenceUnsafe(fiber.context, CanonicalDirectoryRef) : undefined
  return attachWith(effect, {
    instance,
    workspace,
    workspaceExplicit: fiberExplicit,
    hasCanonicalDirectory,
    canonicalDirectory,
  })
}

export function makeRuntime<I, S, E>(service: Context.Service<I, S>, layer: Layer.Layer<I, E>) {
  let rt: ManagedRuntime.ManagedRuntime<I, E> | undefined
  const getRuntime = () => (rt ??= ManagedRuntime.make(Layer.provideMerge(layer, Observability.layer), { memoMap }))

  return {
    runSync: <A, Err>(fn: (svc: S) => Effect.Effect<A, Err, I>) => getRuntime().runSync(attach(service.use(fn))),
    runPromiseExit: <A, Err>(fn: (svc: S) => Effect.Effect<A, Err, I>, options?: Effect.RunOptions) =>
      getRuntime().runPromiseExit(attach(service.use(fn)), options),
    runPromise: <A, Err>(fn: (svc: S) => Effect.Effect<A, Err, I>, options?: Effect.RunOptions) =>
      getRuntime().runPromise(attach(service.use(fn)), options),
    runFork: <A, Err>(fn: (svc: S) => Effect.Effect<A, Err, I>) => getRuntime().runFork(attach(service.use(fn))),
    runCallback: <A, Err>(fn: (svc: S) => Effect.Effect<A, Err, I>) =>
      getRuntime().runCallback(attach(service.use(fn))),
  }
}
