import {
  ASK_USER_SPEC, errorResponse, textResponse,
  type AskUserParams, type AskUserAnswer, type HostToolCall, type HostToolExtension, type HostToolResponse,
} from '../host-tools.js'
import { personalBox } from './client.js'
import { findMachine, machine, machineSummary, mutateMachine, resources, validName } from './machines.js'
import { chooseName } from './name.js'
import { chooseSpec } from './specs.js'
import { invalidateCachedMachineName, invalidateMachineSshCache } from './ssh.js'
import { SANDBOX_SSH_HINT } from './usage.js'

type Ask = (params: AskUserParams) => Promise<AskUserAnswer[] | null>

const proposal = {
  name: 'sandbox_propose', label: 'Create sandbox',
  description: 'Create a new persistent personal sandbox when the user explicitly asks for one. The host asks the user step by step for the name, spec (image and disk) and final confirmation, so do not ask these first. New machines auto-suspend after 5 idle minutes. To run commands on a sandbox (new or existing), use the Bash tool with `evot sandbox ssh NAME -- COMMAND`; never call this tool for that. Never replay a failed, declined or interrupted creation.',
  parameters_schema: { type: 'object', additionalProperties: false, properties: {
    name: { type: 'string', description: 'Optional suggested name for the new machine.' },
  } },
}

const deletion = {
  name: 'sandbox_delete', label: 'Delete sandbox',
  description: 'Delete one personal sandbox and its disk when the user explicitly asks to delete it. The host shows the machine and asks the user to confirm; do not ask first. Never delete a machine to make room or as cleanup the user did not request. Never replay a declined, failed or interrupted deletion.',
  parameters_schema: { type: 'object', additionalProperties: false, required: ['name'], properties: {
    name: { type: 'string', description: 'Exact name of the sandbox to delete.' },
  } },
}

/** Sandboxes always get outbound internet: installs, clones and downloads are
 *  what they are for, and a blocked machine fails most first commands. */
const NETWORK = 'open'

/** Box's default idle time before auto-suspend; `evot sandbox auto-suspend`
 *  changes it later, so creation does not ask. */
const IDLE_SECONDS = 300

const CANCELLED = 'Cancelled. Nothing created.'
const MAX_CREATES_PER_TURN = 5

/** What the host shows while a confirmed creation runs. `step` names the wait
 *  on the spinner; `note` is a milestone the user keeps in scrollback. */
export interface SandboxProgress {
  step(step: 'sandbox_create' | 'sandbox_delete'): void
  note(text: string): void
}
const silent: SandboxProgress = { step() {}, note() {} }

/** Deletion removes the machine and its disk, so only the user's answer to the
 *  host's prompt authorizes it. Each name gets one attempt per turn, so a
 *  decline or an ambiguous failure is final. */
async function deleteSandbox(call: HostToolCall, attempted: Set<string>, ask: Ask, connect: typeof personalBox, active: () => boolean, progress: SandboxProgress): Promise<HostToolResponse> {
  const name = call.arguments.name
  if (!validName(name)) return errorResponse(call, 'Pass the exact name of an existing sandbox.')
  if (attempted.has(name)) return errorResponse(call, `Deleting ${name} was already attempted this turn. Do not retry.`)
  attempted.add(name)
  let requested = false
  try {
    const api = await connect()
    const target = await findMachine(api, name)
    if (!active()) return errorResponse(call, 'Sandbox request is no longer active.')
    const review = [`Delete this sandbox?`, `Name: ${target.name}`, machineSummary(target),
      'Its machine and disk are removed. This cannot be undone.'].join('\n')
    // Cancel comes first so a reflexive Enter keeps the machine.
    const answer = await ask({ questions: [{ header: 'Sandbox', question: review, options: [
      { label: 'Cancel', description: 'Keep the sandbox.' }, { label: 'Delete', description: `Delete ${target.name} and its files.` },
    ] }] })
    if (!active() || answer?.[0]?.answer !== 'Delete') return textResponse(call, `Cancelled. ${target.name} was not deleted.`)
    progress.step('sandbox_delete')
    requested = true
    await mutateMachine(api, target, 'delete')
    if (connect === personalBox) {
      await invalidateCachedMachineName(target.name)
      await invalidateMachineSshCache(target.id)
    }
    progress.note(`Deleted ${target.name}`)
    return textResponse(call, `Deleted ${target.name}.`)
  } catch (error) {
    const reason = error instanceof Error ? error.message : 'Sandbox request failed.'
    return errorResponse(call, `${reason} ${requested ? 'The deletion may have gone through; check `evot sandbox list`' : 'Nothing was deleted'}. Do not replay the operation.`)
  }
}

/** Guided creation and deletion, the sandbox steps that need the user: a
 *  machine takes a slot and stays, and deleting it loses its disk. Everything
 *  else runs through Bash and the CLI. Creation may run sequentially for
 *  multiple distinct sandboxes in one turn, but any decline, failure or
 *  interruption stops further creation attempts in that turn. */
export function sandboxGuide(ask: Ask, connect = personalBox, active = () => true, progress = silent): HostToolExtension {
  let createStopped = false
  const createdNames = new Set<string>()
  const deleted = new Set<string>()
  return {
    specs: [ASK_USER_SPEC, proposal, deletion], handles: name => name === proposal.name || name === deletion.name,
    async dispatch(call) {
      if (call.tool_name === deletion.name) return deleteSandbox(call, deleted, ask, connect, active, progress)
      const hint = call.arguments.name
      if (createStopped) return errorResponse(call, 'A sandbox creation already failed or was cancelled this turn. Do not retry.')
      if (createdNames.size >= MAX_CREATES_PER_TURN) return errorResponse(call, 'Sandbox creation limit reached for this turn. Do not retry.')
      if (typeof hint === 'string' && createdNames.has(hint)) return errorResponse(call, `Sandbox ${hint} was already created this turn. Do not retry.`)
      let created = false
      let name = typeof hint === 'string' ? hint : ''
      try {
        const api = await connect()
        const chosen = await chooseName(api, hint, ask, active)
        if (!chosen) { createStopped = true; return textResponse(call, CANCELLED) }
        name = chosen
        const spec = await chooseSpec(api, ask, active)
        if (!spec) { createStopped = true; return textResponse(call, CANCELLED) }
        const review = [`Create this sandbox?`, `Name: ${name}`, `Image: ${spec.image.name} · ${resources({ ...spec.image, disk: spec.disk })}`,
          'Auto-suspend: after 5 min idle (change later with `evot sandbox auto-suspend`)', 'Network: open (outbound internet)',
          'It uses one slot and stays until you delete it.'].join('\n')
        if (!active()) { createStopped = true; return errorResponse(call, 'Sandbox request is no longer active.') }
        // Confirm comes first so it is the default; the user reached this step deliberately.
        const answer = await ask({ questions: [{ header: 'Sandbox', question: review, options: [
          { label: 'Confirm', description: 'Create the sandbox.' }, { label: 'Cancel', description: 'Make no changes.' },
        ] }] })
        if (!active() || answer?.[0]?.answer !== 'Confirm') { createStopped = true; return textResponse(call, CANCELLED) }
        progress.step('sandbox_create')
        const started = Date.now()
        const box = machine(await api('/api/v1/machines', { name, template: spec.image.name, disk: spec.disk, idleSeconds: IDLE_SECONDS, network: NETWORK }))
        if (box.name !== name) throw Error('Unexpected machine name. Inspect the sandbox list.')
        created = true
        createdNames.add(name)
        if (connect === personalBox) await invalidateCachedMachineName(name)
        const summary = `Created ${name} · ${machineSummary(box)} · ${Math.round((Date.now() - started) / 1000)}s`
        progress.note(summary)
        return textResponse(call, `${summary}\n${SANDBOX_SSH_HINT.replaceAll('NAME', name)}`)
      } catch (error) {
        createStopped = true
        return errorResponse(call, `${created ? `Created ${name}; the machine is retained. ` : ''}${error instanceof Error ? error.message : 'Sandbox request failed.'} Check the list before retrying; do not replay the operation.`)
      }
    },
  }
}
