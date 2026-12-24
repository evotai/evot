import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { mkdir, rename, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

import {
  DEFAULT_TOOL_REFRESH_INTERVAL_MS,
  readInstalledToolSkill,
  refreshFloatingTools,
  type ToolRefreshResult,
} from '../../features/skill-tools.js'
import { builtinSkillsRoot, runtimeSkillsRoot } from './paths.js'

export const DEFAULT_SANDBOX_SKILL_URL = 'https://box.evot.ai/skill.md'
export const SANDBOX_SYNC_STAMP_FILE = '.sandbox-sync.json'
export const SANDBOX_SYNC_INTERVAL_MS = DEFAULT_TOOL_REFRESH_INTERVAL_MS
const MAX_REMOTE_SKILL_BYTES = 256 * 1024

export interface SandboxSyncStamp {
  version: 1
  url: string
  checkedAt: number
  adapterHash: string
  remoteHash?: string
  etag?: string
}

export interface SandboxSyncOptions {
  builtinRoot?: string
  runtimeRoot?: string
  toolsRoot?: string
  url?: string
  env?: NodeJS.ProcessEnv
  intervalMs?: number
  force?: boolean
  now?: () => number
  fetchImpl?: typeof fetch
}

export type SandboxSyncOutcome =
  | { kind: 'fresh' }
  | { kind: 'current'; etag?: string }
  | { kind: 'synced'; source: 'remote' | 'local-tool'; etag?: string }
  | { kind: 'skipped'; reason: string }

export interface CompanionMaintenanceOptions extends SandboxSyncOptions {
  registryUrl?: string
}

export interface CompanionMaintenanceResult {
  skill: SandboxSyncOutcome | null
  tools: ToolRefreshResult | null
  errors: string[]
}

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

function resolveSandboxSkillUrl(options: SandboxSyncOptions): string {
  const raw = options.url ?? options.env?.EVOT_SANDBOX_SKILL_URL?.trim() ?? process.env.EVOT_SANDBOX_SKILL_URL?.trim()
  const candidate = raw || DEFAULT_SANDBOX_SKILL_URL
  let parsed: URL
  try {
    parsed = new URL(candidate)
  } catch {
    throw new Error(`Invalid sandbox skill URL: ${candidate}`)
  }
  const loopback = parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost' || parsed.hostname === '[::1]'
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && loopback)) {
    throw new Error(`Sandbox skill URL must use https: ${candidate}`)
  }
  return parsed.toString()
}

export function readSandboxSyncStamp(runtimeRoot: string): SandboxSyncStamp | null {
  try {
    const raw = JSON.parse(readFileSync(join(runtimeRoot, SANDBOX_SYNC_STAMP_FILE), 'utf8')) as Partial<SandboxSyncStamp>
    if (
      raw.version !== 1
      || typeof raw.url !== 'string'
      || typeof raw.checkedAt !== 'number'
      || !Number.isFinite(raw.checkedAt)
      || typeof raw.adapterHash !== 'string'
    ) {
      return null
    }
    return {
      version: 1,
      url: raw.url,
      checkedAt: raw.checkedAt,
      adapterHash: raw.adapterHash,
      ...(typeof raw.remoteHash === 'string' ? { remoteHash: raw.remoteHash } : {}),
      ...(typeof raw.etag === 'string' && raw.etag ? { etag: raw.etag } : {}),
    }
  } catch {
    return null
  }
}

async function writeAtomic(target: string, content: string): Promise<void> {
  await mkdir(dirname(target), { recursive: true })
  const temp = `${target}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`
  await writeFile(temp, content, { flush: true })
  await rename(temp, target)
}

/**
 * Extract the live Bendbox reference sections from `box.evot.ai/skill.md`.
 * Drops standalone YAML frontmatter, standalone CLI install intro paragraphs,
 * and `## Authentication` (which does not apply inside `evot tool bendbox`).
 */
export function extractBendboxReference(remoteMarkdown: string): string {
  const normalized = remoteMarkdown.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n')
  const match = normalized.match(/^---\n([\s\S]*?)\n---\n([\s\S]*)$/)
  if (!match || !/^name:\s*\S+/m.test(match[1]!)) {
    throw new Error('Remote sandbox skill is missing valid YAML frontmatter')
  }
  let body = match[2]!.trim()
  const firstHeading = body.search(/^## /m)
  if (firstHeading > 0) body = body.slice(firstHeading)
  // Authentication is handled transparently by `evot tool bendbox`; omitting
  // standalone login/API-key instructions avoids contradicting host rules.
  body = body.replace(/^## Authentication\b[\s\S]*?(?=^## |$(?!\n))/m, '').trim()
  if (!body) throw new Error('Remote sandbox skill body is empty')
  return body
}

/**
 * Merge the thin evot-owned host adapter with the live Bendbox skill body so
 * `evot` never has to hardcode or re-release Bendbox capability docs.
 */
export function composeSandboxSkill(adapterMarkdown: string, remoteMarkdown: string, sourceLabel: string): string {
  const reference = extractBendboxReference(remoteMarkdown)
  return `${adapterMarkdown.replace(/\r\n/g, '\n').trimEnd()}\n\n---\n\n<!-- Synced from ${sourceLabel} -->\n\n${reference}\n`
}

/**
 * Keep `~/.evotai/runtime-skills/sandbox/SKILL.md` synced with `https://box.evot.ai/skill.md`
 * using ETag / If-None-Match conditional requests, with an offline fallback to
 * the locally installed `bendbox` package's bundled `SKILL.md`.
 */
export async function syncSandboxSkill(options: SandboxSyncOptions = {}): Promise<SandboxSyncOutcome> {
  const builtinRoot = options.builtinRoot ?? builtinSkillsRoot()
  const runtimeRoot = options.runtimeRoot ?? runtimeSkillsRoot()
  const intervalMs = options.intervalMs ?? SANDBOX_SYNC_INTERVAL_MS
  const force = options.force ?? false
  const now = options.now ?? Date.now
  const fetchImpl = options.fetchImpl ?? fetch

  const adapterPath = join(builtinRoot, 'sandbox', 'SKILL.md')
  if (!existsSync(adapterPath)) return { kind: 'skipped', reason: 'missing builtin adapter' }
  const adapter = readFileSync(adapterPath, 'utf8')
  const adapterHash = sha256(adapter)

  const targetPath = join(runtimeRoot, 'sandbox', 'SKILL.md')
  const targetExists = existsSync(targetPath)
  const stamp = readSandboxSyncStamp(runtimeRoot)
  const url = resolveSandboxSkillUrl(options)
  const ts = now()

  if (
    !force
    && targetExists
    && stamp
    && stamp.url === url
    && stamp.adapterHash === adapterHash
    && ts - stamp.checkedAt < intervalMs
    && ts >= stamp.checkedAt
  ) {
    return { kind: 'fresh' }
  }

  const headers: Record<string, string> = {
    Accept: 'text/markdown, text/plain;q=0.9, */*;q=0.1',
  }
  if (!force && targetExists && stamp && stamp.url === url && stamp.adapterHash === adapterHash && stamp.etag) {
    headers['If-None-Match'] = stamp.etag
  }

  try {
    const res = await fetchImpl(url, { headers, signal: AbortSignal.timeout(15_000) })
    if (res.status === 304 && targetExists && stamp) {
      const etag = res.headers.get('etag') || stamp.etag
      await writeAtomic(
        join(runtimeRoot, SANDBOX_SYNC_STAMP_FILE),
        `${JSON.stringify({ ...stamp, checkedAt: ts, ...(etag ? { etag } : {}) }, null, 2)}\n`,
      )
      return { kind: 'current', ...(etag ? { etag } : {}) }
    }
    if (!res.ok) throw new Error(`HTTP ${res.status} fetching ${url}`)

    const remoteText = await res.text()
    if (Buffer.byteLength(remoteText, 'utf8') > MAX_REMOTE_SKILL_BYTES) {
      throw new Error(`Remote sandbox skill exceeds ${MAX_REMOTE_SKILL_BYTES} bytes`)
    }
    const merged = composeSandboxSkill(adapter, remoteText, url)
    const remoteHash = sha256(remoteText)
    const etag = res.headers.get('etag') || undefined
    const previous = targetExists ? readFileSync(targetPath, 'utf8') : null
    const changed = previous !== merged
    if (changed) await writeAtomic(targetPath, merged)

    const nextStamp: SandboxSyncStamp = {
      version: 1,
      url,
      checkedAt: ts,
      adapterHash,
      remoteHash,
      ...(etag ? { etag } : {}),
    }
    await writeAtomic(join(runtimeRoot, SANDBOX_SYNC_STAMP_FILE), `${JSON.stringify(nextStamp, null, 2)}\n`)
    return changed
      ? { kind: 'synced', source: 'remote', ...(etag ? { etag } : {}) }
      : { kind: 'current', ...(etag ? { etag } : {}) }
  } catch (error) {
    if (!targetExists) {
      const localSkill = readInstalledToolSkill('bendbox', options.toolsRoot)
      if (localSkill) {
        const merged = composeSandboxSkill(adapter, localSkill, 'local bendbox package')
        await writeAtomic(targetPath, merged)
        return { kind: 'synced', source: 'local-tool' }
      }
    }
    throw error
  }
}

/**
 * Refresh live companion skills (sandbox) and installed `@latest` first-party
 * CLIs (`bendbox`) independently so one transient failure never blocks the other.
 */
export async function maintainSandboxCompanion(
  options: CompanionMaintenanceOptions = {},
): Promise<CompanionMaintenanceResult> {
  const [skillResult, toolsResult] = await Promise.allSettled([
    syncSandboxSkill(options),
    refreshFloatingTools({
      root: options.toolsRoot,
      intervalMs: options.intervalMs,
      now: options.now,
      fetchImpl: options.fetchImpl,
      force: options.force,
      registryUrl: options.registryUrl,
    }),
  ])

  const errors: string[] = []
  const skill = skillResult.status === 'fulfilled' ? skillResult.value : (errors.push(`sandbox skill: ${skillResult.reason instanceof Error ? skillResult.reason.message : String(skillResult.reason)}`), null)
  const tools = toolsResult.status === 'fulfilled' ? toolsResult.value : (errors.push(`managed tools: ${toolsResult.reason instanceof Error ? toolsResult.reason.message : String(toolsResult.reason)}`), null)
  return { skill, tools, errors }
}

let companionInFlight: Promise<CompanionMaintenanceResult> | null = null

export function startCompanionMaintenance(
  options: CompanionMaintenanceOptions = {},
): Promise<CompanionMaintenanceResult> {
  if (options.force) return maintainSandboxCompanion(options)
  if (!companionInFlight) {
    companionInFlight = maintainSandboxCompanion(options).finally(() => {
      companionInFlight = null
    })
  }
  return companionInFlight
}
