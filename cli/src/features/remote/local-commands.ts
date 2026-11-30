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

// These command names show results in the Remote transcript, not a prompt
// bubble. This is only the shared inventory; the host still checks arguments,
// window ownership and run state on every submission.
export function remoteLocalCommand(name: string | undefined): RemoteLocalCommand | null {
  switch (name) {
    case '/share': return 'share'
    case '/version': return 'version'
    case '/log': return 'log'
    case '/done': return 'done'
    case '/_mem': return 'mem'
    case '/compact': return 'compact'
    case '/clear': return 'clear'
    case '/fork': return 'fork'
    case '/back': return 'back'
    case '/loop': return 'loop'
    case '/clip': return 'clip'
    case '/update': return 'update'
    case '/restart': return 'restart'
    case '/skill': return 'skill'
    case '/privacy': return 'privacy'
    case '/env': return 'env'
    case '/compute': return 'compute'
    default: return null
  }
}

/** Local commands that intentionally switch or clear the followed window's session ID. */
export function remoteSessionSwitchCommand(name: string | null | undefined): boolean {
  return name === '/clear' || name === '/fork' || name === '/back'
}
