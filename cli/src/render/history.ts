/**
 * Replay a saved transcript as terminal output: the same cards, folds and
 * event collapsing the live run produced, rebuilt from stored messages.
 */

import { assistantContentToOutputLines } from './assistant.js'
import type { UIMessage, VerboseEvent } from './message-types.js'
import {
  buildAssistantLines,
  buildCompactionLines,
  buildEventCard,
  buildSavedPrivacyCard,
  buildUserMessage,
  errorTailOf,
  genId,
  isVisibleEvent,
  withoutRedundantErrorTail,
  type OutputLine,
} from './output.js'

export function messagesToOutputLines(messages: UIMessage[], expanded: boolean = false): OutputLine[] {
  const lines: OutputLine[] = []
  for (const msg of messages) {
    if (msg.privacyCard) {
      lines.push(...buildSavedPrivacyCard(msg.privacyCard))
      continue
    }
    if (msg.compaction) {
      lines.push(...buildCompactionLines(msg.compaction, expanded))
      continue
    }
    if (msg.role === 'system') {
      lines.push({ id: genId('system'), kind: 'system', text: msg.text })
      continue
    }
    if (msg.role === 'user') {
      const userLines = buildUserMessage(msg.text, msg.timestamp)
      // Replay uses zero for unavailable timestamps. Never display epoch time
      // (08:00 AM in UTC+8) as though the user sent their message then.
      if (!Number.isFinite(msg.timestamp) || msg.timestamp <= 0) {
        for (const line of userLines) delete line.timestamp
      }
      lines.push(...userLines)
      continue
    }

    // Replay the same always-visible event cards as the live stream — which
    // means collapsing a retry storm the same way. The live path drops the
    // repeats before they reach scrollback; a stored transcript still holds
    // every attempt, so resuming a session would bring the wall of duplicate
    // 529s back. Rendering is the only thing filtered here: the events stay in
    // the transcript, so no stored data changes meaning.
    if (msg.verboseEvents) {
      let retryCardShown = false
      let lastErrorShown: string | null = null
      // Mirrors the live hold: a call's first failure and its first retry wait
      // for the next attempt. Recovered, they are dropped; failed again, they
      // show once and the rest of the storm stays collapsed.
      let held: VerboseEvent[] = []
      let heldRetry = false
      const show = (evt: VerboseEvent) => {
        if (!isVisibleEvent(evt)) return
        const card = withoutRedundantErrorTail(evt, lastErrorShown).card
        if (card) {
          lines.push(...buildEventCard(card))
        }
        lastErrorShown = errorTailOf(evt) ?? lastErrorShown
      }
      const release = () => {
        for (const evt of held) show(evt)
        held = []
        heldRetry = false
      }
      for (const evt of msg.verboseEvents) {
        // A re-attempt's start belongs to the storm it retries.
        if (evt.kind === 'llm_call' && (evt.attempt ?? 0) > 0) continue
        const isRetry = evt.kind === 'llm_retry'
        const isFailedCall = evt.kind === 'llm_completed' && evt.card?.kind === 'llm' && evt.card.mark === '✗'

        if (isRetry || isFailedCall) {
          // Spinner-only attempts never claim the visible retry slot. A
          // failed completion can still settle an earlier, unrelated retry.
          if (!isVisibleEvent(evt)) {
            if (isFailedCall) release()
            continue
          }
          if (heldRetry) {
            release()
            continue
          }
          if (retryCardShown && held.length === 0) continue
          if (isRetry) {
            retryCardShown = true
            heldRetry = true
          }
          held.push(evt)
          continue
        }
        // Anything else — a successful call, a compaction — ends the storm,
        // so a later independent failure is announced rather than swallowed.
        if (heldRetry && evt.kind === 'llm_completed' && !evt.card) held = []
        release()
        retryCardShown = false
        lastErrorShown = null
        show(evt)
      }
      // Assistant messages close on the reply's completion, so a retry still
      // held here is the attempt that produced this message's content.
      if (heldRetry && (msg.content?.length || msg.text.trim())) held = []
      release()
    }

    if (msg.content) {
      lines.push(...assistantContentToOutputLines(msg.content, expanded))
    } else if (msg.text.trim()) {
      // Legacy UI messages created before ordered assistant content existed.
      lines.push(...buildAssistantLines(msg.text))
    }
  }
  return lines
}
