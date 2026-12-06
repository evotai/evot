import { lstatSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type RequestListener } from 'node:http'
import { join } from 'node:path'
import { gatewaySocket, privateSocketDirectory, reapDeadSocket } from './socket-directory.js'

const REAP_GATE_STALE_MS = 5_000
const REAP_GATE_WAIT_MS = 15
const REAP_GATE_MAX_WAIT_ATTEMPTS = 40

function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM'
  }
}

function tryAcquireReapGate(gateDir: string): boolean {
  try {
    mkdirSync(gateDir, { mode: 0o700 })
    try { writeFileSync(join(gateDir, 'pid'), `${process.pid}\n`, { mode: 0o600 }) } catch {}
    return true
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
  }
  // Reclaim only if the gate holder is definitely dead or timed out.
  try {
    const stat = lstatSync(gateDir)
    let dead = Date.now() - stat.mtimeMs > REAP_GATE_STALE_MS
    if (!dead) {
      try {
        const ownerPid = Number(readFileSync(join(gateDir, 'pid'), 'utf8').trim())
        if (Number.isInteger(ownerPid) && ownerPid > 0 && !pidAlive(ownerPid)) dead = true
      } catch { /* pid file may still be being written; rely on mtime */ }
    }
    if (dead) {
      rmSync(gateDir, { recursive: true, force: true })
      mkdirSync(gateDir, { mode: 0o700 })
      try { writeFileSync(join(gateDir, 'pid'), `${process.pid}\n`, { mode: 0o600 }) } catch {}
      return true
    }
  } catch { /* another contender won the reclaim */ }
  return false
}

export function leasePath(home: string, scope: string) {
  return gatewaySocket(privateSocketDirectory(home), scope)
}

/** The kernel owns exclusion even while the gateway is still starting. The
 * listener is private to this uid; never mount it on the public ingress. */
export async function tryGatewayLease(path: string, handle?: RequestListener) {
  let closed = false
  const server = createServer((req, res) => {
    res.setHeader('Connection', 'close')
    if (closed || !handle) { res.writeHead(503).end(); return }
    handle(req, res)
  })
  const bind = () => new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(path, () => { server.off('error', reject); resolve() })
  })
  const gateDir = `${path}.reap`
  for (let attempt = 0; attempt < 2; attempt++) {
    try { await bind(); return () => { closed = true; server.close() } } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw e
      if (attempt > 0) return null
    }
    // Serialize dead-socket reaping and the subsequent bind so two contenders
    // can never both unlink-then-bind across an async boundary (split-brain).
    let acquired = false
    for (let wait = 0; wait < REAP_GATE_MAX_WAIT_ATTEMPTS; wait++) {
      if (tryAcquireReapGate(gateDir)) { acquired = true; break }
      await new Promise((r) => setTimeout(r, REAP_GATE_WAIT_MS))
    }
    if (!acquired) return null
    try {
      // Retry bind once inside the gate in case the previous holder just died cleanly.
      try { await bind(); return () => { closed = true; server.close() } } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw e
      }
      if (!(await reapDeadSocket(path))) return null
      try { await bind(); return () => { closed = true; server.close() } } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'EADDRINUSE') return null
        throw e
      }
    } finally {
      rmSync(gateDir, { recursive: true, force: true })
    }
  }
  return null
}
