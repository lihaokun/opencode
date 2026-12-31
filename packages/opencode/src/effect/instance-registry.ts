import path from "node:path"
import { DrainGuard } from "@opencode-ai/core/drain-guard"

type Disposer = (directory: string, initiator?: DrainGuard.InitiatorContext) => Promise<void>

const disposers = new Set<Disposer>()
const activeDisposals = new Map<string, number>()

export function normalizeDirectory(directory: string): string {
  return path.resolve(directory)
}

export function registerDisposer(disposer: Disposer) {
  disposers.add(disposer)
  return () => {
    disposers.delete(disposer)
  }
}

export function isDisposingInstance(directory: string): boolean {
  return (activeDisposals.get(normalizeDirectory(directory)) ?? 0) > 0
}

export function diagnostics(): { readonly activeDisposalCount: number; readonly disposerCount: number } {
  return { activeDisposalCount: activeDisposals.size, disposerCount: disposers.size }
}

function releaseActiveDisposal(key: string): void {
  const next = (activeDisposals.get(key) ?? 1) - 1
  if (next > 0) {
    activeDisposals.set(key, next)
    return
  }
  activeDisposals.delete(key)
}

export async function disposeInstance(directory: string) {
  const key = normalizeDirectory(directory)
  const initiator = DrainGuard.captureCurrentInitiatorContext()
  const snapshot = [...disposers]
  activeDisposals.set(key, (activeDisposals.get(key) ?? 0) + 1)
  try {
    await Promise.allSettled(snapshot.map(async (dispose) => dispose(key, initiator)))
  } finally {
    releaseActiveDisposal(key)
  }
}

export * as InstanceRegistry from "./instance-registry"
