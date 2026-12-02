import { afterEach, expect, test } from 'bun:test'
import { chmodSync, lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { HOST_BALLOT_SCHEMA, HostElection, readBallot } from '../../../src/features/remote/host-election.js'
import fixture from '../../fixtures/contracts/remote-host-ballot-v1.json'

const scope = 'b'.repeat(24)
const roots: string[] = []
afterEach(() => { for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true }) })
function dirs() {
  // Unix socket paths are short (104 bytes on macOS): keep the lease beside a short root.
  const root = mkdtempSync(join('/tmp', 'evot-elect-'))
  roots.push(root)
  return { state: join(root, 'home', 'remote', scope, 'host'), sockets: join(root, 's') }
}
const regularFiles = (dir: string) => readdirSync(dir).filter(name => lstatSync(join(dir, name)).isFile())

test('a historical v1 ballot is readable, and the current writer passes the strict reader', () => {
  const d = dirs(), window = new HostElection(d.state, d.sockets, scope, fixture.target)
  writeFileSync(join(d.state, 'ballot-3.json'), JSON.stringify(fixture), { mode: 0o600 })
  const { schema_version: _, ...fields } = fixture
  expect(window.ballot()).toEqual(fields)

  window.reserve(1_000)
  const [latest] = regularFiles(d.state).filter(name => name !== 'ballot-3.json')
  expect(latest).toBe('ballot-4.json')
  const written = JSON.parse(readFileSync(join(d.state, latest!), 'utf8'))
  expect(written).toEqual({ ...fixture, schema_version: HOST_BALLOT_SCHEMA, epoch: fixture.epoch + 1, reserved: 31_000 })
  expect(readBallot(join(d.state, latest!))).toEqual({ ...fields, epoch: fixture.epoch + 1, reserved: 31_000 })
  expect(lstatSync(join(d.state, latest!)).mode & 0o777).toBe(0o600)
})

test('versionless, future, malformed and exposed ballots are refused instead of guessed', () => {
  const d = dirs(), window = new HostElection(d.state, d.sockets, scope, 'a')
  const path = join(d.state, 'ballot-1.json'), { schema_version: _, ...fields } = fixture
  const write = (doc: unknown, mode = 0o600) => { writeFileSync(path, JSON.stringify(doc), { mode }); chmodSync(path, mode) }
  write(fields)
  expect(() => window.ballot()).toThrow('Unsupported host election state version undefined.')
  write({ ...fixture, schema_version: 2 })
  expect(() => window.ballot()).toThrow('Unsupported host election state version 2.')
  expect(() => window.request(true)).toThrow('Unsupported host election state version 2.')
  write({ ...fixture, epoch: -1 })
  expect(() => window.ballot()).toThrow('Invalid host election state.')
  write(fixture, 0o644)
  expect(() => window.ballot()).toThrow('Unsafe host election state.')
})

test('windows share one ballot through compare-and-publish files and old versions are pruned', () => {
  const d = dirs(), a = new HostElection(d.state, d.sockets, scope, 'a'), b = new HostElection(d.state, d.sockets, scope, 'b')
  expect(a.ballot()).toEqual({ epoch: 0, target: null, previous: null, reserved: 0, port: 0, error: null })
  expect(a.request(false).target).toBe('a')
  expect(b.request(false).target).toBe('a') // a vacancy fill never preempts
  expect(b.ready(b.ballot().epoch)).toBe(false)
  expect(a.ready(a.ballot().epoch)).toBe(true)
  expect(b.ballot()).toMatchObject({ target: 'a', previous: 'a' })
  const claimed = b.request(true)
  expect(claimed).toMatchObject({ target: 'b', previous: 'a' })
  expect(b.reject(claimed, 'gateway failed')).toBe(true)
  expect(a.ballot()).toMatchObject({ target: 'a', previous: 'a', error: 'gateway failed' })
  expect(a.reject(claimed)).toBe(false) // fenced by the epoch it saw
  for (let i = 0; i < 10; i++) a.reserve(i)
  a.leave()
  expect(b.ballot()).toMatchObject({ target: null, previous: null, reserved: 0 })
  expect(regularFiles(d.state).length).toBeLessThanOrEqual(4)
})

test('the physical lease survives a /tmp cleaner sweep of regular files and is exclusive', async () => {
  const d = dirs(), a = new HostElection(d.state, d.sockets, scope, 'a'), b = new HostElection(d.state, d.sockets, scope, 'b')
  expect(await a.acquire()).toBe(true)
  // macOS tmp_cleaner: `find /tmp -type f -atime +3 -mtime +3 -ctime +3 -delete`.
  for (const name of regularFiles(d.sockets)) rmSync(join(d.sockets, name))
  expect(await b.acquire()).toBe(false)
  a.request(false)
  expect(b.ballot().target).toBe('a')
  a.release()
  expect(await b.acquire()).toBe(true)
  b.close()
})

test('concurrent windows in separate processes never lose a ballot update', async () => {
  const d = dirs(), module = join(import.meta.dir, '../../../src/features/remote/host-election.ts')
  const writers = Array.from({ length: 4 }, (_, i) => Bun.spawn([process.execPath, '-e', `
    const { HostElection } = await import(${JSON.stringify(module)})
    const election = new HostElection(${JSON.stringify(d.state)}, ${JSON.stringify(d.sockets)}, ${JSON.stringify(scope)}, 'w${i}')
    for (let n = 0; n < 25; n++) election.request(true)
  `], { stderr: 'pipe' }))
  const codes = await Promise.all(writers.map(w => w.exited))
  expect(codes).toEqual([0, 0, 0, 0])
  expect(new HostElection(d.state, d.sockets, scope, 'reader').ballot().epoch).toBe(100)
  expect(regularFiles(d.state).length).toBeLessThanOrEqual(4)
})

test('the kernel releases the lease when its window dies without cleanup', async () => {
  const d = dirs(), module = join(import.meta.dir, '../../../src/features/remote/host-election.ts')
  const child = Bun.spawn([process.execPath, '-e', `
    const { HostElection } = await import(${JSON.stringify(module)})
    const held = await new HostElection(${JSON.stringify(d.state)}, ${JSON.stringify(d.sockets)}, ${JSON.stringify(scope)}, 'dying').acquire()
    console.log(held ? 'held' : 'refused')
    setInterval(() => {}, 1000)
  `], { stdout: 'pipe' })
  try {
    const reader = child.stdout.getReader()
    expect(new TextDecoder().decode((await reader.read()).value)).toContain('held')
    const survivor = new HostElection(d.state, d.sockets, scope, 'survivor')
    expect(await survivor.acquire()).toBe(false)
    child.kill('SIGKILL'); await child.exited
    expect(await survivor.acquire()).toBe(true)
    survivor.close()
  } finally { child.kill('SIGKILL') }
})
