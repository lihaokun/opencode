import { Deferred, Effect, Exit, Scope, ScopedCache } from "effect"
import { DrainGuard } from "@opencode-ai/core/drain-guard"
import { WorkspaceContext } from "@/control-plane/workspace-context"
import type { InstanceContext } from "@/project/instance-context"
import { InstanceRef, WorkspaceExplicitRef, WorkspaceRef } from "./instance-ref"
import { isDisposingInstance, normalizeDirectory, registerDisposer } from "./instance-registry"

const TypeId = "~opencode/InstanceState"

export interface InstanceState<A, E = never, R = never> {
  readonly [TypeId]: typeof TypeId
  readonly cache: ScopedCache.ScopedCache<string, A, E, R>
}

export interface SyncInstanceState<A> {
  readonly get: (opts?: { readonly forAdmission?: boolean }) => Effect.Effect<A | undefined>
  readonly peek: () => Effect.Effect<A | undefined>
  readonly updateIfLive: (fn: (value: A) => void) => Effect.Effect<boolean>
  readonly deleteIfEmpty: (predicate: (value: A) => boolean) => Effect.Effect<void>
  readonly isDisposing: (directory: string) => boolean
}

export const context = Effect.gen(function* () {
  const ctx = yield* InstanceRef
  if (!ctx) return yield* Effect.die(new Error("InstanceRef not provided"))
  return ctx
})

export const workspaceID = Effect.gen(function* () {
  const explicit = yield* WorkspaceExplicitRef
  const ref = yield* WorkspaceRef
  if (explicit) return ref
  return ref ?? WorkspaceContext.workspaceID
})

export const directory = Effect.map(context, (ctx) => ctx.directory)

export const make = <A, E = never, R = never>(
  init: (ctx: InstanceContext) => Effect.Effect<A, E, R | Scope.Scope>,
): Effect.Effect<InstanceState<A, E, Exclude<R, Scope.Scope>>, never, R | Scope.Scope> =>
  Effect.gen(function* () {
    const cache = yield* ScopedCache.make<string, A, E, R>({
      capacity: Number.POSITIVE_INFINITY,
      lookup: () =>
        Effect.gen(function* () {
          return yield* init(yield* context)
        }),
    })

    yield* Effect.acquireRelease(
      Effect.sync(() =>
        registerDisposer((rawDir, initiator) =>
          Effect.runPromise(
            DrainGuard.provideInitiatorContext(initiator, ScopedCache.invalidate(cache, normalizeDirectory(rawDir))),
          ),
        ),
      ),
      (off) => Effect.sync(off),
    )

    return {
      [TypeId]: TypeId,
      cache,
    }
  })

export const makeSync = <A>(
  init: (ctx: InstanceContext, scope: Scope.Closeable) => Effect.Effect<A>,
  opts?: {
    readonly startDrain?: (drain: Effect.Effect<void>) => boolean | void
    readonly deferPostDrain?: (fn: () => Effect.Effect<void>) => boolean | void
    readonly onPendingDrain?: (owner: DrainGuard.DrainOwner, done: Deferred.Deferred<void>) => (() => void) | void
  },
): Effect.Effect<SyncInstanceState<A>, never, Scope.Scope> =>
  Effect.gen(function* () {
    type Entry = {
      readonly dir: string
      readonly scope: Scope.Closeable
      readonly closed: Deferred.Deferred<void>
      readonly disposeOwner: DrainGuard.DrainOwner
      readonly value: A
      disposing: boolean
      untrackPending?: () => void
    }
    const ownerScope = yield* Scope.Scope
    const entries = new Map<string, Entry>()
    const closingEntries = new Set<Entry>()
    const localDisposing = new Map<string, number>()
    let layerClosed = false
    let offDisposer: (() => void) | undefined

    const retireIfOwnerClosed = (): void => {
      if (!DrainGuard.isScopeClosed(ownerScope) || entries.size > 0 || closingEntries.size > 0) return
      layerClosed = true
      offDisposer?.()
    }

    const isDirDisposing = (dir: string): boolean =>
      layerClosed || (localDisposing.get(dir) ?? 0) > 0 || isDisposingInstance(dir)

    const notifyPendingDrain = (entry: Entry): void => {
      if (Deferred.isDoneUnsafe(entry.closed) || entry.untrackPending !== undefined) return
      const untrack = opts?.onPendingDrain?.(entry.disposeOwner, entry.closed)
      if (typeof untrack === "function") {
        if (Deferred.isDoneUnsafe(entry.closed)) {
          untrack()
          return
        }
        entry.untrackPending = untrack
      }
    }

    const closeEntry = (entry: Entry): Effect.Effect<void> =>
      Effect.uninterruptible(
        Effect.gen(function* () {
          if (Deferred.isDoneUnsafe(entry.closed)) {
            closingEntries.delete(entry)
            return
          }
          // Reject ambient SQL transactions before mutating disposal state so failed drain
          // acquisition never leaves an unresolved closing entry that hangs later shutdowns.
          yield* DrainGuard.assertNotInSqlTransaction("InstanceState.closeEntry")
          closingEntries.add(entry)
          if (entry.disposing) {
            yield* DrainGuard.runDrain(entry.disposeOwner, {
              drain: Deferred.await(entry.closed),
              onCycle: Effect.sync(() => {
                notifyPendingDrain(entry)
              }),
            })
            return
          }
          entry.disposing = true
          const finishEntry = Effect.sync(() => {
            Deferred.doneUnsafe(entry.closed, Exit.void)
            closingEntries.delete(entry)
            const untrack = entry.untrackPending
            entry.untrackPending = undefined
            untrack?.()
            retireIfOwnerClosed()
          })
          const closeScope = Scope.close(entry.scope, Exit.void).pipe(
            Effect.provideService(DrainGuard.ActiveDrainOwner, entry.disposeOwner),
            Effect.provideService(DrainGuard.CallerInInterruptCleanup, true),
            Effect.catchCause(() => Effect.void),
            Effect.ensuring(finishEntry),
          )
          yield* DrainGuard.runDrain(entry.disposeOwner, {
            drain: closeScope,
            onCycle: Effect.sync(() => {
              notifyPendingDrain(entry)
              Effect.runFork(closeScope)
            }),
          })
        }),
      )

    const disposeDirectory = (rawDir: string): Effect.Effect<void> =>
      Effect.uninterruptible(
        Effect.gen(function* () {
          yield* DrainGuard.assertNotInSqlTransaction("InstanceState.disposeDirectory")
          const dir = normalizeDirectory(rawDir)
          localDisposing.set(dir, (localDisposing.get(dir) ?? 0) + 1)
          const toClose = new Set<Entry>()
          const entry = entries.get(dir)
          if (entry !== undefined) {
            closingEntries.add(entry)
            entries.delete(dir)
            toClose.add(entry)
          }
          for (const closing of closingEntries) {
            if (closing.dir === dir) toClose.add(closing)
          }
          try {
            if (toClose.size > 0) {
              yield* Effect.forEach([...toClose], closeEntry, { concurrency: "unbounded", discard: true })
            }
          } finally {
            const next = (localDisposing.get(dir) ?? 1) - 1
            if (next > 0) localDisposing.set(dir, next)
            if (next <= 0) localDisposing.delete(dir)
            retireIfOwnerClosed()
          }
        }),
      )

    const disposeAllEntries = (): Effect.Effect<void> =>
      Effect.uninterruptible(
        Effect.gen(function* () {
          yield* DrainGuard.assertNotInSqlTransaction("InstanceState.disposeAllEntries")
          layerClosed = true
          while (entries.size > 0 || closingEntries.size > 0) {
            const snapshot = new Set<Entry>([...entries.values(), ...closingEntries])
            for (const entry of entries.values()) closingEntries.add(entry)
            entries.clear()
            let anyPending = false
            for (const entry of snapshot) {
              if (!Deferred.isDoneUnsafe(entry.closed)) anyPending = true
            }
            if (!anyPending) {
              for (const entry of snapshot) closingEntries.delete(entry)
              break
            }
            yield* Effect.forEach([...snapshot], closeEntry, { concurrency: "unbounded", discard: true })
            if ([...closingEntries].every((e) => snapshot.has(e))) {
              for (const pending of closingEntries) {
                notifyPendingDrain(pending)
              }
              break
            }
          }
        }),
      )

    const off = registerDisposer((rawDir, initiator) =>
      Effect.runPromise(DrainGuard.provideInitiatorContext(initiator, disposeDirectory(rawDir))),
    )
    offDisposer = off

    yield* Scope.addFinalizer(
      ownerScope,
      Effect.uninterruptible(
        Effect.gen(function* () {
          yield* DrainGuard.assertNotInSqlTransaction("InstanceState.disposeAllEntries")
          if (opts?.deferPostDrain !== undefined) {
            const deferred = opts.deferPostDrain(() =>
              disposeAllEntries().pipe(Effect.andThen(Effect.sync(retireIfOwnerClosed))),
            )
            if (deferred === true) {
              layerClosed = true
              return
            }
          }
          const drain = disposeAllEntries().pipe(Effect.andThen(Effect.sync(retireIfOwnerClosed)))
          if (opts?.startDrain !== undefined) {
            const accepted = opts.startDrain(drain)
            if (accepted === true) {
              layerClosed = true
              return
            }
          }
          layerClosed = true
          yield* drain
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              retireIfOwnerClosed()
            }),
          ),
        ),
      ),
    )

    const getOrCreate = (ctx: InstanceContext, forAdmission: boolean): Effect.Effect<Entry | undefined> =>
      Effect.uninterruptible(
        Effect.gen(function* () {
          const dir = normalizeDirectory(ctx.directory)
          if (forAdmission && isDirDisposing(dir)) return undefined
          const existing = entries.get(dir)
          if (existing !== undefined && !existing.disposing) return existing
          if (isDirDisposing(dir)) return undefined
          const entryScope = yield* Scope.make("parallel")
          const value = yield* DrainGuard.withCleanContext(init(ctx, entryScope), { preventYield: true }).pipe(
            Effect.onError(() => Scope.close(entryScope, Exit.void).pipe(Effect.catchCause(() => Effect.void))),
          )
          const raced = entries.get(dir)
          if (isDirDisposing(dir) || (raced !== undefined && !raced.disposing)) {
            yield* Scope.close(entryScope, Exit.void).pipe(Effect.catchCause(() => Effect.void))
            if (isDirDisposing(dir)) return undefined
            return raced
          }
          const created: Entry = {
            dir,
            scope: entryScope,
            closed: Deferred.makeUnsafe<void>(),
            disposeOwner: {},
            value,
            disposing: false,
          }
          entries.set(dir, created)
          return created
        }),
      )

    const get: SyncInstanceState<A>["get"] = (getOpts) =>
      Effect.gen(function* () {
        const ctx = yield* context
        const entry = yield* getOrCreate(ctx, getOpts?.forAdmission === true)
        return entry?.value
      })

    const peek: SyncInstanceState<A>["peek"] = () =>
      Effect.gen(function* () {
        const ctx = yield* context
        const entry = entries.get(normalizeDirectory(ctx.directory))
        if (entry === undefined || entry.disposing) return undefined
        return entry.value
      })

    const updateIfLive: SyncInstanceState<A>["updateIfLive"] = (fn) =>
      Effect.uninterruptible(
        Effect.gen(function* () {
          const ctx = yield* context
          const dir = normalizeDirectory(ctx.directory)
          if (isDirDisposing(dir)) return false
          const entry = yield* getOrCreate(ctx, true)
          if (entry === undefined || entry.disposing || isDirDisposing(dir)) return false
          fn(entry.value)
          return true
        }),
      )

    const deleteIfEmpty: SyncInstanceState<A>["deleteIfEmpty"] = (predicate) =>
      Effect.uninterruptible(
        Effect.gen(function* () {
          const ctx = yield* context
          const dir = normalizeDirectory(ctx.directory)
          const entry = entries.get(dir)
          if (entry === undefined || entry.disposing) return
          if (!predicate(entry.value)) return
          yield* DrainGuard.assertNotInSqlTransaction("InstanceState.deleteIfEmpty")
          closingEntries.add(entry)
          entries.delete(dir)
          yield* closeEntry(entry)
        }),
      )

    const isDisposing: SyncInstanceState<A>["isDisposing"] = (rawDir) => isDirDisposing(normalizeDirectory(rawDir))

    return { get, peek, updateIfLive, deleteIfEmpty, isDisposing }
  })

export const get = <A, E, R>(self: InstanceState<A, E, R>) =>
  Effect.gen(function* () {
    return yield* ScopedCache.get(self.cache, yield* directory)
  })

export const use = <A, E, R, B>(self: InstanceState<A, E, R>, select: (value: A) => B) => Effect.map(get(self), select)

export const useEffect = <A, E, R, B, E2, R2>(
  self: InstanceState<A, E, R>,
  select: (value: A) => Effect.Effect<B, E2, R2>,
) => Effect.flatMap(get(self), select)

export const has = <A, E, R>(self: InstanceState<A, E, R>) =>
  Effect.gen(function* () {
    return yield* ScopedCache.has(self.cache, yield* directory)
  })

export const invalidate = <A, E, R>(self: InstanceState<A, E, R>) =>
  Effect.gen(function* () {
    return yield* ScopedCache.invalidate(self.cache, yield* directory)
  })

export * as InstanceState from "./instance-state"
