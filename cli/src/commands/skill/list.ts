import { statSync } from 'fs'
import { dirname, join } from 'path'

import { readSourceRecord } from './install.js'
import { readSkillDisplay } from './display.js'
import { builtinSkillsRoot, resolveSkillsDirs } from './paths.js'
import { renderSkillList, tildify, type SkillListView, type SkillUnitView } from './render.js'
import { getSkillEntries, type SkillEntry } from './scan.js'
import { isOfficialRepo, type SourceRecord } from './source.js'

function unitDirOf(entry: SkillEntry): string {
  return entry.group ? dirname(entry.dir) : entry.dir
}

/** Short UTC calendar date (`YYYY-MM-DD`), or undefined for missing/invalid input. */
export function formatSkillDate(value?: string | Date): string | undefined {
  if (!value) return undefined
  const date = value instanceof Date ? value : new Date(value)
  if (!Number.isFinite(date.getTime())) return undefined
  return date.toISOString().slice(0, 10)
}

/** Short commit tag (`@abc1234`) when a managed source record carries a commit. */
export function skillVersionLabel(record: SourceRecord | null): string | undefined {
  const commit = typeof record?.commit === 'string' ? record.commit.trim() : ''
  return commit ? `@${commit}` : undefined
}

/**
 * Last update date (`YYYY-MM-DD`) for a skill unit.
 *
 * Managed installs record `installedAt` in `.evot-source.json`. Local skills
 * fall back to the newest `SKILL.md` (or unit directory) mtime.
 */
export function skillUpdatedDate(
  record: SourceRecord | null,
  unitDir: string,
  entryDirs: string[] = [],
): string | undefined {
  const recorded = formatSkillDate(record?.installedAt)
  if (recorded) return recorded

  let latest = 0
  const candidates = entryDirs.length > 0
    ? entryDirs.map((dir) => join(dir, 'SKILL.md'))
    : [join(unitDir, 'SKILL.md'), unitDir]
  for (const candidate of candidates) {
    try {
      const mtime = statSync(candidate).mtimeMs
      if (mtime > latest) latest = mtime
    } catch {
      // Missing or unreadable files simply omit the date.
    }
  }
  if (!latest) {
    try {
      latest = statSync(unitDir).mtimeMs
    } catch {
      return undefined
    }
  }
  return latest ? formatSkillDate(new Date(latest)) : undefined
}

/**
 * The shortest label that still identifies where a unit came from.
 *
 * Official installs drop the repo — every row would otherwise repeat
 * `evotai/evot-skills@` and push the useful part off screen. Directories are
 * tildified for the same reason.
 */
export function skillOriginLabel(
  record: SourceRecord | null,
  unitDir: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (unitDir.startsWith(builtinSkillsRoot())) return 'builtin'
  if (record) {
    const version = skillVersionLabel(record)
    if (isOfficialRepo(record.repo, env)) return version ?? record.repo
    return version ? `${record.repo}${version}` : record.repo
  }
  return tildify(dirname(unitDir))
}

/**
 * Group entries into units, preserving the group directory as the unit.
 *
 * `dirs` is optional for the same reason `getSkillEntries` makes it optional:
 * callers without a live agent fall back to the resolved default set.
 */
export function skillListView(
  dirs?: string[],
  env: NodeJS.ProcessEnv = process.env,
): SkillListView {
  const byKey = new Map<string, { unit: SkillUnitView; record: SourceRecord | null; unitDir: string; entryDirs: string[] }>()
  let total = 0

  for (const entry of getSkillEntries(dirs)) {
    const unitDir = unitDirOf(entry)
    // Builtins are internal commands, not catalog units users can manage.
    if (unitDir.startsWith(builtinSkillsRoot())) continue

    total += 1
    const record = readSourceRecord(unitDir)
    const official = record ? isOfficialRepo(record.repo, env) : false
    const origin = skillOriginLabel(record, unitDir, env)
    const name = entry.group ?? entry.name
    const key = `${unitDir}\u0000${origin}`
    const label = entry.group ? `${entry.group}/` : entry.name
    let bucket = byKey.get(key)
    if (!bucket) {
      bucket = {
        unit: {
          name, label, origin, official, members: [],
          ...(official ? readSkillDisplay(unitDir, name) : {}),
        },
        record,
        unitDir,
        entryDirs: [],
      }
      byKey.set(key, bucket)
    }
    bucket.entryDirs.push(entry.dir)
    if (entry.group) bucket.unit.members.push(entry.name)
  }

  const units = [...byKey.values()]
    .map(({ unit, record, unitDir, entryDirs }) => {
      const updatedAt = skillUpdatedDate(record, unitDir, entryDirs)
      return updatedAt ? { ...unit, updatedAt } : unit
    })
    .sort((a, b) => a.name.localeCompare(b.name))
  return { units, total }
}

export interface SkillListOptions {
  columns?: number
  env?: NodeJS.ProcessEnv
}

export function skillListFromDirs(dirs: string[], options: SkillListOptions = {}): string {
  const view = skillListView(dirs, options.env ?? process.env)
  return renderSkillList(view, options.columns ?? process.stdout.columns ?? 80)
}

export function skillList(dirs?: string[], options: SkillListOptions = {}): string {
  return skillListFromDirs(dirs ?? resolveSkillsDirs(), options)
}
