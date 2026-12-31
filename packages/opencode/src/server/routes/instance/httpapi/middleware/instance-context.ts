import path from "node:path"
import { Effect, Layer, Option } from "effect"
import { HttpEffect, HttpServerRequest, HttpServerResponse } from "effect/unstable/http"
import { HttpApiMiddleware } from "effect/unstable/httpapi"
import { Flag } from "@opencode-ai/core/flag/flag"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { WorkspaceV2 } from "@opencode-ai/core/workspace"
import { CanonicalDirectoryRef, InstanceRef, provideWorkspace } from "@/effect/instance-ref"
import { InstanceStore } from "@/project/instance-store"
import {
  EXPECTED_SCOPE_HEADER,
  SCOPE_HEADER,
  encodeScopeHeader,
  parseExpectedScope,
} from "@/server/shared/scope-header"
import { WorkspaceRouteContext } from "./workspace-routing"

export class InstanceContextMiddleware extends HttpApiMiddleware.Service<
  InstanceContextMiddleware,
  {
    requires: WorkspaceRouteContext
  }
>()("@opencode/ExperimentalHttpApiInstanceContext") {}

function resolveBoundaryCanonicalDir(directory: string): string {
  try {
    return FSUtil.resolve(directory)
  } catch {
    return path.resolve(directory)
  }
}

function provideInstanceContext<E>(
  store: InstanceStore.Interface,
  effect: Effect.Effect<HttpServerResponse.HttpServerResponse, E>,
): Effect.Effect<HttpServerResponse.HttpServerResponse, E, WorkspaceRouteContext> {
  return Effect.gen(function* () {
    const route = yield* WorkspaceRouteContext
    const ctx = yield* store.load({ directory: route.directory })
    const effectiveWorkspaceID = Flag.OPENCODE_WORKSPACE_ID
      ? WorkspaceV2.ID.make(Flag.OPENCODE_WORKSPACE_ID)
      : route.workspaceID
    const canonicalDir = resolveBoundaryCanonicalDir(ctx.directory)
    const actualScope = JSON.stringify(
      effectiveWorkspaceID !== undefined ? ["ws", effectiveWorkspaceID] : ["dir", canonicalDir],
    )
    const scopeValue = encodeScopeHeader(canonicalDir, effectiveWorkspaceID, Boolean(Flag.OPENCODE_WORKSPACE_ID))
    const req = yield* Effect.serviceOption(HttpServerRequest.HttpServerRequest)
    if (Option.isSome(req)) {
      const expectedRaw = req.value.headers[EXPECTED_SCOPE_HEADER]
      if (expectedRaw !== undefined && parseExpectedScope(expectedRaw) !== actualScope) {
        return HttpServerResponse.setHeader(
          HttpServerResponse.jsonUnsafe(
            { name: "ScopeMismatchError", expected: expectedRaw, actual: actualScope },
            { status: 409 },
          ),
          SCOPE_HEADER,
          scopeValue,
        )
      }
      if (typeof req.value.source === "object" && req.value.source !== null) {
        yield* HttpEffect.appendPreResponseHandler((_req, res) =>
          Effect.succeed(HttpServerResponse.setHeader(res, SCOPE_HEADER, scopeValue)),
        ).pipe(Effect.provideService(HttpServerRequest.HttpServerRequest, req.value))
      }
    }
    const response = yield* provideWorkspace(
      effectiveWorkspaceID,
      effect.pipe(
        Effect.provideService(InstanceRef, ctx),
        Effect.provideService(CanonicalDirectoryRef, {
          directory: ctx.directory,
          canonicalDirectory: canonicalDir,
        }),
      ),
    )
    return HttpServerResponse.setHeader(response, SCOPE_HEADER, scopeValue)
  })
}

export const instanceContextLayer = Layer.effect(
  InstanceContextMiddleware,
  Effect.gen(function* () {
    const store = yield* InstanceStore.Service
    return InstanceContextMiddleware.of((effect) => provideInstanceContext(store, effect))
  }),
)
