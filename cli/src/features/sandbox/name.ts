import type { AskUserAnswer, AskUserParams } from '../host-tools.js'
import type { BoxRequest } from './client.js'
import { listMachines, validName } from './machines.js'

const RULE = 'Letters, digits, . _ - · up to 48 characters.'
const ATTEMPTS = 3

/** The first free name from `hint` (or `dev`), adding -2, -3, … when taken. */
export function suggestName(hint: unknown, taken: ReadonlySet<string>): string {
  const base = validName(hint) ? hint : 'dev'
  if (!taken.has(base)) return base
  for (let n = 2; ; n++) {
    const candidate = `${base.slice(0, 47 - String(n).length)}-${n}`
    if (!taken.has(candidate)) return candidate
  }
}

/** Step 1 of creation: ask for a name, preselecting a free suggestion. A
 *  typed name that is invalid or already used is asked again, a few times. */
export async function chooseName(api: BoxRequest, hint: unknown, ask: (p: AskUserParams) => Promise<AskUserAnswer[] | null>, active: () => boolean): Promise<string | null> {
  const taken = new Set((await listMachines(api)).map(m => m.name))
  const suggested = suggestName(hint, taken)
  let problem = ''
  for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
    if (!active()) return null
    const answers = await ask({ questions: [{
      header: 'Name',
      question: `${problem}Name the new sandbox. ${RULE}`,
      options: [{ label: suggested, description: 'Suggested name; type another to use it instead.' }],
    }] })
    const name = answers?.[0]?.answer?.trim()
    if (!name) return null
    if (validName(name) && !taken.has(name)) return name
    problem = taken.has(name) ? `${name} is already used. ` : `"${name.slice(0, 60)}" is not a valid name. `
  }
  return null
}
