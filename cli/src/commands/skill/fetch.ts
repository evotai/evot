import { join } from 'path'
import { tmpdir } from 'os'
import { mkdtemp, rm } from 'fs/promises'

import type { Source } from './source.js'

export interface Checkout {
  dir: string
  commit: string
}

export type ProgressFn = (msg: string, level: 'info' | 'warn' | 'error') => void
export type FetchFn = (source: Source, progress?: ProgressFn) => Promise<Checkout>
/** The commit a ref currently points at, without downloading anything. */
export type HeadFn = (source: Source) => Promise<string>

async function run(command: string[], action: string): Promise<string> {
  const proc = Bun.spawn(command, { stdout: 'pipe', stderr: 'pipe' })
  const [exitCode, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ])
  if (exitCode !== 0) {
    const detail = stderr.trim()
    throw new Error(`${action} failed${detail ? `: ${detail}` : ''}`)
  }
  return stdout
}

async function githubToken(): Promise<string> {
  try {
    const proc = Bun.spawn(['gh', 'auth', 'token'], { stdout: 'pipe', stderr: 'ignore' })
    const [exitCode, stdout] = await Promise.all([proc.exited, new Response(proc.stdout).text()])
    return exitCode === 0 ? stdout.trim() : ''
  } catch {
    return ''
  }
}

export function commitFromRoot(listing: string): string {
  const first = listing.split('\n').find((line) => line.trim())?.trim() ?? ''
  const root = first.split('/')[0] ?? ''
  const commit = root.split('-').pop() ?? ''
  return /^[0-9a-f]{7,40}$/.test(commit) ? commit : 'unknown'
}

async function githubResponse(source: Source, kind: 'commits' | 'tarball', accept: string): Promise<Response> {
  if (!/^[\w.-]+\/[\w.-]+$/.test(source.repo) || source.repo.split('/').some(s => s === '.' || s === '..') || !source.ref || source.ref.split('/').some(s => s === '.' || s === '..')) throw Error('Invalid GitHub source')
  const token = await githubToken()
  const url = `https://api.github.com/repos/${source.repo}/${kind}/${encodeURIComponent(source.ref)}`
  let response = await fetch(url, { headers: { Accept: accept, ...(token ? { Authorization: `Bearer ${token}` } : {}) }, redirect: 'manual', signal: AbortSignal.timeout(60_000) })
  if (response.status >= 300 && response.status < 400) {
    const location = response.headers.get('location')
    await response.body?.cancel()
    const next = location && new URL(location, url)
    if (!next || next.origin !== 'https://codeload.github.com' || next.username || next.password) throw Error('Unexpected GitHub redirect')
    response = await fetch(next, { redirect: 'error', signal: AbortSignal.timeout(60_000) })
  }
  if (!response.ok) throw Error(`GitHub ${kind}: HTTP ${response.status}`)
  return response
}

/** One small request: the sha `ref` resolves to right now. A periodic check
 *  compares it with what is installed and downloads the tarball only when
 *  they differ, so staying current costs a few hundred bytes, not the repo. */
export async function fetchHeadCommit(source: Source): Promise<string> {
  const sha = await (await githubResponse(source, 'commits', 'application/vnd.github.sha')).text()
  const trimmed = sha.trim()
  if (!/^[0-9a-f]{7,40}$/.test(trimmed)) throw new Error('resolve repo head failed: unexpected response')
  return trimmed
}

export async function fetchRepo(source: Source, progress?: ProgressFn): Promise<Checkout> {
  const dir = await mkdtemp(join(tmpdir(), 'evot-skill-'))
  try {
    const tarball = join(dir, 'repo.tar.gz')
    progress?.(`downloading ${source.repo}@${source.ref}...`, 'info')
    await Bun.write(tarball, await githubResponse(source, 'tarball', 'application/vnd.github+json'))

    progress?.('extracting archive...', 'info')
    const listing = await run(['tar', 'tzf', tarball], 'read tarball')
    await run(['tar', 'xzf', tarball, '--strip-components=1', '-C', dir], 'extract tarball')

    return { dir, commit: commitFromRoot(listing) }
  } catch (error) {
    await rm(dir, { recursive: true, force: true })
    throw error
  }
}

export async function discardCheckout(checkout: Checkout): Promise<void> {
  await rm(checkout.dir, { recursive: true, force: true })
}
