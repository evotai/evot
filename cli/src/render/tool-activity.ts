/**
 * The model-written `activity` phrase on a tool call ("Checking git status").
 *
 * The engine adds the argument to every user-visible tool schema and strips it
 * before the tool runs (`src/engine/src/tools/activity.rs`). It names the call
 * on the status line and as the title of its row or card.
 */

import type { UIToolCall } from './message-types.js'

export const ACTIVITY_ARG = 'activity'

const MAX_ACTIVITY_CHARS = 60

/** The call's activity phrase, sanitized for one terminal row, if the model wrote one. */
export function toolActivity(call: Pick<UIToolCall, 'args'>): string | undefined {
  const raw = call.args?.[ACTIVITY_ARG]
  if (typeof raw !== 'string') return undefined
  // Untrusted model output: drop terminal controls, keep one short line.
  const text = raw.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').replace(/\s+/g, ' ').trim()
  if (!text) return undefined
  return text.length > MAX_ACTIVITY_CHARS ? `${text.slice(0, MAX_ACTIVITY_CHARS - 1)}…` : text
}
