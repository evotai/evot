import { isAbsolute, join, relative, sep } from 'path'
import { homedir } from 'os'

function expandHome(dir: string): string {
  if (dir === '~') return homedir()
  if (dir.startsWith('~/')) return join(homedir(), dir.slice(2))
  return dir
}

export function skillsRoot(): string {
  return join(homedir(), '.evotai', 'skills')
}

export function builtinSkillsRoot(): string {
  return join(homedir(), '.evotai', 'builtin-skills')
}

export function runtimeSkillsRoot(): string {
  return join(homedir(), '.evotai', 'runtime-skills')
}

function isWithinDir(root: string, candidate: string): boolean {
  const rel = relative(root, candidate)
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !rel.startsWith('../') && !isAbsolute(rel))
}

/** True for evot-managed internal skill directories (compiled-in builtins and
 *  background-synced runtime companions) that do not belong in the user catalog. */
export function isInternalSkillDir(dir: string): boolean {
  return isWithinDir(builtinSkillsRoot(), dir) || isWithinDir(runtimeSkillsRoot(), dir)
}

export function variablesFile(): string {
  return join(homedir(), '.evotai', 'variables.json')
}

export function resolveSkillsDirs(env: NodeJS.ProcessEnv = process.env): string[] {
  const dirs = [builtinSkillsRoot(), runtimeSkillsRoot(), skillsRoot()]
  const extra = env.EVOT_SKILLS_DIRS
  if (extra) {
    for (const part of extra.split(':')) {
      const trimmed = part.trim()
      if (trimmed) dirs.push(expandHome(trimmed))
    }
  }
  dirs.push(join(homedir(), '.claude', 'skills'))
  return [...new Set(dirs)]
}
