import { Context, Effect } from "effect"
import type { InstanceContext } from "@/project/instance-context"
import type { WorkspaceV2 } from "@opencode-ai/core/workspace"

export type CanonicalDirectoryPin = {
  readonly directory: string
  readonly canonicalDirectory: string
}

export const InstanceRef = Context.Reference<InstanceContext | undefined>("~opencode/InstanceRef", {
  defaultValue: () => undefined,
})

export const WorkspaceRef = Context.Reference<WorkspaceV2.ID | undefined>("~opencode/WorkspaceRef", {
  defaultValue: () => undefined,
})

export const WorkspaceExplicitRef = Context.Reference<boolean>("~opencode/WorkspaceExplicitRef", {
  defaultValue: () => false,
})

export const CanonicalDirectoryRef = Context.Reference<CanonicalDirectoryPin | undefined>(
  "~opencode/CanonicalDirectoryRef",
  {
    defaultValue: () => undefined,
  },
)

export function provideWorkspace<A, E, R>(
  workspace: WorkspaceV2.ID | undefined,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> {
  return effect.pipe(
    Effect.provideService(WorkspaceRef, workspace),
    Effect.provideService(WorkspaceExplicitRef, true),
  )
}
