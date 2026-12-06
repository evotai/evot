import { ASK_USER_SPEC, errorResponse, textResponse, type AskUserParams, type AskUserAnswer, type HostToolExtension } from '../host-tools.js'
import { personalBox } from './client.js'
import { machine, machineSummary, resources } from './machines.js'
import { chooseName } from './name.js'
import { autoSuspendLabel, chooseSettings } from './settings.js'
import { chooseSpec } from './specs.js'
import { SANDBOX_SSH_HINT } from './usage.js'

const proposal = {
  name: 'sandbox_propose', label: 'Create sandbox',
  description: 'Create a new persistent personal sandbox when the user explicitly asks for one. The host asks the user step by step for the name, spec (image and disk), auto-suspend and final confirmation; do not ask these first. To run commands on a sandbox (new or existing), use the Bash tool with `evot sandbox ssh NAME -- COMMAND`; never call this tool for that. Never replay a failed, declined or interrupted creation.',
  parameters_schema: { type: 'object', additionalProperties: false, properties: {
    name: { type: 'string', description: 'Optional suggested name for the new machine.' },
  } },
}

/** Sandboxes always get outbound internet: installs, clones and downloads are
 *  what they are for, and a blocked machine fails most first commands. */
const NETWORK = 'open'

const CANCELLED = 'Cancelled. Nothing created.'

/** What the host shows while a confirmed creation runs. `step` names the wait
 *  on the spinner; `note` is a milestone the user keeps in scrollback. */
export interface SandboxProgress {
  step(step: 'sandbox_create'): void
  note(text: string): void
}
const silent: SandboxProgress = { step() {}, note() {} }

/** Guided creation, the only sandbox step that needs the user: a machine takes
 *  a slot and stays. Everything after it runs through Bash and the CLI. One
 *  creation attempt per turn, so a decline or an ambiguous failure is final. */
export function sandboxGuide(ask: (params: AskUserParams) => Promise<AskUserAnswer[] | null>, connect = personalBox, active = () => true, progress = silent): HostToolExtension {
  let submitted = false
  return {
    specs: [ASK_USER_SPEC, proposal], handles: name => name === proposal.name,
    async dispatch(call) {
      if (submitted) return errorResponse(call, 'A sandbox creation was already attempted this turn. Do not retry.')
      submitted = true
      const hint = call.arguments.name
      let created = false
      let name = typeof hint === 'string' ? hint : ''
      try {
        const api = await connect()
        const chosen = await chooseName(api, hint, ask, active)
        if (!chosen) return textResponse(call, CANCELLED)
        name = chosen
        const spec = await chooseSpec(api, ask, active)
        const settings = spec ? await chooseSettings(ask, active) : null
        if (!spec || !settings) return textResponse(call, CANCELLED)
        const review = [`Create this sandbox?`, `Name: ${name}`, `Image: ${spec.image.name} · ${resources({ ...spec.image, disk: spec.disk })}`,
          `Auto-suspend: ${autoSuspendLabel(settings.idleSeconds)}`, 'Network: open (outbound internet)',
          'It uses one slot and stays until you delete it.'].join('\n')
        if (!active()) return errorResponse(call, 'Sandbox request is no longer active.')
        // Confirm comes first so it is the default; the user reached this step deliberately.
        const answer = await ask({ questions: [{ header: 'Sandbox', question: review, options: [
          { label: 'Confirm', description: 'Create the sandbox.' }, { label: 'Cancel', description: 'Make no changes.' },
        ] }] })
        if (!active() || answer?.[0]?.answer !== 'Confirm') return textResponse(call, CANCELLED)
        progress.step('sandbox_create')
        const started = Date.now()
        const box = machine(await api('/api/v1/machines', { name, template: spec.image.name, disk: spec.disk, idleSeconds: settings.idleSeconds, network: NETWORK }))
        if (box.name !== name) throw Error('Unexpected machine name. Inspect the sandbox list.')
        created = true
        const summary = `Created ${name} · ${machineSummary(box)} · ${Math.round((Date.now() - started) / 1000)}s`
        progress.note(summary)
        return textResponse(call, `${summary}\n${SANDBOX_SSH_HINT.replaceAll('NAME', name)}`)
      } catch (error) {
        return errorResponse(call, `${created ? `Created ${name}; the machine is retained. ` : ''}${error instanceof Error ? error.message : 'Sandbox request failed.'} Check the list before retrying; do not replay the operation.`)
      }
    },
  }
}
