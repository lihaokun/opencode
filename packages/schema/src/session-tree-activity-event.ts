// passive session tree activity event schema
export * as SessionTreeActivityEvent from "./session-tree-activity-event"

import { Schema } from "effect"
import { Event } from "./event"
import { optional } from "./schema"
import { SessionID } from "./session-id"
import { SessionV1 } from "./session-v1"

/**
 * Passive activity count for a session tree rooted at `rootID`.
 *
 * Published synchronously whenever a managed execution lease (prompt admission,
 * active runner turn/shell, background job, or async delivery) is acquired or
 * released within the process-local database domain.
 *
 * `messageID` is attached only when a prompt admission lease is acquired with an
 * explicit message ID; release frames always omit it.
 */
export const Activity = Event.define({
  type: "session.tree.activity",
  schema: {
    rootID: SessionID,
    sessionID: SessionID,
    active: Schema.Int.check(
      Schema.isGreaterThanOrEqualTo(0),
      Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER),
    ),
    messageID: optional(SessionV1.MessageID),
  },
})

export const Definitions = Event.inventory(Activity)
