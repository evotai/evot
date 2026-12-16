import { expect, test } from 'bun:test'
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { resolveSkillBin } from '../../src/features/skill-tools.js'

function fixture() {
  const home = mkdtempSync(join(tmpdir(), 'evot-tools-'))
  const run = (...args: string[]) => Bun.spawn([process.execPath, join(import.meta.dir, '../../src/index.ts'), 'tool', ...args], {
    env: { HOME: home, PATH: `${home}:${process.env.PATH}` }, stdout: 'pipe', stderr: 'pipe',
  })
  const script = (text: string) => writeFileSync(join(home, 'npm'), `#!/bin/sh\nset -eu\n${text}`, { mode: 0o755 })
  return { home, run, script, clean: () => rmSync(home, { recursive: true, force: true }) }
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
