import { expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  readFloatingToolState,
  readInstalledToolSkill,
  refreshFloatingTools,
  resolveSkillBin,
} from '../../src/features/skill-tools.js'

function fixture() {
  const home = mkdtempSync(join(tmpdir(), 'evot-tools-'))
  const run = (...args: string[]) => Bun.spawn([process.execPath, join(import.meta.dir, '../../src/index.ts'), 'tool', ...args], {
    env: { HOME: home, PATH: `${home}:${process.env.PATH}` }, stdout: 'pipe', stderr: 'pipe',
  })
  const script = (text: string) => writeFileSync(join(home, 'npm'), `#!/bin/sh\nset -eu\n${text}`, { mode: 0o755 })
  return { home, run, script, clean: () => rmSync(home, { recursive: true, force: true }) }
}

function fakeNpmBendbox(home: string, version: string, skillBody = '---\nname: bendbox\n---\n\n## Running commands\n- ok\n') {
  const script = `test "$1" = install && test "$2" = --prefix || exit 1
stage="$3"
mkdir -p "$stage/node_modules/.bin" "$stage/node_modules/bendbox"
printf '{"name":"bendbox","version":"${version}"}\\n' > "$stage/node_modules/bendbox/package.json"
cat > "$stage/node_modules/bendbox/SKILL.md" <<'SKILL'
${skillBody}SKILL
cat > "$stage/node_modules/.bin/bendbox" <<'BIN'
#!/bin/sh
printf 'bendbox-${version} %s\\n' "$*"
BIN
chmod +x "$stage/node_modules/.bin/bendbox"`
  writeFileSync(join(home, 'npm'), `#!/bin/sh\nset -eu\n${script}`, { mode: 0o755 })
}

test('unknown binaries and speculative lookups never install packages', async () => {
  const { home, clean } = fixture()
  try {
    await expect(resolveSkillBin('../untrusted', { root: home })).rejects.toThrow('Unknown tool')
    await expect(resolveSkillBin('bendbox', { root: home, install: false })).rejects.toThrow('Press Enter')
    expect(readdirSync(home)).toEqual([])
  } finally { clean() }
})

test('concurrent first use publishes one installation; cached runs preserve argv, streams and status', async () => {
  const { home, script, run, clean } = fixture()
  try {
    script(`test "$1" = install && test "$2" = --prefix || exit 1
mkdir -p "$3/node_modules/.bin"
cat > "$3/node_modules/.bin/opencli" <<'END'
#!/bin/sh
printf '%s\\n' "$@"
echo diagnostic >&2
exit 7
END
chmod +x "$3/node_modules/.bin/opencli"`)
    const children = [run('opencli', '--version'), run('opencli', '--help')]
    expect(await Promise.all(children.map(p => p.exited))).toEqual([7, 7])
    expect(readdirSync(join(home, '.evotai/tools/opencli'))).toHaveLength(1)
    script('exit 1')
    const child = run('opencli', '--json', '--', 'one argument; $HOME')
    expect(await child.exited).toBe(7)
    expect(await new Response(child.stdout).text()).toBe('--json\n--\none argument; $HOME\n')
    expect(await new Response(child.stderr).text()).toBe('diagnostic\n')
  } finally { clean() }
})

test('failed install is not cached and leaves no staging directory', async () => {
  const { home, script, run, clean } = fixture()
  try {
    script('echo offline >&2; exit 1')
    const child = run('bendbox', '--version')
    expect(await child.exited).toBe(1)
    expect(await new Response(child.stderr).text()).toContain('offline')
    expect(readdirSync(join(home, '.evotai/tools/bendbox'))).toEqual([])
  } finally { clean() }
})

test('floating bendbox@latest resolves installed version, skips unused refresh, and upgrades atomically', async () => {
  const { home, clean } = fixture()
  const origPath = process.env.PATH
  process.env.PATH = `${home}:${origPath ?? ''}`
  try {
    const toolsRoot = join(home, 'tools')
    let nowMs = 1_000_000
    let lookups = 0
    const fakeFetch = (latestVersion: string) => (async () => {
      lookups += 1
      return new Response(JSON.stringify({ version: latestVersion }), { status: 200 })
    }) as unknown as typeof fetch

    // Unused floating tool is never pre-installed by background refresh.
    const unused = await refreshFloatingTools({ root: toolsRoot, now: () => nowMs, fetchImpl: fakeFetch('0.2.6') })
    expect(unused).toEqual({ updated: [], unchanged: [] })
    expect(lookups).toBe(0)

    // First use installs @latest and records resolved semver in current.json.
    fakeNpmBendbox(home, '0.2.6')
    const firstBin = await resolveSkillBin('bendbox', { root: toolsRoot, now: () => nowMs })
    expect(firstBin).toBe(join(toolsRoot, 'bendbox', '0.2.6', 'node_modules', '.bin', 'bendbox'))
    expect(readFloatingToolState(join(toolsRoot, 'bendbox'))).toEqual({ version: '0.2.6', checkedAt: nowMs })
    expect(readInstalledToolSkill('bendbox', toolsRoot)).toContain('## Running commands')

    // Within interval: zero registry requests.
    nowMs += 60_000
    const fresh = await refreshFloatingTools({ root: toolsRoot, intervalMs: 300_000, now: () => nowMs, fetchImpl: fakeFetch('0.2.7') })
    expect(fresh).toEqual({ updated: [], unchanged: ['bendbox'] })
    expect(lookups).toBe(0)

    // Past interval, same version: updates checkedAt without running npm.
    writeFileSync(join(home, 'npm'), '#!/bin/sh\nexit 99\n', { mode: 0o755 })
    nowMs += 300_000
    const same = await refreshFloatingTools({ root: toolsRoot, intervalMs: 300_000, now: () => nowMs, fetchImpl: fakeFetch('0.2.6') })
    expect(same).toEqual({ updated: [], unchanged: ['bendbox'] })
    expect(lookups).toBe(1)
    expect(readFloatingToolState(join(toolsRoot, 'bendbox'))?.checkedAt).toBe(nowMs)

    // Seed an obsolete directory to verify pruning retains previous + current only.
    mkdirSync(join(toolsRoot, 'bendbox', '0.2.5'), { recursive: true })
    fakeNpmBendbox(home, '0.2.7')
    nowMs += 300_000
    const upgraded = await refreshFloatingTools({ root: toolsRoot, intervalMs: 300_000, now: () => nowMs, fetchImpl: fakeFetch('0.2.7') })
    expect(upgraded).toEqual({ updated: [{ name: 'bendbox', from: '0.2.6', to: '0.2.7' }], unchanged: [] })
    expect(await resolveSkillBin('bendbox', { root: toolsRoot })).toBe(
      join(toolsRoot, 'bendbox', '0.2.7', 'node_modules', '.bin', 'bendbox'),
    )
    expect(existsSync(join(toolsRoot, 'bendbox', '0.2.7'))).toBe(true)
    expect(existsSync(join(toolsRoot, 'bendbox', '0.2.6'))).toBe(true)
    expect(existsSync(join(toolsRoot, 'bendbox', '0.2.5'))).toBe(false)
  } finally {
    process.env.PATH = origPath
    clean()
  }
})
