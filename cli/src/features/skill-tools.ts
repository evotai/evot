import { existsSync, readFileSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

// Only this release-owned catalog can authorize installs. A downloaded SKILL.md
// may declare requires.bins, but cannot select a package or installation command.
// First-party CLIs track `@latest` and refresh in the background; third-party
// packages stay pinned to reviewed versions.
const tools = new Map([
  ['bendbox', 'bendbox@latest'],
  ['opencli', '@jackwener/opencli@2.1.0'],
  ['agent-browser', 'agent-browser@0.45.1'],
])

const CURRENT_STATE_FILE = 'current.json'
const DEFAULT_NPM_REGISTRY = 'https://registry.npmjs.org'
export const DEFAULT_TOOL_REFRESH_INTERVAL_MS = 30 * 60 * 1000

interface ToolSpec {
  pkg: string
  version: string
  floating: boolean
}

export interface FloatingToolState {
  version: string
  checkedAt: number
}

export interface ResolveSkillBinOptions {
  install?: boolean
  root?: string
  now?: () => number
}

export interface RefreshFloatingToolsOptions {
  root?: string
  intervalMs?: number
  now?: () => number
  fetchImpl?: typeof fetch
  force?: boolean
  registryUrl?: string
}

export interface ToolRefreshUpdate {
  name: string
  from: string
  to: string
}

export interface ToolRefreshResult {
  updated: ToolRefreshUpdate[]
  unchanged: string[]
}

export function defaultToolsRoot(): string {
  return join(homedir(), '.evotai', 'tools')
}

function parseToolSpec(spec: string): ToolSpec {
  const at = spec.lastIndexOf('@')
  const pkg = spec.slice(0, at)
  const version = spec.slice(at + 1)
  return { pkg, version, floating: version === 'latest' }
}

function isSafeVersion(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 128
    && value !== '.' && value !== '..' && /^[0-9A-Za-z._+-]+$/.test(value)
}

function binPath(dir: string, name: string): string {
  return join(dir, 'node_modules', '.bin', name)
}

function packageDir(dir: string, pkg: string): string {
  return join(dir, 'node_modules', ...pkg.split('/'))
}

export function readFloatingToolState(parent: string): FloatingToolState | null {
  try {
    const raw = JSON.parse(readFileSync(join(parent, CURRENT_STATE_FILE), 'utf8')) as Partial<FloatingToolState>
    if (!isSafeVersion(raw.version) || typeof raw.checkedAt !== 'number' || !Number.isFinite(raw.checkedAt)) {
      return null
    }
    return { version: raw.version, checkedAt: raw.checkedAt }
  } catch {
    return null
  }
}

async function writeFloatingToolState(parent: string, state: FloatingToolState): Promise<void> {
  await mkdir(parent, { recursive: true, mode: 0o700 })
  const target = join(parent, CURRENT_STATE_FILE)
  const temp = `${target}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`
  await writeFile(temp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600, flush: true })
  await rename(temp, target)
}

function readInstalledPackageVersion(stage: string, pkg: string): string | null {
  try {
    const pkgJson = JSON.parse(readFileSync(join(packageDir(stage, pkg), 'package.json'), 'utf8')) as { version?: unknown }
    return isSafeVersion(pkgJson.version) ? pkgJson.version : null
  } catch {
    return null
  }
}

async function pruneOldVersions(parent: string, keep: Set<string>): Promise<void> {
  try {
    const entries = await readdir(parent, { withFileTypes: true })
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith('.') || keep.has(entry.name)) continue
      await rm(join(parent, entry.name), { recursive: true, force: true }).catch(() => {})
    }
  } catch {
    // Best-effort cleanup; never fail tool resolution or refresh.
  }
}

async function installPackage(
  name: string,
  pkg: string,
  spec: string,
  parent: string,
  fallbackVersion: string,
): Promise<{ version: string; bin: string }> {
  const pathEnv = process.env.PATH
  const npm = Bun.which('npm', { PATH: pathEnv })
  if (!npm || !Bun.which('node', { PATH: pathEnv })) throw Error(`Install Node.js and npm to use ${name}.`)
  await mkdir(parent, { recursive: true, mode: 0o700 })
  const stage = await mkdtemp(join(parent, '.install-'))
  try {
    // Publish only a complete version, even across concurrent evot processes.
    const child = Bun.spawn(
      [npm, 'install', '--prefix', stage, '--no-fund', '--no-audit', '--engine-strict', '--fetch-retries=1', spec],
      {
        cwd: stage,
        stdin: 'ignore',
        stdout: 'ignore',
        stderr: 'pipe',
        // Lifecycle scripts need the runtime and network settings, not agent secrets.
        env: Object.fromEntries(Object.entries(process.env).filter(([key]) =>
          /^(HOME|PATH|TMPDIR|LANG|USER|SHELL|NODE_EXTRA_CA_CERTS|HTTPS?_PROXY|NO_PROXY|NPM_CONFIG_REGISTRY)$/i.test(key))),
      },
    )
    const [code, err] = await Promise.all([child.exited, new Response(child.stderr).text()])
    if (code || !existsSync(binPath(stage, name))) {
      throw Error(`Could not install ${spec}: ${err.trim().slice(-500) || 'missing executable'}`)
    }
    const version = readInstalledPackageVersion(stage, pkg) ?? fallbackVersion
    const target = join(parent, version)
    try {
      await rename(stage, target)
    } catch (error) {
      if (!existsSync(binPath(target, name))) throw error
    }
    return { version, bin: binPath(target, name) }
  } finally {
    await rm(stage, { recursive: true, force: true })
  }
}

async function fetchLatestPackageVersion(
  pkg: string,
  registryUrl: string,
  fetchImpl: typeof fetch,
): Promise<string> {
  const base = registryUrl.replace(/\/+$/, '')
  const url = `${base}/${encodeURIComponent(pkg)}/latest`
  const res = await fetchImpl(url, {
    headers: { Accept: 'application/vnd.npm.install-v1+json, application/json' },
    signal: AbortSignal.timeout(15_000),
  })
  if (!res.ok) throw Error(`npm registry lookup for ${pkg} failed (HTTP ${res.status})`)
  const data = (await res.json()) as { version?: unknown }
  if (!isSafeVersion(data?.version)) throw Error(`npm registry returned invalid version for ${pkg}`)
  return data.version
}

export function managedTool(name: string): boolean { return tools.has(name) }

export async function resolveSkillBin(
  name: string,
  { install = true, root = defaultToolsRoot(), now = Date.now }: ResolveSkillBinOptions = {},
): Promise<string> {
  const spec = tools.get(name)
  if (!spec) throw Error(`Unknown tool. Available: ${[...tools.keys()].join(', ')}`)
  const parsed = parseToolSpec(spec)
  const parent = join(root, name)

  if (!parsed.floating) {
    const target = join(parent, parsed.version)
    if (existsSync(binPath(target, name))) return binPath(target, name)
    if (!install) throw Error(`Press Enter to install ${spec}.`)
    return (await installPackage(name, parsed.pkg, spec, parent, parsed.version)).bin
  }

  const current = readFloatingToolState(parent)
  if (current) {
    const existing = binPath(join(parent, current.version), name)
    if (existsSync(existing)) return existing
  }
  if (!install) throw Error(`Press Enter to install ${spec}.`)
  const installed = await installPackage(name, parsed.pkg, spec, parent, parsed.version)
  await writeFloatingToolState(parent, { version: installed.version, checkedAt: now() })
  await pruneOldVersions(parent, new Set([installed.version]))
  return installed.bin
}

/**
 * Check npm for newer versions of installed `@latest` first-party tools and
 * switch them atomically without disturbing running processes.
 */
export async function refreshFloatingTools(
  options: RefreshFloatingToolsOptions = {},
): Promise<ToolRefreshResult> {
  const root = options.root ?? defaultToolsRoot()
  const intervalMs = options.intervalMs ?? DEFAULT_TOOL_REFRESH_INTERVAL_MS
  const now = options.now ?? Date.now
  const fetchImpl = options.fetchImpl ?? fetch
  const force = options.force ?? false
  const registryUrl = options.registryUrl ?? DEFAULT_NPM_REGISTRY

  const updated: ToolRefreshUpdate[] = []
  const unchanged: string[] = []

  for (const [name, spec] of tools) {
    const parsed = parseToolSpec(spec)
    if (!parsed.floating) continue
    const parent = join(root, name)
    const current = readFloatingToolState(parent)
    if (!current || !existsSync(binPath(join(parent, current.version), name))) continue

    const ts = now()
    if (!force && ts - current.checkedAt < intervalMs && ts >= current.checkedAt) {
      unchanged.push(name)
      continue
    }

    const latest = await fetchLatestPackageVersion(parsed.pkg, registryUrl, fetchImpl)
    if (latest === current.version) {
      await writeFloatingToolState(parent, { version: current.version, checkedAt: ts })
      unchanged.push(name)
      continue
    }

    const installed = await installPackage(name, parsed.pkg, `${parsed.pkg}@${latest}`, parent, latest)
    await writeFloatingToolState(parent, { version: installed.version, checkedAt: ts })
    // Retain the previous version briefly so already-running CLI processes finish safely.
    await pruneOldVersions(parent, new Set([installed.version, current.version]))
    updated.push({ name, from: current.version, to: installed.version })
  }

  return { updated, unchanged }
}

/** Read a managed tool's bundled SKILL.md if the tool is installed locally. */
export function readInstalledToolSkill(name: string, root = defaultToolsRoot()): string | null {
  const spec = tools.get(name)
  if (!spec) return null
  const parsed = parseToolSpec(spec)
  const parent = join(root, name)
  const version = parsed.floating ? readFloatingToolState(parent)?.version : parsed.version
  if (!version) return null
  const file = join(packageDir(join(parent, version), parsed.pkg), 'SKILL.md')
  if (!existsSync(file)) return null
  try {
    return readFileSync(file, 'utf8')
  } catch {
    return null
  }
}

export const toolNames = [...tools.keys()]
