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
  /** Safe to dispatch while a main model turn is streaming (e.g. `/btw`). */
  runSafe?: true
}

// These command names show results in the Remote transcript, not a prompt
// bubble. The host still checks arguments, window ownership and run state on
// every submission; this table is the one place those rules live.
// Browser-bundled: keep this module free of Node imports.
const REMOTE_LOCAL_COMMANDS: Readonly<Record<string, RemoteCommandPolicy>> = {
  '/btw': { kind: 'btw', foreground: false, args: 'any', usage: '/btw <question>', runSafe: true },
  '/version': { kind: 'version', foreground: false, args: 'none' },
  '/log': { kind: 'log', foreground: false, args: ['shot'], usage: '/log [shot]' },
  '/compact': { kind: 'compact', foreground: false, args: 'any' },
  '/update': { kind: 'update', foreground: true, args: 'none' },
  '/restart': { kind: 'restart', foreground: false, args: ['now', 'cancel'], usage: '/restart [now | cancel]' },
  '/sandbox': { kind: 'sandbox', foreground: false, args: 'any' },
  '/skill': { kind: 'skill', foreground: true, args: 'any' },
  '/env': { kind: 'env', foreground: true, args: 'any' },
}

export function remoteCommandPolicy(name: string | null | undefined): RemoteCommandPolicy | null {
  return name && Object.hasOwn(REMOTE_LOCAL_COMMANDS, name) ? REMOTE_LOCAL_COMMANDS[name]! : null
}

export function remoteLocalCommand(name: string | null | undefined): RemoteLocalCommand | null {
  return remoteCommandPolicy(name)?.kind ?? null
}

/** Local commands that intentionally switch or clear the followed window's session ID. */
export function remoteSessionSwitchCommand(name: string | null | undefined): boolean {
  return remoteCommandPolicy(name)?.switchesSession === true
}
