import { readFileSync } from 'fs'
import { dirname, isAbsolute, join, relative } from 'path'
import stripAnsi from 'strip-ansi'
import type { SkillEntry } from '../../../commands/skill/index.js'
import { readSkillDisplay } from '../../../commands/skill/display.js'
import { parseSkillDescription } from '../../../commands/skill/frontmatter.js'
import { readSourceRecord } from '../../../commands/skill/install.js'
import { skillOriginLabel, skillUpdatedDate, skillVersionLabel } from '../../../commands/skill/list.js'
import { builtinSkillsRoot } from '../../../commands/skill/paths.js'
import { tildify } from '../../../commands/skill/render.js'
import { isOfficialRepo, type SourceRecord } from '../../../commands/skill/source.js'
import { selectorExpandItems, selectorFocusOn, type SelectorItem, type SelectorState } from '../../../ui/selector.js'
import { createAppSelectorState } from '../../../ui/selector-identity.js'

export const SKILL_SELECTOR_TITLE = 'Skills'

/** Toggle a package in place without executing a skill or changing the query. */
export function toggleSkillGroup(state: SelectorState): SelectorState | undefined {
  if (state.query.trim()) return undefined
  const item = state.items[state.focusIndex]
  if (item?.expanded === undefined) return undefined
  const expanded = !item.expanded
  const allItems = state.allItems.map(candidate => {
    if (candidate.id === item.id) return { ...candidate, expanded }
    if (candidate.group === item.group) return { ...candidate, searchOnly: !expanded }
    return candidate
  })
  return selectorFocusOn(selectorExpandItems(state, allItems), candidate => candidate.id === item.id)
}

function description(entry: SkillEntry): string {
  try {
    const text = parseSkillDescription(readFileSync(join(entry.dir, 'SKILL.md'), 'utf8')) ?? ''
    return stripAnsi(text).replace(/[\p{Cc}\p{Cf}]/gu, ' ').replace(/\s+/g, ' ').trim()
  } catch {
    return ''
  }
}

function skillMeta(
  source: SourceRecord | null,
  official: boolean,
  unitDir: string,
  entryDirs: string[],
): { detail?: string; previewMeta: string; version?: string; updatedAt?: string } {
  const version = skillVersionLabel(source)
  const updatedAt = skillUpdatedDate(source, unitDir, entryDirs)
  const detail = [version, updatedAt].filter(Boolean).join('  ') || undefined
  const previewMeta = source
    ? (official
        ? [version, updatedAt].filter(Boolean).join(' · ')
        : [skillOriginLabel(source, unitDir), updatedAt].filter(Boolean).join(' · '))
    : (updatedAt ? `${tildify(dirname(unitDir))} · ${updatedAt}` : '')
  return { detail, previewMeta, version, updatedAt }
}

/** Snapshot metadata when opening the window, never during frame rendering. */
export function createSkillSelectorState(entries: SkillEntry[]): SelectorState {
  const sorted = entries.filter(entry => {
    const path = relative(builtinSkillsRoot(), entry.dir)
    return path === '..' || path.startsWith('../') || isAbsolute(path)
  }).sort((a, b) => Number(Boolean(a.group)) - Number(Boolean(b.group)) || a.name.localeCompare(b.name))
  const items: SelectorItem[] = []
  const add = (entry: SkillEntry, groupMeta?: ReturnType<typeof skillMeta>): void => {
    const unitDir = entry.group ? dirname(entry.dir) : entry.dir
    const source = readSourceRecord(unitDir)
    const official = Boolean(source && isOfficialRepo(source.repo))
    const meta = groupMeta ?? skillMeta(source, official, unitDir, [entry.dir])
    // A package example describes the package, not each of its members.
    const display = !entry.group && official
      ? readSkillDisplay(entry.dir, entry.name).display : undefined
    const summary = display?.summary ?? description(entry)
    items.push({
      id: entry.name,
      label: entry.group && entry.name.startsWith(`${entry.group}-`) ? entry.name.slice(entry.group.length + 1) : entry.name,
      ...(!entry.group && meta.detail ? { detail: meta.detail } : {}),
      ...(entry.group ? { group: entry.group, searchOnly: true } : {}),
      ...(official ? { badge: 'official' } : {}),
      searchText: `${entry.name} ${entry.group ?? ''} ${meta.version ?? ''} ${meta.updatedAt ?? ''} ${summary} ${display?.example ?? ''}`,
      preview: [entry.name, meta.previewMeta, summary || 'No description available.',
        ...(entry.command ? ['', 'Command', entry.command.usage ?? `/${entry.name} [request]`] : []),
        ...(entry.commandError ? ['', `Command not registered: ${entry.commandError}`] : []),
        ...(display ? ['', 'Example', display.example] : [])],
    })
  }
  for (const entry of sorted.filter(entry => !entry.group)) add(entry)
  const groups = [...new Set(sorted.flatMap(entry => entry.group ? [entry.group] : []))].sort()
  for (const group of groups) {
    const members = sorted.filter(entry => entry.group === group)
    const first = members[0]
    if (!first) continue
    const dir = dirname(first.dir)
    const source = readSourceRecord(dir)
    const official = Boolean(source && isOfficialRepo(source.repo))
    const meta = skillMeta(source, official, dir, members.map(member => member.dir))
    const display = official ? readSkillDisplay(dir, group).display : undefined
    items.push({
      id: `group:${group}`, label: `${group}/`, group, expanded: false,
      ...(meta.detail ? { detail: meta.detail } : {}),
      ...(official ? { badge: 'official' } : {}),
      searchText: `${group} ${meta.version ?? ''} ${meta.updatedAt ?? ''} ${display?.summary ?? ''} ${display?.example ?? ''}`,
      preview: [group, meta.previewMeta, display?.summary ?? 'Expand to browse skills in this group.',
        ...(display ? ['', 'Example', display.example] : [])],
    })
    for (const member of members) add(member, meta)
  }
  // Stable partition keeps each package beside its members within its source.
  const categorized = [...items.filter(item => item.badge === 'official'), ...items.filter(item => item.badge !== 'official')]
  return {
    ...createAppSelectorState('skill', SKILL_SELECTOR_TITLE, categorized, categorized),
    presentation: 'skill',
    ...(items.length === 0 ? { emptyMessage: 'No skills installed' } : {}),
    hints: [
      { keys: ['up', 'down'], action: 'select' },
      { keys: 'type', action: 'search' },
      { keys: 'escape', action: 'close' },
    ],
  }
}
