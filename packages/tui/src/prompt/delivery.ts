import { Identifier } from "@opencode-ai/core/id/id"
import type { Message, OpencodeClient } from "@opencode-ai/sdk/v2"
import { createStore, unwrap } from "solid-js/store"
import type { PromptInfo } from "./history"

export type Submission = "prompt" | "command" | "shell" | "agent"

type Pending = {
  id: string
  kind: Submission
  draft: PromptInfo
  state: "sending" | "unknown"
}

// V1 accepts caller-supplied message IDs, but executing a POST twice is not
// idempotent. After a lost response only read by ID; never replay a write.
export function createDelivery(client: OpencodeClient, signal: AbortSignal, refresh: () => void) {
  const [pending, setPending] = createStore<Record<string, Pending | undefined>>({})
  const timers = new Map<string, ReturnType<typeof setTimeout>>()
  signal.addEventListener("abort", () => {
    for (const timer of timers.values()) clearTimeout(timer)
    timers.clear()
  })

  function remove(sessionID: string, id: string) {
    if (pending[sessionID]?.id !== id) return
    clearTimeout(timers.get(id))
    timers.delete(id)
    setPending(sessionID, undefined)
  }

  function observe(message: Message) {
    if (message.role === "user") remove(message.sessionID, message.id)
  }

  async function check(sessionID: string, id: string) {
    const item = pending[sessionID]
    if (signal.aborted || item?.id !== id) return
    clearTimeout(timers.get(id))
    timers.delete(id)
    // The agent inbox resolves its own identity and has no client message ID.
    if (item.kind !== "agent") {
      const result = await client.session
        .message({ sessionID, messageID: id }, { signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]) })
        .catch(() => undefined)
      if (signal.aborted || pending[sessionID]?.id !== id) return
      const info = result?.data?.info
      if (info?.id === id && info.sessionID === sessionID && info.role === "user") {
        remove(sessionID, id)
        refresh()
        return
      }
    }
    setPending(sessionID, "state", "unknown")
  }

  function send(sessionID: string, kind: Submission, draft: PromptInfo, submit: (id: string) => Promise<unknown>) {
    if (signal.aborted || pending[sessionID]) return false
    const id = Identifier.ascending("message")
    setPending(sessionID, { id, kind, draft: structuredClone(unwrap(draft)), state: "sending" })
    timers.set(
      id,
      setTimeout(() => void check(sessionID, id), 15_000),
    )
    // prompt_async returns 204 on scheduling, before the user message is stored.
    // Wait for the matching event/snapshot or a successful read in that case.
    void submit(id).then(
      () => {
        if (signal.aborted || kind === "prompt" || pending[sessionID]?.id !== id) return
        remove(sessionID, id)
        // Shell/command HTTP responses arrive on completion. If the live user
        // message still hasn't arrived, refresh rather than leaving stale output.
        if (kind !== "agent") refresh()
      },
      () => check(sessionID, id),
    )
    return true
  }

  return { pending, send, observe, check, remove }
}
