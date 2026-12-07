import { createHash } from 'crypto'
import { existsSync } from 'fs'
import { mkdir, rename, rm, writeFile } from 'fs/promises'
import { join } from 'path'

import { BOX } from '../../features/sandbox/client.js'
import { readSourceRecord } from './install.js'
import { skillsRoot } from './paths.js'
import type { UnitResult } from './render.js'
import { isValidSkillName } from './scan.js'
import { SOURCE_FILE, type SourceRecord } from './source.js'

export interface RemoteSkillDef {
  name: string
  url: string
}

export type RemoteFetchFn = (url: string, etag?: string) => Promise<RemoteSkillResponse>

export type RemoteSkillResponse =
  | { status: 304 }
  | { status: 200; body: string; etag?: string }

export const REMOTE_REF = 'url'

export function remoteSkills(env: NodeJS.ProcessEnv = process.env): RemoteSkillDef[] {
  const sandboxUrl = env.EVOT_SANDBOX_SKILL_URL?.trim() || `${BOX}/skill.md`
  return [{ name: 'sandbox', url: sandboxUrl }]
}

export function isRemoteRecord(record: SourceRecord | null): boolean {
  return record?.ref === REMOTE_REF
}

function hostLabel(url: string): string {
  try {
    return new URL(url).host || url
  } catch {
    return url
  }
}

function normalizeEtag(etag?: string | null): string {
  if (!etag) return ''
  return etag.trim().replace(/^W\//, '').replace(/^"+|"+$/g, '')
}

function contentVersion(body: string, etag?: string): string {
  const tag = normalizeEtag(etag)
  if (tag && /^[A-Za-z0-9._-]{4,64}$/.test(tag)) return tag
  return createHash('sha256').update(body).digest('hex').slice(0, 12)
}

function hasValidSkillFrontmatter(body: string): boolean {
  const trimmed = body.trimStart()
  if (!trimmed.startsWith('---\n') && !trimmed.startsWith('---\r\n')) return false
  const end = trimmed.indexOf('\n---', 3)
  if (end < 0) return false
  const fm = trimmed.slice(3, end)
  return /^\s*description\s*:\s*\S+/m.test(fm)
}

export async function defaultRemoteFetch(url: string, etag?: string): Promise<RemoteSkillResponse> {
  const headers: Record<string, string> = { Accept: 'text/markdown, text/plain;q=0.9' }
  if (etag) headers['If-None-Match'] = `"${normalizeEtag(etag)}"`
  const res = await fetch(url, {
    headers,
    // Use 'manual' instead of 'error': Bun treats HTTP 304 as a redirect under 'error'.
    redirect: 'manual',
    signal: AbortSignal.timeout(15_000),
  })
  if (res.status === 304) {
    await res.body?.cancel()
    return { status: 304 }
  }
  if (!res.ok) {
    await res.body?.cancel()
    throw new Error(`HTTP ${res.status}`)
  }
  const body = await res.text()
  return { status: 200, body, etag: res.headers.get('etag') ?? undefined }
}

async function installMarkdownSkill(root: string, name: string, body: string, record: SourceRecord): Promise<void> {
  if (!isValidSkillName(name)) throw new Error(`Invalid skill name: ${name}`)
  const suffix = `${process.pid}-${Date.now()}`
  const stageDir = join(root, `.${name}.install-${suffix}`)
  const backupDir = join(root, `.${name}.backup-${suffix}`)
  const destDir = join(root, name)

  await mkdir(root, { recursive: true })
  await rm(stageDir, { recursive: true, force: true })
  await mkdir(stageDir, { recursive: true })

  let backedUp = false
  try {
    await writeFile(join(stageDir, 'SKILL.md'), body)
    await writeFile(join(stageDir, SOURCE_FILE), `${JSON.stringify(record, null, 2)}\n`)
    if (existsSync(destDir)) {
      await rename(destDir, backupDir)
      backedUp = true
    }
    try {
      await rename(stageDir, destDir)
    } catch (error) {
      if (backedUp) await rename(backupDir, destDir)
      throw error
    }
    if (backedUp) await rm(backupDir, { recursive: true, force: true })
  } finally {
    await rm(stageDir, { recursive: true, force: true })
  }
}

export interface RemoteSyncOptions {
  root?: string
  env?: NodeJS.ProcessEnv
  remoteFetch?: RemoteFetchFn
  filterName?: string
}

export async function syncRemoteSkills(options: RemoteSyncOptions = {}): Promise<UnitResult[]> {
  const root = options.root ?? skillsRoot()
  const fetchFn = options.remoteFetch ?? defaultRemoteFetch
  const defs = remoteSkills(options.env).filter((d) => !options.filterName || d.name === options.filterName)
  const results: UnitResult[] = []

  for (const def of defs) {
    const dest = join(root, def.name)
    const installed = existsSync(dest)
    const previous = installed ? readSourceRecord(dest) : null
    if (installed && (!previous || !isRemoteRecord(previous))) {
      results.push({ name: def.name, skills: 1, outcome: 'skipped', detail: 'local', notes: [] })
      continue
    }
    try {
      const resp = await fetchFn(def.url, previous?.commit)
      if (resp.status === 304) {
        results.push({ name: def.name, skills: 1, outcome: 'unchanged', detail: previous?.commit ?? '', notes: [] })
        continue
      }
      if (!hasValidSkillFrontmatter(resp.body)) {
        throw new Error('invalid SKILL.md frontmatter')
      }
      const version = contentVersion(resp.body, resp.etag)
      if (previous?.commit === version) {
        results.push({ name: def.name, skills: 1, outcome: 'unchanged', detail: version, notes: [] })
        continue
      }
      const rec: SourceRecord = {
        version: 1,
        repo: hostLabel(def.url),
        ref: REMOTE_REF,
        path: def.url,
        commit: version,
        installedAt: new Date().toISOString(),
      }
      await installMarkdownSkill(root, def.name, resp.body, rec)
      results.push({
        name: def.name,
        skills: 1,
        outcome: previous ? 'updated' : 'new',
        detail: version,
        notes: [],
      })
    } catch (error) {
      results.push({
        name: def.name,
        skills: 1,
        outcome: 'failed',
        detail: error instanceof Error ? error.message : String(error),
        notes: [],
      })
    }
  }
  return results
}
