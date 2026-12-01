export type RemoteLocalCommand =
  | 'share'
  | 'version'
  | 'log'
  | 'done'
  | 'mem'
  | 'compact'
  | 'clear'
  | 'fork'
  | 'back'
  | 'loop'
  | 'clip'
  | 'update'
  | 'restart'
  | 'skill'
  | 'privacy'
  | 'env'
  | 'compute'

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
}

// These command names show results in the Remote transcript, not a prompt
// bubble. The host still checks arguments, window ownership and run state on
// every submission; this table is the one place those rules live.
// Browser-bundled: keep this module free of Node imports.
const REMOTE_LOCAL_COMMANDS: Readonly<Record<string, RemoteCommandPolicy>> = {
  '/share': { kind: 'share', foreground: false, args: 'any' },
  '/version': { kind: 'version', foreground: false, args: 'none' },
  '/log': { kind: 'log', foreground: false, args: 'any' },
  '/done': { kind: 'done', foreground: false, args: 'none' },
  '/_mem': { kind: 'mem', foreground: false, args: 'none' },
  '/compact': { kind: 'compact', foreground: false, args: 'any' },
  '/clear': { kind: 'clear', foreground: false, args: 'none', switchesSession: true },
  '/fork': { kind: 'fork', foreground: true, args: 'any', switchesSession: true },
  '/back': { kind: 'back', foreground: true, args: 'any', switchesSession: true },
  '/loop': { kind: 'loop', foreground: false, args: 'any' },
  '/clip': { kind: 'clip', foreground: false, args: 'any' },
  '/update': { kind: 'update', foreground: true, args: 'none' },
  '/restart': { kind: 'restart', foreground: false, args: ['now', 'cancel'], usage: '/restart [now | cancel]' },
  '/skill': { kind: 'skill', foreground: true, args: 'any' },
  '/privacy': { kind: 'privacy', foreground: true, args: 'any' },
  '/env': { kind: 'env', foreground: true, args: 'any' },
  '/compute': { kind: 'compute', foreground: false, args: 'any' },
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
