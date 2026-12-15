import { commandInventory } from '../../../commands/index.js'
import type { SkillEntry } from '../../../commands/skill/scan.js'
import { completeSlashCommand } from '../../../commands/completion.js'
import type { SuggestionCommand } from '../../../native/contracts/suggestion.js'

/** Command names and literal subcommands use local completion. Once the
 * spelling is complete, registered argument help grounds model suggestions. */
export function suggestionCommand(text: string, cursor: number, skills: readonly SkillEntry[] = []): SuggestionCommand | null {
  const match = /^(\s*)(\/[^\s]+)/u.exec(text)
  if (!match) return null
  const spelling = match[2]!
  const end = match[0].length
  if (cursor < end) return null
  const command = commandInventory(skills).find(command => command.name.toLowerCase() === spelling.toLowerCase()
    || command.aliases?.includes(spelling.toLowerCase()))
  // Device codes and sharing choices stay local, even for unrecognized arguments.
  if (!command?.usage || command.name === '/remote' || command.name === '/share') return null
  const indent = match[1]!.length
  const local = completeSlashCommand(text.slice(indent, cursor), skills)
  if (local && local.wordStart + indent >= end && cursor === text.length) return null
  return { name: spelling, description: command.description, usage: command.usage }
}
