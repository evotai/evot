import type { Phase } from './discovery.js'

interface Activity { phase?: Phase; updatedAt?: number; unshared?: boolean }
export function isInProgress(phase?: Phase): boolean {
  return phase === 'input' || phase === 'working' || phase === 'busy'
}
function tier({ phase, unshared }: Activity): number {
  return isInProgress(phase) ? 0 : phase === 'idle' || unshared ? 1 : 2
}

/** Work in progress first, then other open windows (shared or not), then saved history. */
export function compareActivity(a: Activity, b: Activity): number {
  return tier(a) - tier(b) || (b.updatedAt ?? 0) - (a.updatedAt ?? 0)
}

interface CatalogWindow extends Activity { terminal?: string; parked?: boolean; remoteOnly?: boolean; kind?: string }

/** An idle phone-created window parked in the background still belongs to history. */
export function hasOpenWindow(row: CatalogWindow): boolean {
  return !row.parked && (!!row.terminal || !!row.unshared || row.kind === 'private')
}

export function hasActiveWork(row: CatalogWindow): boolean {
  return hasOpenWindow(row) && !row.unshared && isInProgress(row.phase)
}

const groupRank = { computer: 0, remote: 1, recent: 2 } as const

export function sessionGridGroup(row: CatalogWindow): keyof typeof groupRank {
  if (!hasOpenWindow(row)) return 'recent'
  return row.remoteOnly ? 'remote' : 'computer'
}

export function compareGridGroups(a: CatalogWindow, b: CatalogWindow): number {
  return groupRank[sessionGridGroup(a)] - groupRank[sessionGridGroup(b)]
}
