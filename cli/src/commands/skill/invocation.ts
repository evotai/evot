import { join } from 'node:path'
import { buildCommandPrompt } from '../../session/command-envelope.js'
import { isSlashCommand, resolveCommand } from '../index.js'
import type { SkillEntry } from './scan.js'

export const SCHEDULE_COMMAND_INSTRUCTIONS = [
  'Please use the schedule tool to create a schedule as specified by the user.',
  '',
  'If what to do or when/how often to run it is missing or ambiguous (for example, bare `/schedule`), call `ask_user` (when available) in a single batched call instead of asking in plain text. Only ask about missing details:',
  '- Task (only if missing): if prior conversation messages clearly suggest 2–3 concrete candidate tasks, offer them as clickable options (put the best match first with `(Recommended)`); otherwise (for example, a new session with no prior conversation), pass `"options": []` so `ask_user` opens a direct text input — never invent generic repository or build tasks from workspace files.',
  '- Schedule (only if missing): offer 3–4 concrete clickable choices covering common recurring intervals and a concrete one-time delay (for example, every hour `(Recommended)`, every 30 minutes, daily at 09:00, and in 30 minutes one-time). Do not add an "Other" option (the UI provides custom input) and do not ask a separate timer-vs-cron mode question.',
  '',
  'Match the user\'s or conversation\'s language. Once the task and timing are clear, call `schedule` (or `manage_task` if the user wants to inspect or cancel existing schedules) directly.',
].join('\n')

function formatLocalIsoTime(now = new Date()): string {
  const pad = (value: number) => String(value).padStart(2, '0')
  const offsetMin = -now.getTimezoneOffset()
  const sign = offsetMin >= 0 ? '+' : '-'
  const absOffset = Math.abs(offsetMin)
  const tzOffset = `${sign}${pad(Math.floor(absOffset / 60))}:${pad(absOffset % 60)}`
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}T${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}${tzOffset}`
}

export function buildScheduleCommandInstructions(now = new Date()): string {
  return `The current local time is: ${formatLocalIsoTime(now)}.\n\n${SCHEDULE_COMMAND_INSTRUCTIONS}`
}

/** Skills and prompt-expanding commands (like `/schedule`) are model input, not
 * local control commands. This same expansion is used for immediate input,
 * steering and deferred input; queueing never turns a local command into prose
 * for the model. No skill body is loaded speculatively. */
export function promptInput(text: string, skills: readonly SkillEntry[] = []): string | null {
  const resolved = resolveCommand(text, skills)
  if (resolved.kind === 'skill') {
    return buildCommandPrompt({
      name: 'skill', input: text,
      instructions: `Use the ${resolved.name.slice(1)} skill. Read ${JSON.stringify(join(resolved.dir, 'SKILL.md'))} and follow its instructions before proceeding.`,
      text: text.trim().replace(/^\S+\s*/, ''),
    })
  }
  if (resolved.kind === 'resolved' && resolved.name === '/schedule') {
    return buildCommandPrompt({
      name: 'schedule',
      input: text,
      instructions: buildScheduleCommandInstructions(),
      text: text.trim().replace(/^\S+\s*/, ''),
    })
  }
  return isSlashCommand(text) ? null : text
}
