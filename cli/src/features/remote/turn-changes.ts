import { execFile } from 'node:child_process'
import { copyFile, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { treeReview, type WorktreeReview } from './worktree-review.js'
import { randomBytes } from 'node:crypto'

const exec = promisify(execFile)
const BASE = ['--no-pager', '--no-optional-locks', '--literal-pathspecs', '-c', 'core.fsmonitor=false']

function git(cwd: string, args: string[], env?: NodeJS.ProcessEnv, maxBuffer = 1024 * 1024) {
  return exec('git', [...BASE, ...args], { cwd, env, timeout: 10_000, maxBuffer, encoding: 'utf8' }).then(r => r.stdout)
}

/**
 * Record the whole working tree (tracked and untracked, minus ignored files) as
 * a Git tree object, without touching the user's index, refs or history: `git
 * add` runs against a copy of the index, so unchanged files reuse its stat cache
 * instead of being hashed again. The tree is unreferenced, so `git gc` reclaims
 * it once it expires. Outside a Git work tree there is no snapshot.
 */
export async function snapshotTree(cwd: string): Promise<{ root: string; tree: string } | null> {
  let root: string
  try { root = (await git(cwd, ['rev-parse', '--show-toplevel'])).trim() } catch { return null }
  if (!root) return null
  const index = resolve(root, (await git(root, ['rev-parse', '--git-path', 'index'])).trim())
  const dir = await mkdtemp(join(tmpdir(), 'evot-turn-'))
  try {
    const temp = join(dir, 'index')
    await copyFile(index, temp).catch(() => {}) // an unborn repository has no index yet
    const env = { ...process.env, GIT_INDEX_FILE: temp }
    await git(root, ['add', '--all', '--ignore-errors', '--', '.'], env).catch(() => {})
    return { root, tree: (await git(root, ['write-tree'], env)).trim() }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

export interface TurnFileStat { name: string; added: number; deleted: number; binary?: true }
/** What a phone shows under a run's footer. `list` is bounded; the counts are not. */
export interface TurnChangeSummary { id: string; files: number; added: number; deleted: number; list: TurnFileStat[] }
export const TURN_LIST_LIMIT = 50
/** IDs this module issues: a per-process prefix and a counter. */
export const TURN_ID = /^[a-z0-9]{1,8}-[0-9]{1,9}$/

/** Parse `git diff --numstat -z`; a rename is `a\td\t` followed by its two paths. */
export function parseNumstat(out: string): TurnFileStat[] {
  const parts = out.split('\0'), files: TurnFileStat[] = []
  for (let i = 0; i < parts.length; i++) {
    const match = /^(-|\d+)\t(-|\d+)\t(.*)$/s.exec(parts[i]!)
    if (!match) continue
    let name = match[3]!
    if (!name) { name = `${parts[i + 1]} → ${parts[i + 2]}`; i += 2 }
    const binary = match[1] === '-'
    files.push({ name, added: binary ? 0 : Number(match[1]), deleted: binary ? 0 : Number(match[2]), ...(binary ? { binary: true as const } : {}) })
  }
  return files
}

export async function treeStats(root: string, from: string, to: string): Promise<TurnFileStat[]> {
  const out = await git(root, ['diff', '--numstat', '-z', '--no-ext-diff', '--no-textconv', '--ignore-submodules', '--find-renames', from, to])
  return parseNumstat(out).sort((a, b) => a.name.localeCompare(b.name))
}

type Snapshot = (cwd: string) => Promise<{ root: string; tree: string } | null>
type Stats = (root: string, from: string, to: string) => Promise<TurnFileStat[]>

/**
 * Per-run changes for one window. A run's start is captured before the agent
 * gets its prompt and its end after the run settles; snapshots are serialized,
 * so a new run's start cannot interleave with the previous run's end. Runs
 * whose start could not be captured in time get no card rather than a wrong one.
 */
export class TurnChanges {
  private queue: Promise<unknown> = Promise.resolve()
  private current: { from: Promise<{ root: string; tree: string } | null> } | null = null
  private turns = new Map<string, { root: string; from: string; to: string; label: string }>()
  private next = 0
  private readonly prefix = randomBytes(3).toString('hex')

  constructor(private readonly snapshot: Snapshot = snapshotTree, private readonly stats: Stats = treeStats,
    private readonly startTimeoutMs = 3000) {}

  private serial<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task, task)
    this.queue = run.catch(() => {})
    return run
  }

  /** Resolves once the start is recorded, or after the timeout (that run then gets no card). */
  async begin(cwd: string): Promise<void> {
    let late = false
    const from = this.serial(() => this.snapshot(cwd)).catch(() => null).then(s => late ? null : s)
    const turn = { from }
    this.current = turn
    let timer: ReturnType<typeof setTimeout> | undefined
    await Promise.race([from, new Promise<void>(r => { timer = setTimeout(() => { late = true; r() }, this.startTimeoutMs) })])
    clearTimeout(timer)
  }

  /** Snapshot the end of the current run and report its changes, if any. */
  finish(cwd: string, label: string, attach: ((summary: TurnChangeSummary) => void) | null): Promise<void> {
    const turn = this.current
    this.current = null
    if (!turn || !attach) return Promise.resolve()
    // Queue the end now, ahead of any next run's start, even before this start settles.
    const ending = this.serial(() => this.snapshot(cwd)).catch(() => null)
    return (async () => {
      const [start, end] = await Promise.all([turn.from, ending])
      if (!start) return
      if (!end || end.root !== start.root || end.tree === start.tree) return
      const files = await this.stats(start.root, start.tree, end.tree).catch(() => null)
      if (!files?.length) return
      const id = `${this.prefix}-${++this.next}`
      this.turns.set(id, { root: start.root, from: start.tree, to: end.tree, label })
      if (this.turns.size > 64) this.turns.delete(this.turns.keys().next().value!)
      attach({
        id, files: files.length,
        added: files.reduce((n, f) => n + f.added, 0), deleted: files.reduce((n, f) => n + f.deleted, 0),
        list: files.slice(0, TURN_LIST_LIMIT),
      })
    })().catch(() => {})
  }

  has(id: string): boolean { return this.turns.has(id) }

  review(id: string): Promise<WorktreeReview> | null {
    const turn = this.turns.get(id)
    return turn ? treeReview(turn.root, turn.from, turn.to, turn.label) : null
  }
}
