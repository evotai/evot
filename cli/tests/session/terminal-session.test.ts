import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { SessionMeta } from '../../src/native/index.js'
import {
  lookupTerminalSession,
  recordTerminalSession,
  resolveTerminalKey,
  selectContinueSession,
} from '../../src/session/terminal-session.js'
import { listOccupiedSessions } from '../../src/features/restart/client.js'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

function meta(id: string, cwd: string, updatedAt: string, source?: string): SessionMeta {
  return {
    session_id: id,
    cwd,
    created_at: updatedAt,
    updated_at: updatedAt,
    title: id,
    ...(source ? { source } : {}),
  } as SessionMeta
}

describe('resolveTerminalKey', () => {
  test('prefers explicit slot and terminal multiplexer / emulator pane identifiers in priority order', () => {
    expect(resolveTerminalKey({ env: { EVOT_SESSION_SLOT: 'agent-1', TMUX_PANE: '%1' }, ttyId: '99', ppid: 500 }))
      .toBe('slot:agent-1')

    const tmuxA = resolveTerminalKey({ env: { TMUX: '/tmp/tmux-501/default,123,0', TMUX_PANE: '%7' }, ttyId: '99', ppid: 500 })
    const tmuxB = resolveTerminalKey({ env: { TMUX: '/tmp/tmux-501/other,456,0', TMUX_PANE: '%7' }, ttyId: '99', ppid: 500 })
    expect(tmuxA).toMatch(/^tmux:[0-9a-f]{12}:%7$/)
    expect(tmuxA).not.toBe(tmuxB)

    expect(resolveTerminalKey({ env: { WEZTERM_PANE: '42', ITERM_SESSION_ID: 'w0t0p0:abc' }, ttyId: null }))
      .toBe('wezterm:42')
    expect(resolveTerminalKey({ env: { ITERM_SESSION_ID: 'w0t0p0:abc', TERM_SESSION_ID: 'foo' }, ttyId: null }))
      .toBe('iterm:w0t0p0:abc')
    expect(resolveTerminalKey({ env: { KITTY_PID: '111', KITTY_WINDOW_ID: '3' }, ttyId: null }))
      .toBe('kitty:111:3')
    expect(resolveTerminalKey({ env: { ZELLIJ_SESSION_NAME: 'work', ZELLIJ_PANE_ID: '5' }, ttyId: null }))
      .toBe('zellij:work:5')
    expect(resolveTerminalKey({ env: { WT_SESSION: 'win-guid' }, ttyId: null }))
      .toBe('wt:win-guid')
    expect(resolveTerminalKey({ env: { TERM_SESSION_ID: 'apple-term-1' }, ttyId: null }))
      .toBe('term:apple-term-1')
  })

  test('falls back to controlling TTY device + parent shell PID, and returns null without a TTY', () => {
    expect(resolveTerminalKey({ env: {}, ttyId: '268435463', ppid: 41200 }))
      .toBe('tty:268435463:ppid:41200')
    expect(resolveTerminalKey({ env: {}, ttyId: null, ppid: 41200 })).toBeNull()
  })
})

describe('terminal session store', () => {
  test('isolates parallel panes in the same cwd and isolates different cwds in the same pane', () => {
    const storePath = join(tempDir('evot-term-sessions-'), 'terminal-sessions.json')
    const paneA = { storePath, env: { TMUX_PANE: '%1' }, ttyId: null }
    const paneB = { storePath, env: { TMUX_PANE: '%2' }, ttyId: null }

    recordTerminalSession('sess-a-bendbox', '/work/bendbox', { ...paneA, now: () => 1000 })
    recordTerminalSession('sess-b-bendbox', '/work/bendbox', { ...paneB, now: () => 2000 })
    recordTerminalSession('sess-a-evot', '/work/evot', { ...paneA, now: () => 3000 })

    expect(lookupTerminalSession('/work/bendbox', paneA)).toBe('sess-a-bendbox')
    expect(lookupTerminalSession('/work/bendbox', paneB)).toBe('sess-b-bendbox')
    expect(lookupTerminalSession('/work/evot', paneA)).toBe('sess-a-evot')
    expect(lookupTerminalSession('/work/evot', paneB)).toBeNull()
  })

  test('recovers cleanly from corrupt files and bounds store size via LRU pruning', () => {
    const storePath = join(tempDir('evot-term-prune-'), 'terminal-sessions.json')
    writeFileSync(storePath, '{not valid json')
    expect(lookupTerminalSession('/work', { storePath, env: { TMUX_PANE: '%1' }, ttyId: null })).toBeNull()

    recordTerminalSession('s1', '/w1', { storePath, env: { TMUX_PANE: '%1' }, ttyId: null, now: () => 10, maxEntries: 2 })
    recordTerminalSession('s2', '/w2', { storePath, env: { TMUX_PANE: '%2' }, ttyId: null, now: () => 20, maxEntries: 2 })
    recordTerminalSession('s3', '/w3', { storePath, env: { TMUX_PANE: '%3' }, ttyId: null, now: () => 30, maxEntries: 2 })

    expect(lookupTerminalSession('/w1', { storePath, env: { TMUX_PANE: '%1' }, ttyId: null })).toBeNull()
    expect(lookupTerminalSession('/w2', { storePath, env: { TMUX_PANE: '%2' }, ttyId: null })).toBe('s2')
    expect(lookupTerminalSession('/w3', { storePath, env: { TMUX_PANE: '%3' }, ttyId: null })).toBe('s3')
  })
})

describe('selectContinueSession', () => {
  const sessions = [
    meta('sess-old', '/work', '2026-12-24T10:00:00Z'),
    meta('sess-mid', '/work', '2026-12-24T11:00:00Z'),
    meta('sess-newest', '/work', '2026-12-24T12:00:00Z'),
    meta('sess-auto', '/work', '2026-12-24T13:00:00Z', 'automation'),
    meta('sess-other-cwd', '/other', '2026-12-24T14:00:00Z'),
  ]

  test('prefers this terminal pane session even when another pane updated a newer session in the same cwd', () => {
    expect(selectContinueSession(sessions, '/work', {
      terminalSessionId: 'sess-old',
      occupiedSessionIds: new Set(['sess-newest']),
    })).toEqual({ session: sessions[0], source: 'terminal' })
  })

  test('in a fresh pane, skips sessions occupied by live windows and picks the newest unoccupied cwd session', () => {
    expect(selectContinueSession(sessions, '/work', {
      terminalSessionId: 'deleted-session-id',
      occupiedSessionIds: new Set(['sess-newest']),
    })).toEqual({ session: sessions[1], source: 'unoccupied' })
  })

  test('falls back to newest interactive cwd session when all cwd sessions are occupied', () => {
    expect(selectContinueSession(sessions, '/work', {
      occupiedSessionIds: new Set(['sess-old', 'sess-mid', 'sess-newest']),
    })).toEqual({ session: sessions[2], source: 'latest' })
  })

  test('returns none when cwd has no interactive sessions', () => {
    expect(selectContinueSession([sessions[3]!, sessions[4]!], '/work')).toEqual({
      session: undefined,
      source: 'none',
    })
  })
})

describe('listOccupiedSessions', () => {
  test('reads active sessions from sibling private sockets and excludes own pid', async () => {
    const dir = tempDir('evot-occupied-')
    const otherId = '11111111-1111-4111-8111-111111111111'
    const ownId = '22222222-2222-4222-8222-222222222222'
    const otherServer = Bun.serve({
      unix: join(dir, `${otherId}.sock`),
      fetch: () => Response.json({ pid: 999991, session: 'sess-live-other', terminal: otherId, hosting: false, outdated: false, restart: 'none' }),
    })
    const ownServer = Bun.serve({
      unix: join(dir, `${ownId}.sock`),
      fetch: () => Response.json({ pid: process.pid, session: 'sess-self', terminal: ownId, hosting: false, outdated: false, restart: 'none' }),
    })
    try {
      const occupied = await listOccupiedSessions(dir)
      expect(occupied.has('sess-live-other')).toBe(true)
      expect(occupied.has('sess-self')).toBe(false)
    } finally {
      otherServer.stop(true)
      ownServer.stop(true)
    }
  })
})
