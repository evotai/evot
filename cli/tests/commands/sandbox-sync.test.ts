import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  composeSandboxSkill,
  extractBendboxReference,
  maintainSandboxCompanion,
  readSandboxSyncStamp,
  syncSandboxSkill,
} from '../../src/commands/skill/sandbox-sync.js'

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

const ADAPTER = `---
name: sandbox
description: Evot sandbox adapter
metadata:
  evot:
    requires:
      bins: [bendbox]
---

## Evot host rules

Use sandbox_propose and evot tool bendbox.
`

const REMOTE_V1 = `---
name: bendbox
description: Standalone bendbox skill
---

Use the standalone bendbox CLI.

Refresh this skill anytime with npx bendbox@latest skill install --all.

## Authentication

Run bendbox login.

## Running commands & guest runtime

- bendbox exec NAME -- 'uname -a'

## Built-in persistent S3 storage

Use s3://bucket/prefix for native throughput.
`

const REMOTE_V2 = REMOTE_V1.replace('Use s3://bucket/prefix for native throughput.', 'Use s3://bucket/prefix (~14 Gbps direct).')

function setupFixture() {
  const root = mkdtempSync(join(tmpdir(), 'evot-sandbox-sync-'))
  roots.push(root)
  const builtinRoot = join(root, 'builtin-skills')
  const runtimeRoot = join(root, 'runtime-skills')
  const toolsRoot = join(root, 'tools')
  mkdirSync(join(builtinRoot, 'sandbox'), { recursive: true })
  writeFileSync(join(builtinRoot, 'sandbox', 'SKILL.md'), ADAPTER)
  return { root, builtinRoot, runtimeRoot, toolsRoot }
}

describe('extractBendboxReference & composeSandboxSkill', () => {
  test('strips remote frontmatter, standalone intro, and Authentication while keeping capability sections', () => {
    const ref = extractBendboxReference(REMOTE_V1)
    expect(ref).not.toContain('name: bendbox')
    expect(ref).not.toContain('npx bendbox@latest skill install')
    expect(ref).not.toContain('## Authentication')
    expect(ref).not.toContain('Run bendbox login')
    expect(ref).toContain('## Running commands & guest runtime')
    expect(ref).toContain('## Built-in persistent S3 storage')

    const merged = composeSandboxSkill(ADAPTER, REMOTE_V1, 'https://box.evot.ai/skill.md')
    expect(merged.startsWith('---\nname: sandbox\n')).toBe(true)
    expect(merged).toContain('## Evot host rules')
    expect(merged).toContain('<!-- Synced from https://box.evot.ai/skill.md -->')
    expect(merged).toContain('## Built-in persistent S3 storage')
  })

  test('rejects remote markdown without valid YAML frontmatter', () => {
    expect(() => extractBendboxReference('# Not a skill')).toThrow('frontmatter')
  })
})

describe('syncSandboxSkill', () => {
  test('syncs over HTTP, respects freshness interval, sends If-None-Match on 304, and updates on change', async () => {
    const { builtinRoot, runtimeRoot, toolsRoot } = setupFixture()
    let nowMs = 10_000_000
    let body = REMOTE_V1
    let etag = '"v1"'
    const seenIfNoneMatch: Array<string | null> = []

    const fetchImpl = (async (_input: unknown, init?: RequestInit) => {
      const headers = new Headers(init?.headers)
      const inm = headers.get('if-none-match')
      seenIfNoneMatch.push(inm)
      if (inm === etag) return new Response(null, { status: 304, headers: { etag } })
      return new Response(body, { status: 200, headers: { etag } })
    }) as unknown as typeof fetch

    const url = 'https://box.evot.ai/skill.md'
    const first = await syncSandboxSkill({ builtinRoot, runtimeRoot, toolsRoot, url, intervalMs: 60_000, now: () => nowMs, fetchImpl })
    expect(first).toEqual({ kind: 'synced', source: 'remote', etag: '"v1"' })
    expect(seenIfNoneMatch).toEqual([null])
    const targetPath = join(runtimeRoot, 'sandbox', 'SKILL.md')
    expect(readFileSync(targetPath, 'utf8')).toContain('Use s3://bucket/prefix for native throughput.')

    // Fresh within interval: zero HTTP requests.
    nowMs += 30_000
    const fresh = await syncSandboxSkill({ builtinRoot, runtimeRoot, toolsRoot, url, intervalMs: 60_000, now: () => nowMs, fetchImpl })
    expect(fresh).toEqual({ kind: 'fresh' })
    expect(seenIfNoneMatch).toHaveLength(1)

    // Past interval, unchanged ETag -> 304 Not Modified refreshes checkedAt.
    nowMs += 60_000
    const current = await syncSandboxSkill({ builtinRoot, runtimeRoot, toolsRoot, url, intervalMs: 60_000, now: () => nowMs, fetchImpl })
    expect(current).toEqual({ kind: 'current', etag: '"v1"' })
    expect(seenIfNoneMatch).toEqual([null, '"v1"'])
    expect(readSandboxSyncStamp(runtimeRoot)?.checkedAt).toBe(nowMs)

    // Remote changed -> 200 updates runtime-skills/sandbox/SKILL.md.
    body = REMOTE_V2
    etag = '"v2"'
    nowMs += 60_000
    const updated = await syncSandboxSkill({ builtinRoot, runtimeRoot, toolsRoot, url, intervalMs: 60_000, now: () => nowMs, fetchImpl })
    expect(updated).toEqual({ kind: 'synced', source: 'remote', etag: '"v2"' })
    expect(readFileSync(targetPath, 'utf8')).toContain('~14 Gbps direct')

    // Local evot adapter upgrade immediately triggers re-composition without waiting for interval or ETag mismatch.
    writeFileSync(join(builtinRoot, 'sandbox', 'SKILL.md'), ADAPTER.replace('Use sandbox_propose', 'Always use sandbox_propose'))
    const adapterUpgraded = await syncSandboxSkill({ builtinRoot, runtimeRoot, toolsRoot, url, intervalMs: 60_000, now: () => nowMs, fetchImpl })
    expect(adapterUpgraded).toEqual({ kind: 'synced', source: 'remote', etag: '"v2"' })
    expect(readFileSync(targetPath, 'utf8')).toContain('Always use sandbox_propose')
    expect(seenIfNoneMatch[seenIfNoneMatch.length - 1]).toBeNull()
  })

  test('falls back to locally installed bendbox package SKILL.md when offline before first sync', async () => {
    const { builtinRoot, runtimeRoot, toolsRoot } = setupFixture()
    const bendboxDir = join(toolsRoot, 'bendbox', '0.2.6', 'node_modules', 'bendbox')
    mkdirSync(bendboxDir, { recursive: true })
    writeFileSync(join(bendboxDir, 'SKILL.md'), REMOTE_V1)
    writeFileSync(join(toolsRoot, 'bendbox', 'current.json'), JSON.stringify({ version: '0.2.6', checkedAt: 1 }))

    const offlineFetch = (async () => { throw new Error('network down') }) as unknown as typeof fetch
    const outcome = await syncSandboxSkill({ builtinRoot, runtimeRoot, toolsRoot, fetchImpl: offlineFetch })
    expect(outcome).toEqual({ kind: 'synced', source: 'local-tool' })
    const content = readFileSync(join(runtimeRoot, 'sandbox', 'SKILL.md'), 'utf8')
    expect(content).toContain('<!-- Synced from local bendbox package -->')
    expect(content).toContain('## Running commands & guest runtime')
    expect(readSandboxSyncStamp(runtimeRoot)).toBeNull()
  })

  test('maintainSandboxCompanion isolates skill sync errors from managed tool checks', async () => {
    const { builtinRoot, runtimeRoot, toolsRoot } = setupFixture()
    const offlineFetch = (async () => { throw new Error('offline') }) as unknown as typeof fetch
    const result = await maintainSandboxCompanion({ builtinRoot, runtimeRoot, toolsRoot, fetchImpl: offlineFetch })
    expect(result.skill).toBeNull()
    expect(result.tools).toEqual({ updated: [], unchanged: [] })
    expect(result.errors).toHaveLength(1)
    expect(result.errors[0]).toContain('sandbox skill: offline')
  })
})
