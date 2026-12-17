export type RemoteLocalCommand =
  | 'btw'
  | 'version'
  | 'log'
  | 'compact'
  | 'update'
  | 'restart'
  | 'skill'
  | 'sandbox'
  | 'env'
  | 'share'

/** How a builtin behaves when a Remote window submits it. */
export interface RemoteCommandPolicy {
  kind: RemoteLocalCommand
  /** Owns the TUI foreground until it finishes. */
  foreground: boolean
  /** Arguments it accepts: `none`, a closed set, or anything (checked by its handler). */
  args: 'none' | 'any' | readonly string[]
  /** Usage line shown when the arguments are refused. */
  usage?: string
  /** Switches or clears the followed window's session ID. */
  switchesSession?: true
  /** Safe to dispatch while a main model turn is streaming (matches TUI `runSafe`). */
  runSafe?: true
  /** Allows arguments while streaming when `runSafe` is true (e.g. `/btw <question>`). */
  runSafeWithArgs?: true
}

// These command names show results in the Remote transcript, not a prompt
// bubble. The host still checks arguments, window ownership and run state on
// every submission; this table is the one place those rules live.
// Browser-bundled: keep this module free of Node imports.
const REMOTE_LOCAL_COMMANDS: Readonly<Record<string, RemoteCommandPolicy>> = {
  '/btw': { kind: 'btw', foreground: false, args: 'any', usage: '/btw <question>', runSafe: true, runSafeWithArgs: true },
  '/version': { kind: 'version', foreground: false, args: 'none', runSafe: true },
  '/log': { kind: 'log', foreground: false, args: ['shot'], usage: '/log [shot]', runSafe: true },
  '/compact': { kind: 'compact', foreground: false, args: 'any' },
  '/update': { kind: 'update', foreground: true, args: 'none' },
  '/restart': { kind: 'restart', foreground: false, args: ['now', 'cancel'], usage: '/restart [now | cancel]' },
  '/sandbox': { kind: 'sandbox', foreground: false, args: 'any', runSafe: true },
  '/skill': { kind: 'skill', foreground: true, args: 'any' },
  '/env': { kind: 'env', foreground: true, args: 'any' },
  '/share': { kind: 'share', foreground: false, args: ['team', 'private', 'off'], usage: '/share team | private | off' },
}

const REMOTE_PROMPT_COMMANDS: ReadonlySet<string> = new Set(['/schedule'])

export function remoteCommandPolicy(name: string | null | undefined): RemoteCommandPolicy | null {
  return name && Object.hasOwn(REMOTE_LOCAL_COMMANDS, name) ? REMOTE_LOCAL_COMMANDS[name]! : null
}

export function remoteLocalCommand(name: string | null | undefined): RemoteLocalCommand | null {
  return remoteCommandPolicy(name)?.kind ?? null
}

/** True when this Remote local command may run while a model turn is streaming (1:1 with TUI `isRunSafeCommand`). */
export function remoteCommandRunSafe(name: string | null | undefined, args = ''): boolean {
  const policy = remoteCommandPolicy(name)
  if (!policy?.runSafe) return false
  const trimmed = args.trim()
  if (!trimmed) return true
  if (policy.runSafeWithArgs) return true
  return policy.kind === 'sandbox' && trimmed.toLowerCase() === 'list'
}

/** Builtin commands that expand into normal model prompts on Remote (like skills). */
export function remotePromptCommand(name: string | null | undefined): boolean {
  return !!name && REMOTE_PROMPT_COMMANDS.has(name)
}

/** Local commands that intentionally switch or clear the followed window's session ID. */
export function remoteSessionSwitchCommand(name: string | null | undefined): boolean {
  return remoteCommandPolicy(name)?.switchesSession === true
}
