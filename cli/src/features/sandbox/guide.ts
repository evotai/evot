import stripAnsi from 'strip-ansi'
import { ASK_USER_SPEC, errorResponse, textResponse, type AskUserParams, type AskUserAnswer, type HostToolExtension } from '../host-tools.js'
import { personalBox } from './client.js'
import { findMachine, machine, resources, validName } from './machines.js'
import { chooseSpec } from './specs.js'
import { sandboxSsh } from './ssh.js'

const proposal = {
  name: 'sandbox_propose', label: 'Review sandbox request',
  description: 'For an explicit personal sandbox request: propose a new persistent machine, optionally with a first SSH check, or a command on an existing named machine. The host shows the exact proposal and waits for user confirmation. Never replay a failed or declined operation.',
  parameters_schema: { type: 'object', additionalProperties: false, properties: {
    target: { type: 'string', enum: ['new', 'existing'] }, name: { type: 'string' },
    command: { type: 'string', description: 'Optional remote shell command; required for an existing machine.' },
  }, required: ['target', 'name'] },
}

/** A turn-scoped proposal, like a task change. Only the host can confirm it. */
export function sandboxGuide(ask: (params: AskUserParams) => Promise<AskUserAnswer[] | null>, connect = personalBox, ssh = sandboxSsh, active = () => true): HostToolExtension {
  let submitted = false
  return {
    specs: [ASK_USER_SPEC, proposal], handles: name => name === proposal.name,
    async dispatch(call) {
      const { name, target, command } = call.arguments
      if (submitted) return errorResponse(call, 'A proposal was already submitted this turn. Do not retry.')
      if (!validName(name) || (target !== 'new' && target !== 'existing') ||
        (command !== undefined && (typeof command !== 'string' || !command.trim() || Buffer.byteLength(command) > 8192 || /[\p{Cc}\p{Cf}\u2028\u2029]/u.test(command))) ||
        (target === 'existing' && !command)) return errorResponse(call, 'Invalid sandbox name, target or single-line command.')
      submitted = true
      let created = false
      try {
        const api = await connect()
        const existing = target === 'existing' ? await findMachine(api, name) : null
        const spec = existing ? null : await chooseSpec(api, ask, active)
        if (!existing && !spec) return textResponse(call, 'Cancelled. Nothing created or executed.')
        const review = spec ? `Create ${name} · ${spec.image.name} · ${resources({ ...spec.image, disk: spec.disk })}? It uses one slot and will be retained.` : `Use existing sandbox ${name}.`
        if (!active()) return errorResponse(call, 'Sandbox request is no longer active.')
        const answer = await ask({ questions: [{ header: 'Sandbox', question: review + (command ? `\nRun over SSH: ${command}` : ''), options: [
          { label: 'Cancel', description: 'Make no changes.' }, { label: 'Confirm', description: 'Proceed with this proposal.' },
        ] }] })
        if (!active() || answer?.[0]?.answer !== 'Confirm') return textResponse(call, 'Cancelled. Nothing created or executed.')
        const box = spec ? machine(await api('/api/machines', { name, template: spec.image.name, disk: spec.disk })) : existing
        if (!box) throw Error('No sandbox selected.')
        if (box.name !== name) throw Error('Unexpected machine name. Inspect the sandbox list.')
        created = !existing
        if (typeof command !== 'string') return textResponse(call, `Created ${name} · ${box.state}.`)
        if (!active()) throw Error('Request interrupted before SSH execution.')
        const { output, code } = await ssh(api, box.id, command)
        const safe = stripAnsi(output).replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, '')
        const result = `${created ? 'Created and retained' : 'Sandbox'} ${name} · SSH exit ${code}\n${safe.slice(-16_384)}`
        return code === 0 ? textResponse(call, result) : errorResponse(call, result)
      } catch (error) {
        return errorResponse(call, `${created ? `Created ${name}; the machine is retained. ` : ''}${error instanceof Error ? error.message : 'Sandbox request failed.'} Check the list before retrying; do not replay the operation.`)
      }
    },
  }
}
