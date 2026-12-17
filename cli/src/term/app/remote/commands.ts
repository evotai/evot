import { commandInventory, resolveCommand } from '../../../commands/index.js'
import { commandSpellings, type SlashHint } from '../../../features/composer/slash-completion.js'
import { promptInput } from '../../../commands/skill/invocation.js'
import type { SkillEntry } from '../../../commands/skill/scan.js'
import { RemoteConflict, type RemoteCommand } from '../../../features/remote/protocol.js'
import { remoteCommandPolicy, remoteCommandRunSafe, remoteLocalCommand, remotePromptCommand } from '../../../features/remote/local-commands.js'
import { isSessionIdPrefix, normalizeResumeQuery } from '../../../session/resume-query.js'

const shortcuts = new Map<string, RemoteCommand['shortcut']>([
  ['/resume', 'sessions'], ['/new', 'new'], ['/model', 'model'], ['/help', 'help'],
])
/** Hint-only phone shortcuts (omitted from the legacy `phoneCommands` wire shape for older phones). */
const hintShortcuts = new Set<string>(['/tasks'])
const catalogs = new WeakMap<readonly SkillEntry[], RemoteCommand[]>()
const hintCatalogs = new WeakMap<readonly SkillEntry[], SlashHint[]>()

/** Whitelist display fields for commands runnable from Remote; never expose
 * TUI-only commands, skill directories, or handler state. */
export function phoneCommandHints(skills: readonly SkillEntry[]): SlashHint[] {
  const cached = hintCatalogs.get(skills)
  if (cached) return cached
  const hints = commandInventory(skills)
    .filter(c => c.handler === 'skill' || shortcuts.has(c.name) || hintShortcuts.has(c.name) || !!remoteLocalCommand(c.name) || remotePromptCommand(c.name))
    .map(({ name, aliases, description, usage, arguments: args, handler, minPrefixLength, hidden, hintWhenForked }) =>
      ({ name, aliases, description, usage, arguments: args, handler, minPrefixLength, hidden, hintWhenForked }))
  hintCatalogs.set(skills, hints)
  return hints
}

/** Keep the original runnable catalog shape for older phones. */
export function phoneCommands(skills: readonly SkillEntry[]): RemoteCommand[] {
  const cached = catalogs.get(skills)
  if (cached) return cached
  const commands: RemoteCommand[] = []
  for (const { label: name, command } of commandSpellings(commandInventory(skills))) {
    const { description, usage } = command
    const shortcut = shortcuts.get(command.name)
    if (command.handler === 'builtin' && !shortcut) continue
    // A builtin may own a spelling even if a skill registered that exact prefix.
    // Only project spellings the user can actually run, including their TUI shorthand.
    let prefix: string | undefined
    for (let n = name.length; n >= 2; n--) {
      const typed = name.slice(0, n).toLowerCase(), resolved = resolveCommand(typed, skills)
      if ((resolved.kind !== 'resolved' && resolved.kind !== 'skill') || resolved.name !== command.name) break
      prefix = typed
    }
    if (prefix) commands.push({ name, description, usage, prefix, shortcut,
      arguments: command.handler === 'skill' ? command.arguments : undefined })
  }
  catalogs.set(skills, commands)
  return commands
}

type PhoneSubmission =
  | { kind: 'prompt'; text: string }
  | { kind: 'btw'; question: string }
  | { kind: 'version' }
  | { kind: 'slash'; text: string; foreground: boolean }

/** Re-resolve each submission on the host. The browser's catalog is a hint, not authority. */
export function phoneSubmission(text: string, skills: readonly SkillEntry[], steer: boolean, photos: boolean): PhoneSubmission {
  const prompt = promptInput(text, skills)
  if (prompt !== null) return { kind:'prompt', text:prompt }
  const cmd = resolveCommand(text, skills)
  if (cmd.kind === 'ambiguous') throw new RemoteConflict(`Ambiguous command: ${cmd.candidates.join(', ')}`)
  if (cmd.kind === 'unknown') throw new RemoteConflict('Unknown command in this window. Type / to see available commands.')
  const policy = cmd.kind === 'resolved' ? remoteCommandPolicy(cmd.name) : null
  if (cmd.kind === 'resolved' && policy) {
    const { kind } = policy
    if (steer && !remoteCommandRunSafe(cmd.name, cmd.args)) throw new RemoteConflict(`Wait for the current run to finish before running ${cmd.name}.`)
    if (photos) throw new RemoteConflict(`${cmd.name} takes text only. Remove the photos.`)
    const accepted = policy.args === 'any'
      || (policy.args === 'none' ? !cmd.args : !cmd.args || policy.args.includes(cmd.args))
    if (!accepted) throw new RemoteConflict(`Usage: ${policy.usage ?? cmd.name}`)
    switch (kind) {
      case 'btw': {
        const question = cmd.args.trim()
        if (!question) throw new RemoteConflict('Usage: /btw <question>')
        return { kind: 'btw', question }
      }
      case 'sandbox':
        // The bare TUI command opens a keyboard selector. The phone needs its output, not the overlay.
        if (!cmd.args || cmd.args.toLowerCase() === 'list') return {kind:'slash',text:'/sandbox list',foreground:!steer}
        break
      case 'version':
        return { kind }
      case 'env': {
        const parts = cmd.args.split(/\s+/).filter(Boolean)
        if (parts.some(part => part.toLowerCase() === '--reveal' || part.toLowerCase().startsWith('--reveal='))) {
          throw new RemoteConflict('Revealing secrets with --reveal is only available in the TUI.')
        }
        break
      }
    }
    return { kind: 'slash', text: cmd.args ? `${cmd.name} ${cmd.args}` : cmd.name, foreground: policy.foreground }
  }
  if (cmd.kind === 'resolved' && cmd.name === '/resume') {
    const query = normalizeResumeQuery(cmd.args)
    if (!query || query === '--all' || isSessionIdPrefix(query)) throw new RemoteConflict('Choose this session from the Sessions list.')
    if (steer) throw new RemoteConflict('Wait for the current run to finish before searching sessions.')
    if (photos) throw new RemoteConflict('Session search takes text only. Remove the photos.')
    return { kind:'prompt', text:`/sessions ${cmd.args}` }
  }
  throw new RemoteConflict(`Run ${cmd.name} in the TUI. This command is not available on Remote.`)
}
