import { randomUUID } from 'node:crypto'
import {
  closeSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { connect } from 'node:net'
import { join } from 'node:path'
import { tryGatewayLease } from './lease.js'

/** Which window should host Console and Remote for one profile.
 * `previous` is the last owner that finished starting; a failed or dead
 * target falls back to it. `reserved` holds the slot for a restarting owner. */
export interface Ballot { epoch: number; target: string | null; previous: string | null; reserved: number; port: number; error: string | null }

export const HOST_BALLOT_SCHEMA = 1
const EMPTY: Ballot = { epoch: 0, target: null, previous: null, reserved: 0, port: 0, error: null }
const BALLOT_FILE = /^ballot-(\d{1,15})\.json$/
const KEEP_BALLOTS = 4
const MAX_ATTEMPTS = 32
const ELECTION_LOCK_STALE_MS = 10_000
const ELECTION_LOCK_MAX_WAIT_MS = 5_000
const SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4))

function sleepSync(ms: number) {
  Atomics.wait(SLEEP_BUFFER, 0, 0, ms)
}

function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/**
 * Serialize ballot writers with a short-lived exclusive lock directory so
 * `pruneBallots` can never delete a sequence number while a concurrent writer
 * is still publishing it (preventing hard-link CAS ABA). Readers remain
 * completely lock-free, and the directory is never a regular file.
 */
function withElectionLock<T>(dir: string, fn: () => T): T {
  const lockDir = join(dir, '.election.lock')
  const pidPath = join(lockDir, 'pid')
  const deadline = Date.now() + ELECTION_LOCK_MAX_WAIT_MS
  for (;;) {
    try {
      mkdirSync(lockDir, { mode: 0o700 })
      try { writeFileSync(pidPath, `${process.pid}\n`, { mode: 0o600 }) } catch {}
      break
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
      try {
        const stat = lstatSync(lockDir)
        let stale = Date.now() - stat.mtimeMs > ELECTION_LOCK_STALE_MS
        if (!stale) {
          try {
            const ownerPid = Number(readFileSync(pidPath, 'utf8').trim())
            if (Number.isInteger(ownerPid) && ownerPid > 0 && !pidAlive(ownerPid)) stale = true
          } catch { /* pid file may still be being written */ }
        }
        if (stale) {
          rmSync(lockDir, { recursive: true, force: true })
          continue
        }
      } catch { /* released concurrently; retry immediately */ }
      if (Date.now() >= deadline) throw Error('Host election is busy. Retry.')
      sleepSync(2)
    }
  }
  try {
    return fn()
  } finally {
    rmSync(lockDir, { recursive: true, force: true })
  }
}

/**
 * Per-profile coordination built from two plain filesystem primitives.
 *
 * The ballot lives under the profile home (`<home>/remote/<scope>/host/`), never
 * in /tmp: macOS `tmp_cleaner` deletes regular files there once they have gone
 * untouched for three days. Every change publishes a complete, immutable
 * `ballot-<n>.json` with an exclusive hard link, so exactly one writer moves the
 * state from n to n+1, a crash never exposes a partial file, and there is no
 * lock to go stale.
 *
 * The physical lease is a listening Unix socket in the private socket directory.
 * The kernel releases it when the process dies, a dead socket is reaped by a
 * connect probe, and the cleaner only removes regular files and empty
 * directories, never sockets.
 */
export class HostElection {
  private readonly leasePath: string
  private unlock: (() => void) | null = null
  constructor(private readonly stateDir: string, private readonly socketDir: string, scope: string, readonly id: string, private readonly port = 0) {
    if (!/^[a-f0-9]{24}$/.test(scope)) throw Error('Invalid host scope.')
    privateDirectory(stateDir)
    this.leasePath = join(socketDir, `host-${scope}.lock`)
  }
  ballot(): Ballot { return this.current().ballot }
  request(explicit: boolean): Ballot {
    return this.update(b => {
      if (explicit && b.target && b.port !== this.port) throw Error('Host uses different Console port settings.')
      if (!explicit && b.target) return null
      return { ...b, epoch: b.epoch + 1, target: this.id, port: this.port, error: null }
    })
  }
  async acquire(): Promise<boolean> {
    if (this.unlock) return true
    mkdirSync(this.socketDir, { recursive: true, mode: 0o700 })
    this.unlock = await tryGatewayLease(this.leasePath)
    return this.unlock !== null
  }
  release() {
    this.unlock?.()
    this.unlock = null
  }
  ready(epoch: number): boolean {
    let committed = false
    this.update(b => {
      committed = b.epoch === epoch && b.target === this.id
      if (!committed || (b.previous === b.target && b.reserved === 0)) return null
      return { ...b, epoch: b.epoch + 1, previous: b.target, reserved: 0 }
    })
    return committed
  }
  /** A failed/dead target restores the last *committed* owner, never another speculative starter. */
  reject(seen: Ballot, error: string | null = null): boolean {
    let rejected = false
    this.update(b => {
      rejected = seen.target !== null && b.epoch === seen.epoch && b.target === seen.target
      return rejected ? withoutTarget(b, error) : null
    })
    return rejected
  }
  /** Bump the fence before closing the terminal socket: a peer may already be probing it. */
  reserve(now: number) {
    this.update(b => b.previous !== this.id ? null
      : { ...b, epoch: b.epoch + (b.target === b.previous ? 1 : 0), reserved: now + 30_000 })
  }
  leave() {
    this.update(b => {
      let next = b
      if (next.previous === this.id) next = { ...next, previous: null, reserved: 0 }
      if (next.target === this.id) next = withoutTarget(next, null)
      return next === b ? null : next
    })
  }
  close() { this.release() }

  private current(): { seq: number; ballot: Ballot } {
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      const seq = latestBallot(readdirSync(this.stateDir))
      if (seq === 0) return { seq, ballot: { ...EMPTY } }
      try { return { seq, ballot: readBallot(join(this.stateDir, ballotName(seq))) } }
      catch (err) { if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err } // pruned meanwhile
    }
    throw Error('Host election state keeps changing. Retry.')
  }
  /** Compare-and-publish: `change` returns null to leave the ballot as it is. */
  private update(change: (b: Ballot) => Ballot | null): Ballot {
    return withElectionLock(this.stateDir, () => {
      for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
        const { seq, ballot } = this.current()
        const next = change({ ...ballot })
        if (!next) return ballot
        if (publishBallot(this.stateDir, seq + 1, next)) {
          pruneBallots(this.stateDir, seq + 1)
          return next
        }
      }
      throw Error('Host election is busy. Retry.')
    })
  }
}

function withoutTarget(b: Ballot, error: string | null): Ballot {
  const restored = b.previous === b.target ? null : b.previous
  return { ...b, epoch: b.epoch + 1, target: restored, previous: restored,
    reserved: b.previous === b.target ? 0 : b.reserved, error }
}

const ballotName = (seq: number) => `ballot-${seq}.json`
function latestBallot(names: string[]) {
  let latest = 0
  for (const name of names) {
    const seq = Number(BALLOT_FILE.exec(name)?.[1] ?? 0)
    if (seq > latest) latest = seq
  }
  return latest
}

function privateDirectory(dir: string) {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const stat = lstatSync(dir)
  if (!stat.isDirectory() || stat.uid !== process.getuid?.() || stat.mode & 0o077)
    throw Error('Unsafe host election directory permissions.')
}

const windowId = (v: unknown) => v === null || (typeof v === 'string' && v.length > 0 && v.length <= 64)
const count = (v: unknown) => Number.isSafeInteger(v) && (v as number) >= 0

/** Strict reader for one published ballot. Unknown future versions are refused, not guessed. */
export function readBallot(path: string): Ballot {
  const stat = lstatSync(path)
  if (!stat.isFile() || stat.uid !== process.getuid?.() || stat.mode & 0o077 || stat.size > 4096)
    throw Error('Unsafe host election state.')
  const doc = JSON.parse(readFileSync(path, 'utf8'))
  if (doc?.schema_version !== HOST_BALLOT_SCHEMA)
    throw Error(`Unsupported host election state version ${String(doc?.schema_version)}.`)
  const { epoch, target, previous, reserved, port, error } = doc
  if (!count(epoch) || !windowId(target) || !windowId(previous) || !count(reserved) || !count(port)
    || !(error === null || (typeof error === 'string' && error.length <= 512)))
    throw Error('Invalid host election state.')
  return { epoch, target, previous, reserved, port, error }
}

/** Write the whole ballot to a same-directory temporary file, sync it, then
 * claim the next sequence number with an exclusive link. Loses on EEXIST. */
function publishBallot(dir: string, seq: number, ballot: Ballot): boolean {
  const tmp = join(dir, `.ballot-${seq}.${randomUUID()}.tmp`)
  const fd = openSync(tmp, 'wx', 0o600)
  try {
    try {
      writeFileSync(fd, JSON.stringify({ schema_version: HOST_BALLOT_SCHEMA, ...ballot }) + '\n')
      fsyncSync(fd)
    } finally { closeSync(fd) }
    try { linkSync(tmp, join(dir, ballotName(seq))) }
    catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EEXIST') return false
      throw err
    }
    const parent = openSync(dir, 'r')
    try { fsyncSync(parent) } finally { closeSync(parent) }
    return true
  } finally { rmSync(tmp, { force: true }) }
}

/** Best effort: readers only ever open the newest ballot, and retry if it vanishes. */
function pruneBallots(dir: string, latest: number) {
  try {
    const now = Date.now()
    for (const name of readdirSync(dir)) {
      const seq = Number(BALLOT_FILE.exec(name)?.[1] ?? 0)
      if (seq > 0 && seq <= latest - KEEP_BALLOTS) rmSync(join(dir, name), { force: true })
      else if (name.startsWith('.ballot-') && name.endsWith('.tmp') && now - lstatSync(join(dir, name)).mtimeMs > 60_000)
        rmSync(join(dir, name), { force: true }) // left by a writer that crashed before linking
    }
  } catch { /* a concurrent prune or a crashed writer; the next update tries again */ }
}

/** A timeout or an unresponsive event loop is not evidence of death. */
export function windowGone(dir: string, id: string) {
  if (!/^[a-f0-9-]{36}$/.test(id)) throw Error('Invalid host window.')
  return new Promise<boolean>(resolve => {
    const socket = connect(join(dir,id + '.sock'))
    const finish = (gone: boolean) => { socket.destroy(); resolve(gone) }
    socket.once('connect', () => finish(false)).once('error', e => finish(['ENOENT','ECONNREFUSED'].includes((e as NodeJS.ErrnoException).code ?? '')))
      .setTimeout(500, () => finish(false))
  })
}
