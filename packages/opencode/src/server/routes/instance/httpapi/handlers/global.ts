// ordered global SSE handler subscribing directly to EventV2 domain and native fanout
import { Effect, Fiber, Stream } from "effect"
import { Sse } from "effect/unstable/encoding"
import { HttpServerRequest, HttpServerResponse } from "effect/unstable/http"
import { HttpApiBuilder } from "effect/unstable/httpapi"
import { DrainGuard } from "@opencode-ai/core/drain-guard"
import { EventV2 } from "@opencode-ai/core/event"
import { InstallationVersion } from "@opencode-ai/core/installation/version"
import { SessionTreeActivityEvent } from "@opencode-ai/schema/session-tree-activity-event"
import { GlobalBus, type GlobalEvent, tagFrameDomain } from "@/bus/global"
import { Config } from "@/config/config"
import { EffectBridge } from "@/effect/bridge"
import { EventV2Bridge } from "@/event-v2-bridge"
import { Installation } from "@/installation"
import { disposeAllInstancesAndEmitGlobalDisposed } from "@/server/global-lifecycle"
import { RootHttpApi } from "../api"
import { GlobalUpgradeInput } from "../groups/global"

function eventData(data: unknown): Sse.Event {
  return {
    _tag: "Event",
    event: "message",
    id: undefined,
    data: JSON.stringify(data),
  }
}

export function readNativeGlobalFrame(frame: unknown): GlobalEvent | undefined {
  const snap = EventV2Bridge.snapshotNativeFrame(frame)
  if (snap === undefined) return undefined
  const type = (snap.payload as { readonly type?: unknown }).type
  if (typeof type !== "string" || type === SessionTreeActivityEvent.Activity.type) return undefined
  if (typeof snap.directory === "string" && snap.directory.length > 0) return snap
  return Object.freeze({ ...snap, directory: "global" })
}

function eventResponse(events: EventV2.Interface) {
  return Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest
    if (request.method === "HEAD") {
      return HttpServerResponse.empty({
        status: 200,
        headers: {
          "content-type": "text/event-stream",
          "Cache-Control": "no-cache, no-transform",
          "X-Accel-Buffering": "no",
          "X-Content-Type-Options": "nosniff",
        },
      })
    }

    const requestSignal = request.source instanceof Request ? request.source.signal : undefined
    let cleanedRef = false
    let overflowed = false
    let streamFiberRef: Fiber.Fiber<unknown, unknown> | undefined
    let cleanupRef = () => {}

    const outChannel = DrainGuard.makeBoundedSyncChannel<GlobalEvent>(10_000, (hasWaiter) => {
      overflowed = true
      cleanupRef()
      const sf = streamFiberRef
      if (!hasWaiter && sf !== undefined) {
        sf.currentDispatcher.scheduleTask(() => {
          if (sf.pollUnsafe() === undefined) sf.interruptUnsafe()
        }, 0)
      }
    })

    const cleanup = yield* Effect.acquireRelease(
      Effect.gen(function* () {
        let cleaned = false
        let hbFiberRef: Fiber.Fiber<unknown, unknown> | undefined
        const localCleanup = yield* Effect.sync(() => {
          const offSync = events.onPublishedSync((event) => {
            const snap = EventV2Bridge.snapshotDirectEventData(event)
            if (!snap.ok) return
            const encoded = snap.value
            const resolved = EventV2Bridge.resolveRouting(events, event, encoded)
            const routing = {
              directory: resolved.directory ?? "global",
              ...(resolved.workspace !== undefined ? { workspace: resolved.workspace } : {}),
              ...(resolved.project !== undefined ? { project: resolved.project } : {}),
            }
            outChannel.offer({
              ...routing,
              payload: { id: event.id, type: event.type, properties: encoded },
            })
            if (event.durable === undefined) return
            outChannel.offer({
              ...routing,
              payload: {
                id: event.id,
                type: "sync",
                syncEvent: {
                  id: event.id,
                  type: EventV2.versionedType(event.type, event.durable.version),
                  seq: event.durable.seq,
                  aggregateID: event.durable.aggregateID,
                  data: encoded,
                },
              },
            })
          })
          const offNative = (() => {
            try {
              return EventV2Bridge.onNativeEvent(events, (frame) => {
                const nativeFrame = readNativeGlobalFrame(frame)
                if (nativeFrame !== undefined) outChannel.offer(nativeFrame)
              })
            } catch (err) {
              offSync()
              throw err
            }
          })()
          const onRequestAbort = () => {
            stop()
            const sf = streamFiberRef
            if (sf !== undefined && sf.pollUnsafe() === undefined) {
              sf.currentDispatcher.scheduleTask(() => {
                if (sf.pollUnsafe() === undefined) sf.interruptUnsafe()
              }, 0)
            }
          }
          const stop = () => {
            if (cleaned) return
            cleaned = true
            cleanedRef = true
            requestSignal?.removeEventListener("abort", onRequestAbort)
            offSync()
            offNative()
            outChannel.end()
            if (hbFiberRef !== undefined) DrainGuard.interruptSafelyAsync(hbFiberRef)
          }
          cleanupRef = stop
          if (requestSignal !== undefined) {
            if (requestSignal.aborted) {
              stop()
            }
            if (!cleaned) {
              requestSignal.addEventListener("abort", onRequestAbort, { once: true })
            }
          }
          return stop
        })
        if (!cleaned) {
          const hbFiber = yield* Effect.forever(
            Effect.sleep("10 seconds").pipe(
              Effect.andThen(
                Effect.sync(() => {
                  outChannel.offer({
                    directory: "global",
                    payload: { id: EventV2.ID.create(), type: "server.heartbeat", properties: {} },
                  })
                }),
              ),
            ),
          ).pipe(Effect.forkScoped)
          hbFiberRef = hbFiber
          if (cleaned) DrainGuard.interruptSafelyAsync(hbFiber)
        }
        return localCleanup
      }),
      (stop) => Effect.sync(stop),
    )

    yield* Effect.logInfo("global event connected")
    const connected: GlobalEvent = {
      directory: "global",
      payload: { id: EventV2.ID.create(), type: "server.connected", properties: {} },
    }
    const inner = Stream.make(connected).pipe(
      Stream.concat(outChannel.toStream()),
      Stream.map(eventData),
      Stream.pipeThroughChannel(Sse.encode()),
      Stream.encodeText,
      Stream.ensuring(Effect.sync(cleanup).pipe(Effect.andThen(Effect.logInfo("global event disconnected")))),
    )
    const bodyStream = Stream.unwrap(
      Effect.withFiber((sf) =>
        Effect.sync(() => {
          streamFiberRef = sf
          if (overflowed) return Stream.fail(new DrainGuard.SyncChannelOverflowError({ capacity: 10_000 }))
          if (cleanedRef || requestSignal?.aborted) {
            cleanup()
            return Stream.empty
          }
          return inner
        }),
      ),
    )

    return HttpServerResponse.stream(bodyStream, {
      contentType: "text/event-stream",
      headers: {
        "Cache-Control": "no-cache, no-transform",
        "X-Accel-Buffering": "no",
        "X-Content-Type-Options": "nosniff",
      },
    })
  })
}

export const globalHandlers = HttpApiBuilder.group(RootHttpApi, "global", (handlers) =>
  Effect.gen(function* () {
    const config = yield* Config.Service
    const installation = yield* Installation.Service
    const events = yield* EventV2Bridge.Service
    const bridge = yield* EffectBridge.make()

    const health = Effect.fn("GlobalHttpApi.health")(function* () {
      return { healthy: true as const, version: InstallationVersion }
    })

    const event = Effect.fn("GlobalHttpApi.event")(function* () {
      return yield* eventResponse(events)
    })

    const configGet = Effect.fn("GlobalHttpApi.configGet")(function* () {
      return yield* config.getGlobal()
    })

    const configUpdate = Effect.fn("GlobalHttpApi.configUpdate")(function* (ctx) {
      const result = yield* config.updateGlobal(ctx.payload)
      if (result.changed) bridge.fork(disposeAllInstancesAndEmitGlobalDisposed({ swallowErrors: true }))
      return result.info
    })

    const dispose = Effect.fn("GlobalHttpApi.dispose")(function* () {
      yield* disposeAllInstancesAndEmitGlobalDisposed()
      return true
    })

    const upgrade = Effect.fn("GlobalHttpApi.upgrade")(function* (ctx: { payload: typeof GlobalUpgradeInput.Type }) {
      const method = yield* installation.method()
      if (method === "unknown") {
        return HttpServerResponse.jsonUnsafe(
          { success: false as const, error: "Unknown installation method" },
          { status: 400 },
        )
      }
      // The schema accepts one optional v. Emit the same bare version we install.
      const target = ctx.payload.target.replace(/^v/, "")
      const result = yield* installation.upgrade(method, target).pipe(
        Effect.as({ success: true as const, version: target }),
        Effect.catch((err) =>
          Effect.succeed({
            success: false as const,
            error: err instanceof Error ? err.message : String(err),
          }),
        ),
      )
      if (!result.success) return HttpServerResponse.jsonUnsafe(result, { status: 500 })
      GlobalBus.emit(
        "event",
        tagFrameDomain(
          {
            directory: "global",
            payload: {
              type: Installation.Event.Updated.type,
              properties: { version: target },
            },
          },
          EventV2.domainTokenOf(events),
        ),
      )
      return HttpServerResponse.jsonUnsafe(result)
    })

    return handlers
      .handle("health", health)
      .handleRaw("event", event)
      .handle("configGet", configGet)
      .handle("configUpdate", configUpdate)
      .handle("dispose", dispose)
      .handle("upgrade", upgrade)
  }),
)
