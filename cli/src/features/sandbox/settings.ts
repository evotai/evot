import type { AskUserAnswer, AskUserParams } from '../host-tools.js'

type Ask = (p: AskUserParams) => Promise<AskUserAnswer[] | null>
interface Choice<T> { label: string; description: string; value: T }

export interface MachineSettings { idleSeconds: number }

// Box accepts exactly these. It is the user's choice rather than a silent
// default; `evot sandbox auto-suspend` changes it later.
const AUTO_SUSPEND: Choice<number>[] = [
  { label: 'After 5 min idle', description: 'Box default. Suspending keeps memory and disk; SSH wakes it.', value: 300 },
  { label: 'After 10 min idle', description: 'Suspend after 10 idle minutes.', value: 600 },
  { label: 'After 30 min idle', description: 'Suspend after 30 idle minutes.', value: 1800 },
]

async function pick<T>(ask: Ask, header: string, question: string, choices: Choice<T>[]): Promise<T | null> {
  const answers = await ask({ questions: [{ header, question, options: choices.map(({ label, description }) => ({ label, description })) }] })
  const answer = answers?.[0]?.answer?.trim().toLowerCase()
  return choices.find(c => c.label.toLowerCase() === answer)?.value ?? null
}

export const autoSuspendLabel = (seconds: number) => `after ${seconds / 60} min idle`

/** Step 3 of creation: auto-suspend. Network is not a choice; see
 *  `NETWORK` in guide.ts. */
export async function chooseSettings(ask: Ask, active: () => boolean): Promise<MachineSettings | null> {
  if (!active()) return null
  const idleSeconds = await pick(ask, 'Auto-suspend', 'When should the sandbox suspend itself? Change it later with `evot sandbox auto-suspend`.', AUTO_SUSPEND)
  return idleSeconds === null || !active() ? null : { idleSeconds }
}
