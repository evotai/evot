import type { UIAssistantBlock } from '../../../render/message-types.js'
import { isStepTrayOpen, type StepItem } from '../progress/step-tray.js'

/** Limit label churn, not delivery of tool events. Phase/owner changes and
 * interactive waits take effect immediately. Only hold a still-valid label. */
export class ActivityLabel {
  private last?: { owner: unknown; phase: string; label: string; since: number }

  select(owner: unknown, phase: string, candidate: string | undefined, now: number, valid = true) {
    const last = this.last
    if (!candidate) {
      this.last = undefined
      return undefined
    }
    if (valid && last && last.owner === owner && last.phase === phase && now >= last.since
        && (last.label === candidate || now - last.since < 1500)) return last.label
    this.last = { owner, phase, label: candidate, since: now }
    return candidate
  }

  get current() { return this.last?.label }
}

/** In compact mode keep streaming tool drafts off the timeline, and prevent
 * a parallel result from leapfrogging an earlier pending card. Reasoning keeps
 * its own live folded window in place. Never filter settled history. */
export function liveTimeline(content: UIAssistantBlock[], expanded: boolean): UIAssistantBlock[] {
  if (expanded) return content
  for (let i = 0; i < content.length; i++) {
    const b = content[i]!
    if (b.type !== 'tool_call') continue
    const call = b.toolCall
    if (call.status === 'queued' && !call.argsComplete) return content.slice(0, i)
    if ((call.status === 'queued' || call.status === 'running') && i + 1 < content.length) return content.slice(0, i + 1)
  }
  return content
}

/** Shared priority decisions. Each client still chooses its own dimensions. */
export function liveSlots(input: { active: boolean; steps: readonly StepItem[]; covered: boolean; typingCommand: boolean;
  hasBtw: boolean; hasActivity: boolean; backgroundOnly: boolean; hasActiveItems: boolean }) {
  const showActivity = input.hasActivity && !(input.backgroundOnly && input.hasActiveItems)
  const free = !input.covered && !input.typingCommand
  return {
    activity: showActivity,
    steps: !input.covered && isStepTrayOpen(input.steps, input.active),
    card: !free ? null : input.hasBtw ? 'btw' : !input.active && !input.hasActivity && !input.hasActiveItems ? 'idle' : null,
  }
}
