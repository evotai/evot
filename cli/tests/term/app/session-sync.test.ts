import { afterEach, describe, expect, test } from 'bun:test'
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import stripAnsi from 'strip-ansi'
import {
  SessionTranscriptSync,
  projectSyncedBatch,
  type StoredTranscriptEntry,
  type TranscriptSyncBatch,
} from '../../../src/term/app/session/session-sync.js'

const roots: string[] = []
const syncers: SessionTranscriptSync[] = []

function makeRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'evot-session-sync-'))
  roots.push(root)
  return root
}

function sessionDir(root: string, sessionId: string): string {
  const dir = join(root, 'sessions', sessionId)
  mkdirSync(dir, { recursive: true })
  return dir
}

function appendBatch(root: string, sessionId: string, entries: StoredTranscriptEntry[]): void {
  const dir = sessionDir(root, sessionId)
  appendFileSync(join(dir, 'transcript.jsonl'), `${JSON.stringify(entries)}\n`)
}

function entry(
  sessionId: string,
  seq: number,
  item: StoredTranscriptEntry['item'],
  created_at = '2026-12-09T11:13:29.000Z',
): StoredTranscriptEntry {
  return { session_id: sessionId, seq, turn: 1, item, created_at }
}

async function waitUntil(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await Bun.sleep(20)
  }
  throw new Error('Timed out waiting for condition')
}

afterEach(() => {
  for (const sync of syncers.splice(0)) sync.dispose()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe('SessionTranscriptSync', () => {
  test('automatically syncs new turns appended by another window without replaying prior history', async () => {
    const root = makeRoot()
    const sid = '01a1a11d-b2cc-7c71-aa68-c43c4346c6ea'
    appendBatch(root, sid, [
      entry(sid, 1, { type: 'user', text: 'earlier question' }),
      entry(sid, 2, { type: 'assistant', content: [{ type: 'text', text: 'earlier answer' }] }),
    ])

    const received: TranscriptSyncBatch[] = []
    const sync = new SessionTranscriptSync({
      root,
      isBusy: () => false,
      onBatch: batch => received.push(batch),
      debounceMs: 20,
      pollMs: 100,
    })
    syncers.push(sync)
    sync.bind(sid)

    // Initial bind snapshots EOF without re-emitting history already shown on resume.
    expect(received).toHaveLength(0)

    // Another window resumes the same session and completes a new turn.
    appendBatch(root, sid, [
      entry(sid, 3, { type: 'user', text: 'hi from iphone' }, '2026-12-09T11:13:29.000Z'),
      entry(sid, 4, {
        type: 'assistant',
        content: [
          { type: 'thinking', text: 'Keep it short.' },
          { type: 'text', text: '你好。' },
        ],
      }, '2026-12-09T11:13:31.000Z'),
      entry(sid, 5, {
        type: 'stats',
        kind: 'run_finished',
        data: { duration_ms: 3000, turn_count: 1 },
      }, '2026-12-09T11:13:31.000Z'),
    ])

    await waitUntil(() => received.length === 1)
    expect(received[0]!.entries.map(e => e.seq)).toEqual([3, 4, 5])

    const projected = projectSyncedBatch(received[0]!)
    expect(projected.messages.map(m => [m.role, m.text])).toEqual([
      ['user', 'hi from iphone'],
      ['assistant', '你好。'],
    ])
    expect(projected.messages[0]!.timestamp).toBe(Date.parse('2026-12-09T11:13:29.000Z'))
    const compactText = projected.compactLines.map(l => stripAnsi(l.text)).join('\n')
    const expandedText = projected.expandedLines.map(l => stripAnsi(l.text)).join('\n')
    expect(compactText).toContain('hi from iphone')
    expect(compactText).toContain('你好。')
    expect(compactText).toContain('Ran for 3s')
    expect(expandedText).toContain('Keep it short.')
    expect(projected.footerText).toContain('Ran for 3s')
  })

  test('supports bidirectional ping-pong sync between two windows without echoing local writes', async () => {
    const root = makeRoot()
    const sid = '01a1a11d-b2cc-7c71-aa68-c43c4346c6eb'
    sessionDir(root, sid)

    const seenA: number[][] = []
    const seenB: number[][] = []
    let busyA = false
    let busyB = false

    const syncA = new SessionTranscriptSync({
      root,
      isBusy: () => busyA,
      onBatch: batch => seenA.push(batch.entries.map(e => e.seq)),
      debounceMs: 20,
      pollMs: 80,
    })
    const syncB = new SessionTranscriptSync({
      root,
      isBusy: () => busyB,
      onBatch: batch => seenB.push(batch.entries.map(e => e.seq)),
      debounceMs: 20,
      pollMs: 80,
    })
    syncers.push(syncA, syncB)

    // Window A runs turn 1, then binds/absorbs its own write.
    busyA = true
    appendBatch(root, sid, [
      entry(sid, 1, { type: 'user', text: 'from A' }),
      entry(sid, 2, { type: 'assistant', content: [{ type: 'text', text: 'reply 1' }] }),
    ])
    busyA = false
    syncA.bindOrAbsorb(sid)

    // Window B resumes the same session (reads seq 1..2 on resume) and binds.
    syncB.bind(sid)
    expect(seenA).toEqual([])
    expect(seenB).toEqual([])

    // Window B runs turn 2 and absorbs its own write -> Window A receives seq 3..4.
    busyB = true
    appendBatch(root, sid, [
      entry(sid, 3, { type: 'user', text: 'from B' }),
      entry(sid, 4, { type: 'assistant', content: [{ type: 'text', text: 'reply 2' }] }),
    ])
    busyB = false
    syncB.bindOrAbsorb(sid)

    await waitUntil(() => seenA.length === 1)
    expect(seenA).toEqual([[3, 4]])
    expect(seenB).toEqual([])

    // Window A now runs turn 3 and absorbs its own write -> Window B receives seq 5..6.
    busyA = true
    appendBatch(root, sid, [
      entry(sid, 5, { type: 'user', text: 'back from A' }),
      entry(sid, 6, { type: 'assistant', content: [{ type: 'text', text: 'reply 3' }] }),
    ])
    busyA = false
    syncA.bindOrAbsorb(sid)

    await waitUntil(() => seenB.length === 1)
    expect(seenB).toEqual([[5, 6]])
    expect(seenA).toEqual([[3, 4]])
  })

  test('holds back an assistant tool call until its tool_result lands, then emits them together', () => {
    const root = makeRoot()
    const sid = '01a1a11d-b2cc-7c71-aa68-c43c4346c6ec'
    sessionDir(root, sid)

    const received: TranscriptSyncBatch[] = []
    const sync = new SessionTranscriptSync({
      root,
      isBusy: () => false,
      onBatch: batch => received.push(batch),
      pollMs: 0,
    })
    syncers.push(sync)
    sync.bind(sid)

    // Rare mid-turn flush: tool_call landed before its tool_result.
    appendBatch(root, sid, [
      entry(sid, 1, { type: 'user', text: 'check xcode' }),
      entry(sid, 2, {
        type: 'assistant',
        content: [{ type: 'tool_call', id: 'tc-1', name: 'bash', input: { command: 'xcode-select -p' } }],
      }),
    ])
    expect(sync.syncNow()).toBeNull()
    expect(received).toHaveLength(0)

    // Tool result arrives on the next line -> both lines emit together cleanly.
    appendBatch(root, sid, [
      entry(sid, 3, {
        type: 'tool_result',
        tool_call_id: 'tc-1',
        tool_name: 'bash',
        content: '/Applications/Xcode.app/Contents/Developer',
        is_error: false,
      }),
    ])
    const batch = sync.syncNow()
    expect(batch?.entries.map(e => e.seq)).toEqual([1, 2, 3])
    const projected = projectSyncedBatch(batch!)
    const assistant = projected.messages.find(m => m.role === 'assistant')
    const toolBlock = assistant?.content?.find(b => b.type === 'tool_call')
    expect(toolBlock?.type === 'tool_call' && toolBlock.toolCall.status).toBe('done')
  })

  test('projects raw provenance instead of showing runtime-only transcript text', () => {
    const root = makeRoot()
    const sid = '01a1a11d-b2cc-7c71-aa68-c43c4346c6f1'
    sessionDir(root, sid)
    const received: TranscriptSyncBatch[] = []
    const sync = new SessionTranscriptSync({
      root,
      isBusy: () => false,
      onBatch: batch => received.push(batch),
      pollMs: 0,
    })
    syncers.push(sync)
    sync.bind(sid)
    appendBatch(root, sid, [
      entry(sid, 1, {
        type: 'user',
        text: '怎么这么慢啊\nThe following is a <SYSTEM_MESSAGE> not actually sent by the user.',
        content: [
          { type: 'text', text: '怎么这么慢啊' },
          { type: 'text', text: 'The following is a <SYSTEM_MESSAGE> not actually sent by the user.' },
        ],
        provenance: {
          schema_version: 1,
          mid_run: true,
          delivery: 'steer',
          sources: [
            { source: 'user' },
            { source: 'runtime', kind: 'steer_notice' },
          ],
        },
      } as unknown as StoredTranscriptEntry['item']),
    ])
    const projected = projectSyncedBatch(sync.syncNow()!)
    expect(projected.messages.map(m => [m.role, m.text])).toEqual([['user', '怎么这么慢啊']])
    expect(projected.compactLines.map(l => stripAnsi(l.text)).join('\n')).not.toContain('SYSTEM_MESSAGE')
  })

  test('absorbs a late local flush during the interrupt grace window', async () => {
    const root = makeRoot()
    const sid = '01a1a11d-b2cc-7c71-aa68-c43c4346c6f2'
    sessionDir(root, sid)
    const file = join(sessionDir(root, sid), 'transcript.jsonl')
    writeFileSync(file, '')
    const received: TranscriptSyncBatch[] = []
    const sync = new SessionTranscriptSync({
      root,
      isBusy: () => false,
      onBatch: batch => received.push(batch),
      debounceMs: 10,
      pollMs: 30,
    })
    syncers.push(sync)
    sync.bind(sid)
    sync.absorbAfterInterrupt(sid)
    appendBatch(root, sid, [entry(sid, 1, { type: 'user', text: 'late local prompt' })])
    expect(sync.syncNow()).toBeNull()
    await Bun.sleep(350)
    expect(received).toHaveLength(0)
    expect(sync.syncNow()).toBeNull()
    // Normal external sync resumes after the grace window.
    appendBatch(root, sid, [entry(sid, 2, { type: 'user', text: 'from another window' })])
    expect(sync.syncNow()?.entries.map(e => e.seq)).toEqual([2])
  })

  test('waits for trailing newline on partial writes and skips sync while busy', () => {
    const root = makeRoot()
    const sid = '01a1a11d-b2cc-7c71-aa68-c43c4346c6ed'
    const dir = sessionDir(root, sid)
    const file = join(dir, 'transcript.jsonl')
    writeFileSync(file, '')

    let busy = true
    const received: TranscriptSyncBatch[] = []
    const sync = new SessionTranscriptSync({
      root,
      isBusy: () => busy,
      onBatch: batch => received.push(batch),
      pollMs: 0,
    })
    syncers.push(sync)
    sync.bind(sid)

    const line = JSON.stringify([entry(sid, 1, { type: 'user', text: 'partial' })])
    appendFileSync(file, line.slice(0, 20))
    busy = false
    expect(sync.syncNow()).toBeNull()

    appendFileSync(file, `${line.slice(20)}\n`)
    busy = true
    expect(sync.syncNow()).toBeNull()

    busy = false
    const batch = sync.syncNow()
    expect(batch?.entries.map(e => e.seq)).toEqual([1])
    expect(received).toHaveLength(1)
  })

  test('extracts context window figures from synced llm stats and ignores unbound sessions', () => {
    const root = makeRoot()
    const sid = '01a1a11d-b2cc-7c71-aa68-c43c4346c6ee'
    sessionDir(root, sid)

    const received: TranscriptSyncBatch[] = []
    const sync = new SessionTranscriptSync({
      root,
      isBusy: () => false,
      onBatch: batch => received.push(batch),
      pollMs: 0,
    })
    syncers.push(sync)
    sync.bind(sid)

    appendBatch(root, sid, [
      entry(sid, 1, {
        type: 'stats',
        kind: 'llm_call_started',
        data: { estimated_context_tokens: 12000, context_window: 200000 },
      }),
      entry(sid, 2, {
        type: 'stats',
        kind: 'llm_call_completed',
        data: { usage: { input: 10000, cache_read: 5000, cache_write: 500 }, context_window: 200000 },
      }),
    ])
    const batch = sync.syncNow()
    expect(batch).not.toBeNull()
    const projected = projectSyncedBatch(batch!)
    expect(projected.contextTokens).toBe(15500)
    expect(projected.contextWindow).toBe(200000)

    sync.unbind()
    appendBatch(root, sid, [entry(sid, 3, { type: 'user', text: 'after unbind' })])
    expect(sync.syncNow()).toBeNull()
    expect(received).toHaveLength(1)
  })
})
