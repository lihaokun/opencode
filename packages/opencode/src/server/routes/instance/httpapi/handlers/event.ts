// ordered domain-scoped SSE handler with HEAD early exit and bounded async channel
import { Effect, Fiber, Stream } from "effect"
import { Sse } from "effect/unstable/encoding"
import { HttpServerRequest, HttpServerResponse } from "effect/unstable/http"
import { HttpApiBuilder } from "effect/unstable/httpapi"
import { DrainGuard } from "@opencode-ai/core/drain-guard"
import { EventV2 } from "@opencode-ai/core/event"
import { InstanceState } from "@/effect/instance-state"
import { EventV2Bridge } from "@/event-v2-bridge"
import { EventApi } from "../groups/event"

function eventData(data: unknown): Sse.Event {
  return {
    _tag: "Event",
    event: "message",
    id: undefined,
    data: JSON.stringify(data),
  }
}

function eventID() {
  return EventV2.ID.create()
}

export function readDisposedFrame(
  frame: unknown,
  directory: string,
  workspaceID?: string,
): { readonly id: string; readonly type: "server.instance.disposed"; readonly properties: unknown } | undefined {
  const snap = EventV2Bridge.snapshotNativeFrame(frame)
  if (snap === undefined || snap.directory !== directory) return undefined
  if (snap.workspace !== undefined && snap.workspace !== workspaceID) return undefined
  const payload = snap.payload as { readonly id?: unknown; readonly type?: unknown; readonly properties?: unknown }
  if (payload.type !== "server.instance.disposed") return undefined
  const props = payload.properties
  const normalizedProperties =
    typeof props === "object" &&
    props !== null &&
    !Array.isArray(props) &&
    typeof (props as { readonly directory?: unknown }).directory === "string"
      ? props
      : { directory }
  return {
    id: typeof payload.id === "string" && payload.id.length > 0 ? payload.id : eventID(),
    type: "server.instance.disposed",
    properties: normalizedProperties,
  }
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

    const instance = yield* InstanceState.context
    const workspaceID = yield* InstanceState.workspaceID
    const requestSignal = request.source instanceof Request ? request.source.signal : undefined
    let cleanedRef = false
    let overflowed = false
    let streamFiberRef: Fiber.Fiber<unknown, unknown> | undefined
    let cleanupRef = () => {}

    const outChannel = DrainGuard.makeBoundedSyncChannel<{
      readonly id: string
      readonly type: string
      readonly properties: unknown
    }>(10_000, (hasWaiter) => {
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
          const scopedPromptEventTypes = new Set([
            "permission.asked",
            "permission.replied",
            "question.asked",
            "question.replied",
            "question.rejected",
          ])
          const offSync = events.onPublishedSync((event) => {
            const snap = EventV2Bridge.snapshotDirectEventData(event)
            if (!snap.ok) return
            const encoded = snap.value
            const routing = EventV2Bridge.resolveRouting(events, event, encoded)
            const workspaceMatches = scopedPromptEventTypes.has(event.type)
              ? routing.workspace === workspaceID
              : routing.workspace === undefined || routing.workspace === workspaceID
            if (routing.directory === instance.directory && workspaceMatches) {
              outChannel.offer({ id: event.id, type: event.type, properties: encoded })
            }
          })
          const offNative = (() => {
            try {
              return EventV2Bridge.onNativeEvent(events, (frame) => {
                const disposed = readDisposedFrame(frame, instance.directory, workspaceID)
                if (disposed !== undefined) outChannel.offer(disposed)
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
                  outChannel.offer({ id: eventID(), type: "server.heartbeat", properties: {} })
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

    yield* Effect.logInfo("event connected")
    const inner = Stream.make({ id: eventID(), type: "server.connected", properties: {} }).pipe(
      Stream.concat(outChannel.toStream().pipe(Stream.takeUntil((e) => e.type === "server.instance.disposed"))),
      Stream.map(eventData),
      Stream.pipeThroughChannel(Sse.encode()),
      Stream.encodeText,
      Stream.ensuring(Effect.sync(cleanup).pipe(Effect.andThen(Effect.logInfo("event disconnected")))),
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

export const eventHandlers = HttpApiBuilder.group(EventApi, "event", (handlers) =>
  Effect.gen(function* () {
    const events = yield* EventV2Bridge.Service
    return handlers.handleRaw(
      "subscribe",
      Effect.fn("EventHttpApi.subscribe")(function* () {
        return yield* eventResponse(events)
      }),
    )
  }),
)
