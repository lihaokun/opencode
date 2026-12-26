import { createMemo } from "solid-js"
import { useSync } from "../../context/sync"
import { DialogSelect } from "../../ui/dialog-select"
import { useSDK } from "../../context/sdk"
import { useRoute } from "../../context/route"
import { useClipboard } from "../../context/clipboard"
import { DialogConfirm } from "../../ui/dialog-confirm"
import type { DialogContext } from "../../ui/dialog"
import type { PromptInfo } from "../../component/prompt/history"
import { stripPromptPartIDs as strip } from "../../prompt/part"
import { compareMessageToRevert } from "../../util/session"
import type { Message } from "@opencode-ai/sdk/v2"
import { useToast } from "../../ui/toast"
import { useCommandShortcut } from "../../keymap"

/** Snapshot diffs are pruned after 7 days (Snapshot.prune), so reverting an
 * older message may not be able to restore file changes. The confirm dialog
 * says so instead of failing silently. */
const SNAPSHOT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000

export function revertConfirmMessage(input: { reverted: number; stale: boolean; redo: string }) {
  const base =
    input.reverted === 1
      ? "This will remove 1 message (starting with this one) and restore the file changes made in it."
      : `This will remove ${input.reverted} messages (starting with this one) and restore the file changes made in them.`
  // The redo key comes from the live keymap (useCommandShortcut), so a user
  // who rebound session.redo is told the right key instead of <leader>r.
  const recover = `You can restore with ${input.redo} (or /redo) before sending a new message.`
  const staleLine = input.stale
    ? " This message is older than 7 days: its snapshot may have been pruned, and file changes may not be restorable."
    : ""
  return `${base} ${recover}${staleLine}`
}

export function DialogMessage(props: {
  messageID: string
  sessionID: string
  setPrompt?: (prompt: PromptInfo) => void
}) {
  const sync = useSync()
  const sdk = useSDK()
  const message = createMemo(() => sync.data.message[props.sessionID]?.find((x) => x.id === props.messageID))
  const route = useRoute()
  const clipboard = useClipboard()
  const toast = useToast()
  const redoShortcut = useCommandShortcut("session.redo")

  // The active revert boundary, if any. Messages at or after it are hidden
  // from the user (the session route does not render them); the store still
  // holds them until the next prompt cleans them up.
  const revertBoundary = createMemo(() => sync.session.get(props.sessionID)?.revert)
  // True when the selected message is hidden by the active revert. Reverting
  // from a hidden message is meaningless — the server would move the boundary
  // onto a message the user already accepted as gone — so the Revert action
  // is dropped from the menu for it (review of PR #88, round 3: the timeline
  // can open DialogMessage on the boundary or later messages).
  const hiddenByRevert = createMemo(() => {
    const boundary = revertBoundary()
    const msg = message()
    if (!boundary || !msg) return false
    return compareMessageToRevert(msg, boundary) >= 0
  })

  // Counts the messages a revert from here would remove, assistants included
  // (the server's boundary lands on this user message and cleanup removes it
  // and everything after it regardless of role). Only messages that are
  // visible now are counted: when the session already has an active revert,
  // the already-hidden tail is still in the store and cleanup will remove it
  // too, but the user has accepted that tail as gone — counting it again
  // would overstate what this revert changes.
  const revertedCount = createMemo(() => {
    const all = sync.data.message[props.sessionID] ?? []
    const boundary = revertBoundary()
    const visible = boundary ? all.filter((x) => compareMessageToRevert(x, boundary) < 0) : all
    const index = visible.findIndex((x) => x.id === props.messageID)
    if (index === -1) return 0
    return visible.length - index
  })

  const revert = async (dialog: DialogContext, msg: Message) => {
    const result = await sdk.client.session.revert({
      sessionID: props.sessionID,
      messageID: msg.id,
    })
    // A busy session answers 409; the server kept everything. Reporting
    // beats silently overwriting the prompt draft with the reverted text.
    if (result.error) {
      const error = result.error
      toast.error(new Error("message" in error ? error.message : "Could not revert the session"))
      return
    }

    if (props.setPrompt) {
      const parts = sync.data.part[msg.id]
      const promptInfo = parts.reduce(
        (agg, part) => {
          if (part.type === "text") {
            if (!part.synthetic) agg.input += part.text
          }
          if (part.type === "file") agg.parts.push(strip(part))
          return agg
        },
        { input: "", parts: [] as PromptInfo["parts"] },
      )
      props.setPrompt(promptInfo)
    }

    dialog.clear()
  }

  return (
    <DialogSelect
      title="Message Actions"
      options={[
        {
          title: "Copy",
          value: "message.copy",
          description: "message text to clipboard",
          onSelect: async (dialog) => {
            const msg = message()
            if (!msg) return

            const parts = sync.data.part[msg.id]
            const text = parts.reduce((agg, part) => {
              if (part.type === "text" && !part.synthetic) {
                agg += part.text
              }
              return agg
            }, "")

            await clipboard.write?.(text)
            dialog.clear()
          },
        },
        {
          title: "Fork",
          value: "session.fork",
          description: "create a new session",
          onSelect: async (dialog) => {
            const result = await sdk.client.session.fork({
              sessionID: props.sessionID,
              messageID: props.messageID,
            })
            const msg = message()
            const prompt = msg
              ? sync.data.part[msg.id].reduce(
                  (agg, part) => {
                    if (part.type === "text") {
                      if (!part.synthetic) agg.input += part.text
                    }
                    if (part.type === "file") agg.parts.push(part)
                    return agg
                  },
                  { input: "", parts: [] as PromptInfo["parts"] },
                )
              : undefined
            route.navigate({
              sessionID: result.data!.id,
              type: "session",
              prompt,
            })
            dialog.clear()
          },
        },
        {
          title: "Revert",
          value: "session.revert",
          description: "undo messages and file changes",
          // DialogSelect filters `disabled: true` options out of the list.
          disabled: hiddenByRevert(),
          onSelect: (dialog) => {
            const msg = message()
            if (!msg) return
            const stale = msg.time.created < Date.now() - SNAPSHOT_RETENTION_MS
            // Review of PR #88 (round 3): return starts on cancel, so the
            // return that opened this dialog followed by another one lands
            // on cancel — a revert cannot be undone by habit-pressing enter.
            // The message is captured here: `dialog.replace` in show()
            // unmounts DialogMessage, and reading message() in .then() would
            // read a disposed memo.
            void DialogConfirm.show(
              dialog,
              "Confirm Revert",
              revertConfirmMessage({ reverted: revertedCount(), stale, redo: redoShortcut() }),
              { initialActive: "cancel" },
            ).then((confirmed) => {
              if (!confirmed) return
              void revert(dialog, msg)
            })
          },
        },
      ]}
    />
  )
}
