import { NodeHttpServer } from "@effect/platform-node"
import { describe, expect } from "bun:test"
import { Context, Effect, Layer, Option } from "effect"
import { HttpBody, HttpClient, HttpClientRequest, HttpRouter } from "effect/unstable/http"
import { HttpApiBuilder } from "effect/unstable/httpapi"
import { Auth } from "../../src/auth"
import { Config } from "../../src/config/config"
import { EventV2Bridge } from "../../src/event-v2-bridge"
import { Installation } from "../../src/installation"
import { MoveSession } from "@opencode-ai/core/control-plane/move-session"
import { ServerAuth } from "../../src/server/auth"
import { RootHttpApi } from "../../src/server/routes/instance/httpapi/api"
import { GlobalPaths } from "../../src/server/routes/instance/httpapi/groups/global"
import { controlHandlers } from "../../src/server/routes/instance/httpapi/handlers/control"
import { controlPlaneHandlers } from "../../src/server/routes/instance/httpapi/handlers/control-plane"
import { globalHandlers } from "../../src/server/routes/instance/httpapi/handlers/global"
import { authorizationLayer } from "../../src/server/routes/instance/httpapi/middleware/authorization"
import { schemaErrorLayer } from "../../src/server/routes/instance/httpapi/middleware/schema-error"
import { testEffect } from "../lib/effect"

const apiLayer = HttpRouter.serve(
  HttpApiBuilder.layer(RootHttpApi).pipe(
    Layer.provide([controlHandlers, controlPlaneHandlers, globalHandlers]),
    Layer.provide([authorizationLayer, schemaErrorLayer]),
    // Raw HttpApi routes expose an opaque handler context at the request boundary.
    // oxlint-disable-next-line typescript-eslint/no-unsafe-type-assertion
    HttpRouter.provideRequest(Layer.succeedContext(Context.empty() as Context.Context<unknown>)),
  ),
  { disableListenLog: true, disableLogger: true },
).pipe(
  Layer.provideMerge(NodeHttpServer.layerTest),
  Layer.provide(Layer.mock(Auth.Service)({})),
  Layer.provide(Layer.mock(Config.Service)({})),
  Layer.provide(
    Layer.mock(EventV2Bridge.Service)({
      publishSync: (definition, data, options) =>
        ({ id: options?.id ?? "", type: definition.type, data }) as never,
      listenSync: () => () => {},
      onPublishedSync: () => () => {},
      onSequenceChange: () => () => {},
      runOrderedSync: (run) => run(),
    }),
  ),
  Layer.provide(Layer.mock(MoveSession.Service)({})),
  Layer.provide(
    Layer.mock(Installation.Service)({
      method: () => Effect.succeed("curl" as const),
      latest: () => Effect.succeed("1.18.31-fmv2.1"),
      upgrade: (_method: unknown, target: string) =>
        target === "1.18.31-fmv2.1"
          ? Effect.void
          : Effect.fail(new Installation.UpgradeFailedError({ stderr: "mocked failure" })),
    }),
  ),
  Layer.provide(ServerAuth.Config.configLayer({ password: Option.none(), username: "opencode" })),
)
const it = testEffect(apiLayer)

describe("global HttpApi", () => {
  // Review round 2 (P2-4, ✚a): the success case that the stub era removed,
  // plus the leading-v form the TUI sends ("v<version>"): the handler strips
  // it before calling upgrade().
  it.live("upgrades to the requested version and strips a leading v", () =>
    Effect.gen(function* () {
      for (const target of ["1.18.31-fmv2.1", "v1.18.31-fmv2.1"]) {
        const response = yield* HttpClientRequest.post(GlobalPaths.upgrade).pipe(
          HttpClientRequest.bodyJsonUnsafe({ target }),
          HttpClient.execute,
        )
        expect(response.status).toBe(200)
        expect(yield* response.json).toEqual({ success: true, version: "1.18.31-fmv2.1" })
      }
    }),
  )

  it.live("surfaces upgrade failures as a 500 with the error message", () =>
    Effect.gen(function* () {
      const response = yield* HttpClientRequest.post(GlobalPaths.upgrade).pipe(
        HttpClientRequest.bodyJsonUnsafe({ target: "1.18.31-fmv2" }),
        HttpClient.execute,
      )

      expect(response.status).toBe(500)
      const body = (yield* response.json) as { success: boolean; error: string }
      expect(body.success).toBe(false)
      expect(body.error).toContain("mocked failure")
    }),
  )

  it.live("rejects invalid upgrade payloads", () =>
    Effect.gen(function* () {
      const response = yield* HttpClientRequest.post(GlobalPaths.upgrade).pipe(
        HttpClientRequest.bodyJsonUnsafe({ target: 1 }),
        HttpClient.execute,
      )

      expect(response.status).toBe(400)
    }),
  )

  it.live("rejects invalid upgrade target versions", () =>
    Effect.gen(function* () {
      for (const target of ["latest", "1.2.3", "1.18.31-fmv02", "vv1.18.31-fmv2.1", "  v1.18.31-fmv2.1  "]) {
        const response = yield* HttpClientRequest.post(GlobalPaths.upgrade).pipe(
          HttpClientRequest.bodyJsonUnsafe({ target }),
          HttpClient.execute,
        )
        expect(response.status).toBe(400)
      }
    }),
  )

  it.live("rejects unsupported upgrade content types", () =>
    Effect.gen(function* () {
      const response = yield* HttpClientRequest.post(GlobalPaths.upgrade).pipe(
        HttpClientRequest.setBody(HttpBody.text('{"target":"1.0.0"}', "text/plain")),
        HttpClient.execute,
      )

      expect(response.status).toBe(415)
    }),
  )
})
