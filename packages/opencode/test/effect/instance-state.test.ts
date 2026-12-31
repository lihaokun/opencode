import { expect } from "bun:test"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { $ } from "bun"
import { Context, Deferred, Duration, Effect, Exit, Fiber, Layer, Scope } from "effect"
import { DrainGuard } from "@opencode-ai/core/drain-guard"
import { WorkspaceV2 } from "@opencode-ai/core/workspace"
import { WorkspaceContext } from "@/control-plane/workspace-context"
import { provideWorkspace } from "@/effect/instance-ref"
import { InstanceRegistry } from "@/effect/instance-registry"
import { InstanceState } from "@/effect/instance-state"
import {
  disposeAllInstancesEffect,
  provideInstanceEffect,
  reloadInstance,
  testInstanceStoreLayer,
  tmpdirScoped,
} from "../fixture/fixture"
import { testEffect } from "../lib/effect"

const it = testEffect(Layer.mergeAll(LayerNode.compile(CrossSpawnSpawner.node), testInstanceStoreLayer))

const access = <A, E>(state: InstanceState.InstanceState<A, E>, dir: string) =>
  InstanceState.get(state).pipe(provideInstanceEffect(dir))

const tmpdirGitScoped = Effect.gen(function* () {
  const dir = yield* tmpdirScoped({ git: true })
  yield* Effect.promise(() => $`git commit --allow-empty --amend -m ${`root commit ${dir}`}`.cwd(dir).quiet())
  return dir
})

it.live("InstanceState caches values per directory", () =>
  Effect.gen(function* () {
    const dir = yield* tmpdirScoped()
    let n = 0
    const state = yield* InstanceState.make(() => Effect.sync(() => ({ n: ++n })))

    const a = yield* access(state, dir)
    const b = yield* access(state, dir)

    expect(a).toBe(b)
    expect(n).toBe(1)
  }),
)

it.live("InstanceState isolates directories", () =>
  Effect.gen(function* () {
    const one = yield* tmpdirScoped()
    const two = yield* tmpdirScoped()
    let n = 0
    const state = yield* InstanceState.make((dir) => Effect.sync(() => ({ dir, n: ++n })))

    const a = yield* access(state, one)
    const b = yield* access(state, two)
    const c = yield* access(state, one)

    expect(a).toBe(c)
    expect(a).not.toBe(b)
    expect(n).toBe(2)
  }),
)

it.live("InstanceState invalidates on reload", () =>
  Effect.gen(function* () {
    const dir = yield* tmpdirScoped()
    const seen: string[] = []
    let n = 0
    const state = yield* InstanceState.make(() =>
      Effect.acquireRelease(
        Effect.sync(() => ({ n: ++n })),
        (value) =>
          Effect.sync(() => {
            seen.push(String(value.n))
          }),
      ),
    )

    const a = yield* access(state, dir)
    yield* reloadInstance({ directory: dir })
    const b = yield* access(state, dir)

    expect(a).not.toBe(b)
    expect(seen).toEqual(["1"])
  }),
)

it.live("InstanceState invalidates on disposeAll", () =>
  Effect.gen(function* () {
    const one = yield* tmpdirScoped()
    const two = yield* tmpdirScoped()
    const seen: string[] = []
    const state = yield* InstanceState.make((ctx) =>
      Effect.acquireRelease(
        Effect.sync(() => ({ dir: ctx.directory })),
        (value) =>
          Effect.sync(() => {
            seen.push(value.dir)
          }),
      ),
    )

    yield* access(state, one)
    yield* access(state, two)
    yield* disposeAllInstancesEffect

    expect(seen.sort()).toEqual([one, two].sort())
  }),
)

it.live("InstanceState.get reads the current directory lazily", () =>
  Effect.gen(function* () {
    const one = yield* tmpdirScoped()
    const two = yield* tmpdirScoped()

    interface Api {
      readonly get: () => Effect.Effect<string>
    }

    class Test extends Context.Service<Test, Api>()("@test/InstanceStateLazy") {
      static readonly layer = Layer.effect(
        Test,
        Effect.gen(function* () {
          const state = yield* InstanceState.make((ctx) => Effect.sync(() => ctx.directory))
          const get = InstanceState.get(state)

          return Test.of({
            get: Effect.fn("Test.get")(function* () {
              return yield* get
            }),
          })
        }),
      )
    }

    yield* Effect.gen(function* () {
      const a = yield* Test.use((svc) => svc.get()).pipe(provideInstanceEffect(one))
      const b = yield* Test.use((svc) => svc.get()).pipe(provideInstanceEffect(two))

      expect(a).toBe(one)
      expect(b).toBe(two)
    }).pipe(Effect.provide(Test.layer))
  }),
)

it.live("InstanceState preserves directory across async boundaries", () =>
  Effect.gen(function* () {
    const one = yield* tmpdirGitScoped
    const two = yield* tmpdirGitScoped
    const three = yield* tmpdirGitScoped

    interface Api {
      readonly get: () => Effect.Effect<{ directory: string; worktree: string; project: string }>
    }

    class Test extends Context.Service<Test, Api>()("@test/InstanceStateAsync") {
      static readonly layer = Layer.effect(
        Test,
        Effect.gen(function* () {
          const state = yield* InstanceState.make((ctx) =>
            Effect.sync(() => ({
              directory: ctx.directory,
              worktree: ctx.worktree,
              project: ctx.project.id,
            })),
          )

          return Test.of({
            get: Effect.fn("Test.get")(function* () {
              yield* Effect.sleep(Duration.millis(1))
              yield* Effect.sleep(Duration.millis(1))
              for (let i = 0; i < 100; i++) {
                yield* Effect.yieldNow
              }
              for (let i = 0; i < 100; i++) {
                yield* Effect.promise(() => Promise.resolve())
              }
              yield* Effect.sleep(Duration.millis(2))
              yield* Effect.sleep(Duration.millis(1))
              return yield* InstanceState.get(state)
            }),
          })
        }),
      )
    }

    yield* Effect.gen(function* () {
      const [a, b, c] = yield* Effect.all(
        [one, two, three].map((dir) => Test.use((svc) => svc.get()).pipe(provideInstanceEffect(dir))),
        { concurrency: "unbounded" },
      )

      expect(a).toEqual({ directory: one, worktree: one, project: a.project })
      expect(b).toEqual({ directory: two, worktree: two, project: b.project })
      expect(c).toEqual({ directory: three, worktree: three, project: c.project })
      expect(a.project).not.toBe(b.project)
      expect(a.project).not.toBe(c.project)
      expect(b.project).not.toBe(c.project)
    }).pipe(Effect.provide(Test.layer))
  }),
)

it.live("InstanceState survives high-contention concurrent access", () =>
  Effect.gen(function* () {
    const dirs = yield* Effect.all(
      Array.from({ length: 20 }, () => tmpdirScoped()),
      { concurrency: "unbounded" },
    )

    interface Api {
      readonly get: () => Effect.Effect<string>
    }

    class Test extends Context.Service<Test, Api>()("@test/HighContention") {
      static readonly layer = Layer.effect(
        Test,
        Effect.gen(function* () {
          const state = yield* InstanceState.make((ctx) => Effect.sync(() => ctx.directory))

          return Test.of({
            get: Effect.fn("Test.get")(function* () {
              for (let i = 0; i < 10; i++) {
                yield* Effect.sleep(Duration.millis(Math.random() * 3))
                yield* Effect.yieldNow
                yield* Effect.promise(() => Promise.resolve())
              }
              return yield* InstanceState.get(state)
            }),
          })
        }),
      )
    }

    yield* Effect.gen(function* () {
      const results = yield* Effect.all(
        dirs.map((dir) => Test.use((svc) => svc.get()).pipe(provideInstanceEffect(dir))),
        { concurrency: "unbounded" },
      )

      expect(results).toEqual(dirs)
    }).pipe(Effect.provide(Test.layer))
  }),
)

it.live("InstanceState correct after interleaved init and dispose", () =>
  Effect.gen(function* () {
    const one = yield* tmpdirScoped()
    const two = yield* tmpdirScoped()

    interface Api {
      readonly get: () => Effect.Effect<string>
    }

    class Test extends Context.Service<Test, Api>()("@test/InterleavedDispose") {
      static readonly layer = Layer.effect(
        Test,
        Effect.gen(function* () {
          const state = yield* InstanceState.make((ctx) =>
            Effect.gen(function* () {
              yield* Effect.sleep(Duration.millis(5))
              return ctx.directory
            }),
          )

          return Test.of({
            get: Effect.fn("Test.get")(function* () {
              return yield* InstanceState.get(state)
            }),
          })
        }),
      )
    }

    yield* Effect.gen(function* () {
      const a = yield* Test.use((svc) => svc.get()).pipe(provideInstanceEffect(one))
      expect(a).toBe(one)

      const [, b] = yield* Effect.all(
        [reloadInstance({ directory: one }), Test.use((svc) => svc.get()).pipe(provideInstanceEffect(two))],
        { concurrency: "unbounded" },
      )
      expect(b).toBe(two)

      const c = yield* Test.use((svc) => svc.get()).pipe(provideInstanceEffect(one))
      expect(c).toBe(one)
    }).pipe(Effect.provide(Test.layer))
  }),
)

it.live("InstanceState mutation in one directory does not leak to another", () =>
  Effect.gen(function* () {
    const one = yield* tmpdirScoped()
    const two = yield* tmpdirScoped()
    const state = yield* InstanceState.make(() => Effect.sync(() => ({ count: 0 })))

    const s1 = yield* access(state, one)
    s1.count = 42

    const s2 = yield* access(state, two)
    expect(s2.count).toBe(0)

    const s1again = yield* access(state, one)
    expect(s1again.count).toBe(42)
    expect(s1again).toBe(s1)
  }),
)

it.live("InstanceState dedupes concurrent lookups", () =>
  Effect.gen(function* () {
    const dir = yield* tmpdirScoped()
    let n = 0
    const state = yield* InstanceState.make(() =>
      Effect.gen(function* () {
        n += 1
        yield* Effect.sleep(Duration.millis(10))
        return { n }
      }),
    )

    const [a, b] = yield* Effect.all([access(state, dir), access(state, dir)], { concurrency: "unbounded" })
    expect(a).toBe(b)
    expect(n).toBe(1)
  }),
)

it.live("InstanceState survives deferred resume from the same instance context", () =>
  Effect.gen(function* () {
    const dir = yield* tmpdirScoped({ git: true })

    interface Api {
      readonly get: (gate: Deferred.Deferred<void>) => Effect.Effect<string>
    }

    class Test extends Context.Service<Test, Api>()("@test/DeferredResume") {
      static readonly layer = Layer.effect(
        Test,
        Effect.gen(function* () {
          const state = yield* InstanceState.make((ctx) => Effect.sync(() => ctx.directory))

          return Test.of({
            get: Effect.fn("Test.get")(function* (gate: Deferred.Deferred<void>) {
              yield* Deferred.await(gate)
              return yield* InstanceState.get(state)
            }),
          })
        }),
      )
    }

    yield* Effect.gen(function* () {
      const gate = yield* Deferred.make<void>()
      const fiber = yield* Test.use((svc) => svc.get(gate)).pipe(provideInstanceEffect(dir), Effect.forkScoped)

      yield* Deferred.succeed(gate, undefined).pipe(provideInstanceEffect(dir))
      const exit = yield* Fiber.await(fiber)

      expect(Exit.isSuccess(exit)).toBe(true)
      if (Exit.isSuccess(exit)) expect(exit.value).toBe(dir)
    }).pipe(Effect.provide(Test.layer))
  }),
)

it.live("InstanceState survives deferred resume outside ALS when InstanceRef is set", () =>
  Effect.gen(function* () {
    const dir = yield* tmpdirScoped({ git: true })

    interface Api {
      readonly get: (gate: Deferred.Deferred<void>) => Effect.Effect<string>
    }

    class Test extends Context.Service<Test, Api>()("@test/DeferredResumeOutside") {
      static readonly layer = Layer.effect(
        Test,
        Effect.gen(function* () {
          const state = yield* InstanceState.make((ctx) => Effect.sync(() => ctx.directory))

          return Test.of({
            get: Effect.fn("Test.get")(function* (gate: Deferred.Deferred<void>) {
              yield* Deferred.await(gate)
              return yield* InstanceState.get(state)
            }),
          })
        }),
      )
    }

    yield* Effect.gen(function* () {
      const gate = yield* Deferred.make<void>()
      const fiber = yield* Test.use((svc) => svc.get(gate)).pipe(provideInstanceEffect(dir), Effect.forkScoped)

      yield* Deferred.succeed(gate, undefined)
      const exit = yield* Fiber.await(fiber)

      expect(Exit.isSuccess(exit)).toBe(true)
      if (Exit.isSuccess(exit)) expect(exit.value).toBe(dir)
    }).pipe(Effect.provide(Test.layer))
  }),
)

it.live("InstanceState.workspaceID respects WorkspaceExplicitRef over ambient WorkspaceContext", () =>
  Effect.gen(function* () {
    const outerWs = WorkspaceV2.ID.make("wrk_outer_ambient")
    const explicitWs = WorkspaceV2.ID.make("wrk_explicit_override")

    const observed = yield* Effect.promise(async () =>
      await WorkspaceContext.provide({
        workspaceID: outerWs,
        fn: async () => {
          const inherited = await Effect.runPromise(InstanceState.workspaceID)
          const cleared = await Effect.runPromise(provideWorkspace(undefined, InstanceState.workspaceID))
          const overridden = await Effect.runPromise(provideWorkspace(explicitWs, InstanceState.workspaceID))
          return { inherited, cleared, overridden }
        },
      }),
    )

    expect(observed.inherited).toBe(outerWs)
    expect(observed.cleared).toBeUndefined()
    expect(observed.overridden).toBe(explicitWs)
  }),
)

it.live("InstanceState.makeSync caches per directory, blocks admission during disposal, and drains on reload/close", () =>
  Effect.gen(function* () {
    const dirA = yield* tmpdirScoped()
    const dirB = yield* tmpdirScoped()
    const closed: string[] = []
    let inits = 0

    const ownerScope = yield* Scope.make("parallel")
    const dirBDisposeEntered = yield* Deferred.make<void>()
    const releaseDirBDispose = yield* Deferred.make<void>()
    const syncState = yield* InstanceState.makeSync((ctx, entryScope) =>
      Effect.gen(function* () {
        inits += 1
        const token = { id: inits, dir: ctx.directory }
        yield* Scope.addFinalizer(
          entryScope,
          Effect.gen(function* () {
            if (token.id === 2) {
              yield* Deferred.succeed(dirBDisposeEntered, undefined)
              yield* Deferred.await(releaseDirBDispose)
            }
            closed.push(`${token.id}:${token.dir}`)
          }),
        )
        return token
      }),
    ).pipe(Scope.provide(ownerScope))

    expect(yield* syncState.peek().pipe(provideInstanceEffect(dirA))).toBeUndefined()
    const firstA = yield* syncState.get({ forAdmission: true }).pipe(provideInstanceEffect(dirA))
    const secondA = yield* syncState.get().pipe(provideInstanceEffect(dirA))
    const firstB = yield* syncState.get({ forAdmission: true }).pipe(provideInstanceEffect(dirB))

    expect(firstA).toBeDefined()
    expect(firstA).toBe(secondA)
    expect(firstB).toBeDefined()
    expect(firstB).not.toBe(firstA)
    expect(inits).toBe(2)

    let mutated = false
    const didUpdate = yield* syncState
      .updateIfLive(() => {
        mutated = true
      })
      .pipe(provideInstanceEffect(dirA))
    expect(didUpdate).toBe(true)
    expect(mutated).toBe(true)

    yield* reloadInstance({ directory: dirA })
    expect(closed).toContain(`1:${dirA}`)
    expect(yield* syncState.peek().pipe(provideInstanceEffect(dirA))).toBeUndefined()
    expect(yield* syncState.peek().pipe(provideInstanceEffect(dirB))).toBe(firstB)

    // Pause disposal mid-finalizer and verify admission is rejected DURING active disposal
    const closeFiber = yield* Scope.close(ownerScope, Exit.void).pipe(Effect.forkChild)
    yield* Deferred.await(dirBDisposeEntered).pipe(Effect.timeout("1 second"))
    expect(yield* syncState.get({ forAdmission: true }).pipe(provideInstanceEffect(dirB))).toBeUndefined()
    yield* Deferred.succeed(releaseDirBDispose, undefined)
    yield* Fiber.await(closeFiber).pipe(Effect.timeout("2 seconds"))
    expect(closed).toContain(`2:${dirB}`)
    expect(yield* syncState.get({ forAdmission: true }).pipe(provideInstanceEffect(dirB))).toBeUndefined()
    expect(DrainGuard.diagnostics().waitingEdgeCount).toBe(0)
  }),
)

it.live("InstanceState.makeSync deleteIfEmpty evicts empty entries and runs entry finalizers", () =>
  Effect.gen(function* () {
    const dir = yield* tmpdirScoped()
    let finalized = 0
    const syncState = yield* InstanceState.makeSync((_ctx, entryScope) =>
      Effect.gen(function* () {
        const items = new Set<string>()
        yield* Scope.addFinalizer(
          entryScope,
          Effect.sync(() => {
            finalized += 1
          }),
        )
        return items
      }),
    )

    const set = yield* syncState.get({ forAdmission: true }).pipe(provideInstanceEffect(dir))
    expect(set).toBeDefined()
    set!.add("keep")
    yield* syncState.deleteIfEmpty((s) => s.size === 0).pipe(provideInstanceEffect(dir))
    expect(finalized).toBe(0)
    expect(yield* syncState.peek().pipe(provideInstanceEffect(dir))).toBe(set)

    set!.clear()
    yield* syncState.deleteIfEmpty((s) => s.size === 0).pipe(provideInstanceEffect(dir))
    expect(finalized).toBe(1)
    expect(yield* syncState.peek().pipe(provideInstanceEffect(dir))).toBeUndefined()
  }),
)

it.live("InstanceState.makeSync layer shutdown awaits an already-running directory disposal before completing", () =>
  Effect.gen(function* () {
    const dir = yield* tmpdirScoped()
    const ownerScope = yield* Scope.make("parallel")
    const disposeEntered = yield* Deferred.make<void>()
    const releaseDispose = yield* Deferred.make<void>()
    let disposeFinished = false

    const syncState = yield* InstanceState.makeSync((_ctx, entryScope) =>
      Effect.gen(function* () {
        yield* Scope.addFinalizer(
          entryScope,
          Effect.gen(function* () {
            yield* Deferred.succeed(disposeEntered, undefined)
            yield* Deferred.await(releaseDispose)
            disposeFinished = true
          }),
        )
        return { dir }
      }),
    ).pipe(Scope.provide(ownerScope))

    expect(yield* syncState.get({ forAdmission: true }).pipe(provideInstanceEffect(dir))).toBeDefined()

    // Start per-directory disposal (which removes the entry from the live map while draining)
    const reloadFiber = yield* reloadInstance({ directory: dir }).pipe(Effect.forkChild)
    yield* Deferred.await(disposeEntered).pipe(Effect.timeout("1 second"))

    // Concurrent layer shutdown (disposeAllEntries) MUST wait until the already-running drain settles
    let closeDone = false
    const closeFiber = yield* Scope.close(ownerScope, Exit.void)
      .pipe(
        Effect.tap(() =>
          Effect.sync(() => {
            closeDone = true
          }),
        ),
        Effect.forkChild,
      )
    yield* Effect.yieldNow
    yield* Effect.sleep("20 millis")
    expect(disposeFinished).toBe(false)
    expect(closeDone).toBe(false)

    yield* Deferred.succeed(releaseDispose, undefined)
    yield* Fiber.await(closeFiber).pipe(Effect.timeout("2 seconds"))
    yield* Fiber.await(reloadFiber).pipe(Effect.timeout("2 seconds"))
    expect(disposeFinished).toBe(true)
    expect(closeDone).toBe(true)
    expect(DrainGuard.diagnostics().waitingEdgeCount).toBe(0)
  }),
)

it.live("InstanceState.makeSync concurrent same-directory dispose awaits the already-closing entry", () =>
  Effect.gen(function* () {
    const dir = yield* tmpdirScoped()
    const ownerScope = yield* Scope.make("parallel")
    const disposeEntered = yield* Deferred.make<void>()
    const releaseDispose = yield* Deferred.make<void>()
    let disposeFinished = false

    const syncState = yield* InstanceState.makeSync((_ctx, entryScope) =>
      Effect.gen(function* () {
        yield* Scope.addFinalizer(
          entryScope,
          Effect.gen(function* () {
            yield* Deferred.succeed(disposeEntered, undefined)
            yield* Deferred.await(releaseDispose)
            disposeFinished = true
          }),
        )
        return { dir }
      }),
    ).pipe(Scope.provide(ownerScope))

    expect(yield* syncState.get({ forAdmission: true }).pipe(provideInstanceEffect(dir))).toBeDefined()

    const firstDispose = yield* Effect.promise(() => InstanceRegistry.disposeInstance(dir)).pipe(Effect.forkChild)
    yield* Deferred.await(disposeEntered).pipe(Effect.timeout("1 second"))

    // Second concurrent same-directory dispose invokes InstanceRegistry directly (bypassing InstanceStore
    // serialization) and must wait for the first closing entry to settle
    let secondDone = false
    const secondDispose = yield* Effect.promise(() => InstanceRegistry.disposeInstance(dir))
      .pipe(
        Effect.tap(() =>
          Effect.sync(() => {
            secondDone = true
          }),
        ),
        Effect.forkChild,
      )
    yield* Effect.yieldNow
    yield* Effect.sleep("20 millis")
    expect(disposeFinished).toBe(false)
    expect(secondDone).toBe(false)

    yield* Deferred.succeed(releaseDispose, undefined)
    yield* Fiber.await(firstDispose).pipe(Effect.timeout("2 seconds"))
    yield* Fiber.await(secondDispose).pipe(Effect.timeout("2 seconds"))
    expect(disposeFinished).toBe(true)
    expect(secondDone).toBe(true)
    yield* Scope.close(ownerScope, Exit.void)
    expect(DrainGuard.diagnostics().waitingEdgeCount).toBe(0)
  }),
)

it.live("failed deleteIfEmpty inside an active SQL transaction leaves entry retryable on subsequent disposal", () =>
  Effect.gen(function* () {
    const dir = `/tmp/inst-sql-tx-retry-${Date.now()}`
    const ownerScope = yield* Scope.make("parallel")
    let closedCount = 0

    const syncState = yield* InstanceState.makeSync((_ctx, entryScope) =>
      Effect.gen(function* () {
        yield* Scope.addFinalizer(
          entryScope,
          Effect.sync(() => {
            closedCount += 1
          }),
        )
        return { dir }
      }),
    ).pipe(Scope.provide(ownerScope))

    expect(yield* syncState.get({ forAdmission: true }).pipe(provideInstanceEffect(dir))).toBeDefined()

    // Calling deleteIfEmpty inside an active SQL transaction must fail BEFORE mutating disposal state
    const txExit = yield* DrainGuard.trackSqlTransaction("tx-instance-state-test", (bindBody) =>
      bindBody(syncState.deleteIfEmpty(() => true).pipe(provideInstanceEffect(dir))),
    ).pipe(Effect.exit)
    expect(Exit.isFailure(txExit)).toBe(true)
    expect(closedCount).toBe(0)

    // Subsequent disposal outside the transaction must still close the entry cleanly without hanging
    yield* reloadInstance({ directory: dir }).pipe(Effect.timeout("2 seconds"))
    expect(closedCount).toBe(1)

    yield* Scope.close(ownerScope, Exit.void).pipe(Effect.timeout("2 seconds"))
    expect(DrainGuard.diagnostics().waitingEdgeCount).toBe(0)
  }),
)

it.live("failed owning-scope Scope.close inside active SQL transaction preserves disposer so subsequent disposal closes live entries", () =>
  Effect.gen(function* () {
    const baselineDisposers = InstanceRegistry.diagnostics().disposerCount
    const dir = `/tmp/inst-scope-close-sql-tx-${Date.now()}`
    const ownerScope = yield* Scope.make("parallel")
    let closedCount = 0

    const syncState = yield* InstanceState.makeSync((_ctx, entryScope) =>
      Effect.gen(function* () {
        yield* Scope.addFinalizer(
          entryScope,
          Effect.sync(() => {
            closedCount += 1
          }),
        )
        return { dir }
      }),
    ).pipe(Scope.provide(ownerScope))

    expect(yield* syncState.get({ forAdmission: true }).pipe(provideInstanceEffect(dir))).toBeDefined()

    // Closing ownerScope inside an active SQL transaction fails BEFORE setting layerClosed or unregistering disposer
    const txCloseExit = yield* DrainGuard.trackSqlTransaction("tx-scope-close-test", (bindBody) =>
      bindBody(Scope.close(ownerScope, Exit.void)),
    ).pipe(Effect.exit)
    expect(Exit.isFailure(txCloseExit)).toBe(true)
    expect(closedCount).toBe(0)

    // Subsequent directory disposal outside SQL tx must still find the registered disposer, close the live entry,
    // and unregister the orphaned disposer once all entries settle.
    yield* reloadInstance({ directory: dir }).pipe(Effect.timeout("2 seconds"))
    expect(closedCount).toBe(1)
    expect(InstanceRegistry.diagnostics().disposerCount).toBe(baselineDisposers)

    // Empty InstanceState.makeSync whose ownerScope fails inside SQL tx must also retire its disposer immediately
    const emptyScope = yield* Scope.make("parallel")
    yield* InstanceState.makeSync((_ctx) => Effect.succeed({ ok: true })).pipe(Scope.provide(emptyScope))
    const emptyTxExit = yield* DrainGuard.trackSqlTransaction("tx-empty-scope-close", (bindBody) =>
      bindBody(Scope.close(emptyScope, Exit.void)),
    ).pipe(Effect.exit)
    expect(Exit.isFailure(emptyTxExit)).toBe(true)
    expect(InstanceRegistry.diagnostics().disposerCount).toBe(baselineDisposers)
    expect(DrainGuard.diagnostics().waitingEdgeCount).toBe(0)
  }),
)

it.live("failed owning-scope Scope.close inside active SQL transaction rejects before deferPostDrain or startDrain and leaves entries retryable", () =>
  Effect.gen(function* () {
    const baselineDisposers = InstanceRegistry.diagnostics().disposerCount
    for (const mode of ["deferPostDrain", "startDrain"] as const) {
      const dir = `/tmp/inst-scope-deferred-sql-tx-${mode}-${Date.now()}`
      const ownerScope = yield* Scope.make("parallel")
      let closedCount = 0
      let hookInvoked = 0

      const syncState = yield* InstanceState.makeSync(
        (_ctx, entryScope) =>
          Effect.gen(function* () {
            yield* Scope.addFinalizer(
              entryScope,
              Effect.sync(() => {
                closedCount += 1
              }),
            )
            return { dir }
          }),
        mode === "deferPostDrain"
          ? {
              deferPostDrain: () => {
                hookInvoked += 1
                return true
              },
            }
          : {
              startDrain: () => {
                hookInvoked += 1
                return true
              },
            },
      ).pipe(Scope.provide(ownerScope))

      expect(yield* syncState.get({ forAdmission: true }).pipe(provideInstanceEffect(dir))).toBeDefined()

      // Closing ownerScope inside an active SQL transaction must fail BEFORE calling deferPostDrain/startDrain or setting layerClosed
      const txCloseExit = yield* DrainGuard.trackSqlTransaction(`tx-scope-${mode}`, (bindBody) =>
        bindBody(Scope.close(ownerScope, Exit.void)),
      ).pipe(Effect.exit)
      expect(Exit.isFailure(txCloseExit)).toBe(true)
      expect(hookInvoked).toBe(0)
      expect(closedCount).toBe(0)

      // Subsequent directory disposal outside SQL tx still finds the disposer, closes the live entry,
      // and retires the orphaned disposer cleanly.
      yield* reloadInstance({ directory: dir }).pipe(Effect.timeout("2 seconds"))
      expect(closedCount).toBe(1)
    }
    expect(InstanceRegistry.diagnostics().disposerCount).toBe(baselineDisposers)
    expect(DrainGuard.diagnostics().waitingEdgeCount).toBe(0)
  }),
)

it.live("cyclic owner-scope disposal retains InstanceRegistry disposer until physically closing entry settles", () =>
  Effect.gen(function* () {
    const baselineDisposers = InstanceRegistry.diagnostics().disposerCount
    const dir = `/tmp/inst-cyclic-disposer-retain-${Date.now()}`
    const ownerScope = yield* Scope.make("parallel")
    const entered = yield* Deferred.make<void>()
    const release = yield* Deferred.make<void>()
    let finished = false

    const syncState = yield* InstanceState.makeSync((_ctx, entryScope) =>
      Effect.gen(function* () {
        yield* Scope.addFinalizer(
          entryScope,
          Effect.uninterruptible(
            Effect.gen(function* () {
              yield* Deferred.succeed(entered, undefined)
              yield* Deferred.await(release)
              finished = true
            }),
          ),
        )
        return { dir }
      }),
    ).pipe(Scope.provide(ownerScope))

    try {
      expect(yield* syncState.get({ forAdmission: true }).pipe(provideInstanceEffect(dir))).toBeDefined()

      // Closing ownerScope inside InRunnerHook hits onCycle and forks entry close without blocking
      yield* DrainGuard.withRunnerHook(Scope.close(ownerScope, Exit.void)).pipe(Effect.timeout("2 seconds"))
      yield* Deferred.await(entered).pipe(Effect.timeout("2 seconds"))
      expect(finished).toBe(false)
      // Disposer MUST remain registered while the closing entry is still physically live
      expect(InstanceRegistry.diagnostics().disposerCount).toBe(baselineDisposers + 1)

      // Subsequent non-cyclic reloadInstance(dir) must discover and await the still-closing entry
      const reloadFiber = yield* reloadInstance({ directory: dir }).pipe(Effect.forkChild)
      yield* Effect.sleep("20 millis")
      expect(finished).toBe(false)
      expect(reloadFiber.pollUnsafe()).toBeUndefined()

      yield* Deferred.succeed(release, undefined)
      yield* Fiber.join(reloadFiber).pipe(Effect.timeout("2 seconds"))
      expect(finished).toBe(true)
      expect(InstanceRegistry.diagnostics().disposerCount).toBe(baselineDisposers)
      expect(DrainGuard.diagnostics().waitingEdgeCount).toBe(0)
    } finally {
      yield* Deferred.succeed(release, undefined).pipe(Effect.ignore)
    }
  }),
)
