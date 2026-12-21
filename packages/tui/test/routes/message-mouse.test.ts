import { describe, expect, test } from "bun:test"
import { messageMouseAction } from "../../src/routes/session/message-mouse"
import { revertConfirmMessage } from "../../src/routes/session/dialog-message"
import type { MessageMouseAction } from "../../src/routes/session/message-mouse"

// MouseButton values from @opentui/core: LEFT = 0, MIDDLE = 1, RIGHT = 2.
const LEFT = 0
const MIDDLE = 1
const RIGHT = 2

describe("messageMouseAction", () => {
  test("left click does nothing, selection or not", () => {
    expect(messageMouseAction({ button: LEFT })).toBe<MessageMouseAction>("none")
    expect(messageMouseAction({ button: LEFT, selectionText: "selected" })).toBe<MessageMouseAction>("none")
  })

  test("right click with a selection copies", () => {
    expect(messageMouseAction({ button: RIGHT, selectionText: "selected" })).toBe<MessageMouseAction>("copy")
  })

  test("right click without a selection opens the menu", () => {
    expect(messageMouseAction({ button: RIGHT })).toBe<MessageMouseAction>("menu")
    expect(messageMouseAction({ button: RIGHT, selectionText: "" })).toBe<MessageMouseAction>("menu")
    expect(messageMouseAction({ button: RIGHT, selectionText: undefined })).toBe<MessageMouseAction>("menu")
  })

  test("middle click does nothing", () => {
    expect(messageMouseAction({ button: MIDDLE })).toBe<MessageMouseAction>("none")
  })

  test("a press already consumed by copy-on-select does not open the menu", () => {
    // Copy-on-select copies and clears the selection on the right-button
    // down; the later up must not also open the menu (review of PR #88).
    expect(
      messageMouseAction({ button: RIGHT, consumedByCopy: true }),
    ).toBe<MessageMouseAction>("none")
    expect(
      messageMouseAction({ button: RIGHT, selectionText: "selected", consumedByCopy: true }),
    ).toBe<MessageMouseAction>("none")
    expect(
      messageMouseAction({ button: RIGHT, consumedByCopy: false }),
    ).toBe<MessageMouseAction>("menu")
  })

  test("wheel buttons do nothing", () => {
    expect(messageMouseAction({ button: 4 })).toBe<MessageMouseAction>("none")
    expect(messageMouseAction({ button: 5 })).toBe<MessageMouseAction>("none")
  })
})

describe("revertConfirmMessage", () => {
  test("singular wording for one message names it as included", () => {
    const text = revertConfirmMessage({ reverted: 1, stale: false, redo: "<leader>r" })
    expect(text).toContain("1 message (starting with this one)")
    expect(text).toContain("restore with <leader>r (or /redo)")
    expect(text).not.toContain("7 days")
  })

  test("plural wording for several messages names them as included", () => {
    const text = revertConfirmMessage({ reverted: 3, stale: false, redo: "<leader>r" })
    expect(text).toContain("3 messages (starting with this one)")
    expect(text).not.toContain("7 days")
  })

  test("stale messages add the snapshot warning", () => {
    const text = revertConfirmMessage({ reverted: 2, stale: true, redo: "<leader>r" })
    expect(text).toContain("older than 7 days")
    expect(text).toContain("snapshot may have been pruned")
  })

  test("no doubled period between the recover hint and the stale line", () => {
    // Review of PR #88 (round 2): the template appended "." after a recover
    // sentence that already ended in one.
    expect(revertConfirmMessage({ reverted: 2, stale: true, redo: "<leader>r" })).not.toContain("..")
    expect(revertConfirmMessage({ reverted: 2, stale: false, redo: "<leader>r" })).not.toContain("..")
  })
})
