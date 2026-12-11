/**
 * Native terminal progress bar via OSC 9;4 (Ghostty, iTerm2 >= 3.6.6,
 * WezTerm, Windows Terminal, ConEmu), matching agy CLI's `termstatus/progressbar.go`.
 *
 * State codes:
 *   0 = hidden/clear, 1 = normal (determinate %), 2 = error, 3 = indeterminate, 4 = paused/attention
 */

import { countSteps, isStepTrayOpen, type StepItem } from '../app/progress/step-tray.js'

export type ProgressBarState = 0 | 1 | 2 | 3 | 4

export interface ProgressBarReport {
  readonly state: ProgressBarState
  readonly percent: number
}

export interface ProgressBarInput {
  readonly active: boolean
  readonly steps: readonly StepItem[]
  readonly waitingForUser?: boolean
  readonly hasWaitingInputTask?: boolean
}

/** Detect terminal support for OSC 9;4 progress bars (`EVOT_PROGRESS_BAR=off|on|auto`). */
export function detectProgressBarSupport(
  env: NodeJS.ProcessEnv = process.env,
  isTTY = Boolean(process.stdout.isTTY),
): boolean {
  const override = env.EVOT_PROGRESS_BAR?.trim().toLowerCase()
  if (override === '0' || override === 'off' || override === 'false') return false
  if (override === '1' || override === 'on' || override === 'true') return isTTY
  if (!isTTY) return false
  if (env.TMUX || env.STY) return false
  if (env.WT_SESSION || env.ConEmuPID) return true
  const prog = (env.TERM_PROGRAM ?? env.LC_TERMINAL ?? '').toLowerCase()
  if (prog.includes('ghostty') || prog.includes('wezterm')) return true
  if (prog.includes('iterm')) {
    const ver = env.TERM_PROGRAM_VERSION ?? env.LC_TERMINAL_VERSION ?? ''
    return isVersionAtLeast(ver, 3, 6, 6)
  }
  return false
}

function isVersionAtLeast(raw: string, major: number, minor: number, patch: number): boolean {
  const parts = raw.split(/[.-]/).slice(0, 3).map(n => Number.parseInt(n, 10))
  const [a = 0, b = 0, c = 0] = parts
  if (a !== major) return a > major
  if (b !== minor) return b > minor
  return c >= patch
}

/** Derive the OSC 9;4 report from live session state. */
export function deriveProgressBar(input: ProgressBarInput): ProgressBarReport {
  if (input.waitingForUser || input.hasWaitingInputTask) {
    return { state: 4, percent: 100 }
  }
  if (!input.active) {
    return { state: 0, percent: 0 }
  }
  if (isStepTrayOpen(input.steps, true)) {
    const { total, done, skipped, failed } = countSteps(input.steps)
    const completed = done + skipped
    const pct = total > 0 ? Math.max(5, Math.min(99, Math.round((completed / total) * 100))) : 0
    return { state: failed > 0 ? 2 : 1, percent: pct }
  }
  return { state: 3, percent: 0 }
}

/** Format an OSC 9;4 escape sequence. */
export function formatProgressBarEscape(report: ProgressBarReport): string {
  const pct = Math.max(0, Math.min(100, Math.round(report.percent)))
  return `\x1b]9;4;${report.state};${pct}\x07`
}

/** Stateful deduped emitter that writes only on state/percent changes. */
export class TerminalProgressBar {
  private lastKey = '0:0'

  constructor(
    private readonly enabled = detectProgressBarSupport(),
    private readonly write: (seq: string) => void = seq => { process.stdout.write(seq) },
  ) {}

  update(input: ProgressBarInput): void {
    if (!this.enabled) return
    const report = deriveProgressBar(input)
    const key = `${report.state}:${report.percent}`
    if (key === this.lastKey) return
    this.lastKey = key
    this.write(formatProgressBarEscape(report))
  }

  clear(): void {
    if (!this.enabled || this.lastKey === '0:0') return
    this.lastKey = '0:0'
    this.write(formatProgressBarEscape({ state: 0, percent: 0 }))
  }
}
