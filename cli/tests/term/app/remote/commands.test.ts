import { expect, test } from 'bun:test'
import { phoneCommandHints, phoneCommands, phoneSubmission } from '../../../../src/term/app/remote/commands.js'
import { commandChoices, phoneLocalCommand, phoneShortcut, sharedChoices } from '../../../../src/features/remote/phone-commands.js'
import { remoteSessionSwitchCommand } from '../../../../src/features/remote/local-commands.js'
import { completeSlashCommand, getGhostHint } from '../../../../src/commands/completion.js'
import { promptInput } from '../../../../src/commands/skill/invocation.js'
import { argumentCompletion } from '../../../../src/term/app/composer/command-arguments.js'
import type { RemoteSlashHints } from '../../../../src/features/remote/protocol.js'
import legacy from '../../../fixtures/contracts/remote-commands-legacy.json'

const skills = [{ name: 'harden', dir: '/private/fixture', command: {
  description: 'Check the plan', usage: '/harden [changes | <target>]', arguments: ['changes', '<target>'],
} }, { name: 'unregistered', dir: '/private/other' }]
const commands = phoneCommands(skills)
const hints: RemoteSlashHints = {catalog: phoneCommandHints(skills), forked: false, inventory: {
  models: [{label:'Model Alpha',value:'local:model-a'}, {label:'Beta',value:'local:beta'}],
  sessions: [{label:'Previous work',value:'01234567-aabb-4ccc-9dde-0123456789ab'}],
}}

test('the new phone reads the historical runnable catalog, and the current writer preserves its exact shape', () => {
  expect(commandChoices('/', legacy).items.map(o => o.label)).toEqual(['/help', '/resume', '/sessions', '/new', '/model'])
  expect(phoneShortcut('/SE', legacy)).toEqual({kind:'sessions',args:''})
  expect(JSON.parse(JSON.stringify(phoneCommands([])))).toStrictEqual(legacy)
})

test('legacy menus use the selected host’s runnable catalog, never skill paths or local-only actions', () => {
  expect(commandChoices('/', commands).items.map(o => o.label)).toEqual(['/help', '/resume', '/sessions', '/new', '/model', '/harden'])
  expect(JSON.stringify(commands)).not.toMatch(/private|unregistered|\/remote/)
  expect(commandChoices('/H', commands).items.map(o => o.value)).toEqual(['/help '])
  expect(commandChoices('/HA', commands).items).toEqual([{ label: '/harden', detail: 'Check the plan', value: '/harden ' }])
  expect(commandChoices('/ha ', commands)).toEqual({ hint: '/harden [changes | <target>]', items: [{ label: 'changes', value: '/harden changes ' }] })
  expect(commandChoices('/harden CH', commands).items[0]?.value).toBe('/harden changes ')
  for (const input of ['/harden <t', '/harden xx', '/tmp/file', 'fix /ha']) expect(commandChoices(input, commands).items).toEqual([])
  expect(commandChoices('/', undefined).items).toEqual([]) // older TUI
  expect(commandChoices('/ha', phoneCommands([])).items).toEqual([]) // different window
})

test('Remote and TUI agree on hints and edits, including /share, hidden commands, and fork context', () => {
  for (const forked of [true, false]) {
    for (const text of ['/', '/s', '/SHA', '/share', '/share ', '/sha pu', '/share t', '/share pr', '/share o', '/share l',
      '/share x', '/share private abcd', '/env l', '/rest', '/remote dev', '/qui', '/ha', '/ha c', '/harden <t', '/opt/path']) {
      const result = sharedChoices(text, text.length, {...hints,forked})
      const tui = completeSlashCommand(text, skills)
      expect(result.hint, text).toBe(getGhostHint(text,text.length,{forked},skills))
      expect(result.replacement, text).toBe(tui?.replacement ?? null)
      if (tui) expect(result.start, text).toBe(tui.wordStart)
    }
    const bare = sharedChoices('/',1,{...hints,forked}).items.map(item => item.label)
    expect(bare.includes('/back')).toBe(forked)
    expect(bare).toContain('/share')
    expect(bare).not.toContain('/restart')
  }
  expect(sharedChoices('/share ',7,hints).items.map(item => item.label)).toEqual(['public','team','private','off','list'])
  expect(sharedChoices('/share pu abcd',9,hints)).toMatchObject({start:7,end:9,replacement:'public ',hint:''})
  expect(sharedChoices('/ha',3,{...hints,catalog:phoneCommandHints([])}).items).toEqual([])
  expect(JSON.stringify(hints.catalog)).not.toMatch(/\/private\/fixture|unregistered/)
})

test('model and session arguments use the same values, order and edit ranges as the TUI', () => {
  for (const text of ['/model', '/model ALP', '/model missing', '/sessions ', '/sessions 0123']) {
    const tui = argumentCompletion(text,text.length,hints.inventory)
    const phone = sharedChoices(text,text.length,hints)
    expect(tui).not.toBeNull()
    expect(phone.items.map(({label,value}) => [label,value])).toEqual(tui?.items.map(({label,value}) => [label,value]))
    expect([phone.start,phone.end]).toEqual([tui?.start,tui?.end])
    expect(phone.note).toBe(tui?.note)
    expect(phone.hint).toBe(getGhostHint(text,text.length,{forked:false},skills))
  }
  expect(sharedChoices('/sessions find last run',23,hints).items).toEqual([])
  expect(sharedChoices('/model local:model-a',20,hints).items.map(item => item.value)).toEqual(['local:model-a'])
})

test('legacy model argument completion uses only the observed inventory and keeps the full route', () => {
  const models = [{spec:'local:model-a',label:'Model Alpha'}, {spec:'local:beta',label:'Beta'}]
  expect(commandChoices('/m ALP',commands,models).items.map(i => i.value)).toEqual(['/model local:model-a '])
  expect(commandChoices('/model OLD',commands,models).items).toEqual([])
})

test('phone shortcuts open native surfaces, while prose and skills remain agent turns', () => {
  for (const [text, kind, args] of [['/H', 'help', ''], ['/m demo', 'model', 'demo'], ['/n', 'new', ''],
    ['/sessions', 'sessions', ''], ['/r "abc"', 'sessions', 'abc'], ['/resume --all', 'sessions', '']]) {
    expect(phoneShortcut(text!, commands)).toEqual({ kind, args })
    expect(phoneShortcut(text!, commands, hints)).toEqual({ kind, args })
  }
  for (const text of ['/resume find yesterday’s change', '/ha', '/remote approve 12345678', '/s', '/share public', '/rest', 'hi']) {
    expect(phoneShortcut(text, commands)).toBeNull()
    expect(phoneShortcut(text, commands, hints)).toBeNull()
  }
  expect(phoneShortcut('/new', undefined)).toBeNull()
})

test('host rechecks each submission using TUI expansion; unlisted actions cannot bypass admission', () => {
  for (const steer of [false, true]) for (const photos of [false, true]) {
    expect(phoneSubmission('/ha xx', skills, steer, photos)).toEqual({kind:'prompt',text:promptInput('/ha xx', skills)})
    expect(phoneSubmission('/opt/project', skills, steer, photos)).toEqual({kind:'prompt',text:'/opt/project'})
    for (const cmd of ['/remote approve 12345678', '/env get X --reveal', '/env get --reveal X', '/env get X --REVEAL', '/env get X --reveal=1', '/login', '/logout', '/exit', '/quit', '/task', '/task daily check', '/compute', '/compute list', '/s', '/unknown'])
      expect(() => phoneSubmission(cmd, skills, steer, photos)).toThrow()
  }
  expect(() => phoneSubmission('/harden xx', [], false, false)).toThrow('Unknown')
  expect(phoneSubmission('/r find my last test', skills, false, false)).toEqual({kind:'prompt',text:'/sessions find my last test'})
  expect(() => phoneSubmission('/sessions find it', skills, false, true)).toThrow('text only')
  expect(() => phoneSubmission('/r find it', skills, true, false)).toThrow('finish')
})

test('Remote accepts text-only share commands for the current session, never import or arbitrary targets', () => {
  for (const mode of ['team', 'private', 'off', 'public']) {
    const text = `/SHAR ${mode.toUpperCase()}`
    expect(phoneLocalCommand(text, hints)).toBe('/share')
    expect(phoneSubmission(text, skills, false, false)).toEqual({kind:'share',mode})
    expect(() => phoneSubmission(text, skills, true, false)).toThrow('finish')
    expect(() => phoneSubmission(text, skills, false, true)).toThrow('text only')
  }
  expect(phoneLocalCommand('/s', hints)).toBeNull()
  expect(phoneLocalCommand('/share project', undefined)).toBe('/share')
  for (const text of ['/share', '/share list']) {
    expect(phoneSubmission(text, skills, false, false)).toEqual({kind:'share',mode:'usage'})
  }
  for (const arg of ['team 01234567','public --all','cloud','links','https://example.test/team/abcdefghijklmnopqrstuv']) {
    expect(() => phoneSubmission(`/share ${arg}`, skills, false, false)).toThrow('Usage on Remote:')
  }
})

test('Remote supports /log, diagnostic, session and utility slash commands while keeping TUI-only boundaries', () => {
  expect(phoneLocalCommand('/VERS', hints)).toBe('/version')
  expect(phoneSubmission('/version', skills, false, false)).toEqual({kind:'version'})
  expect(() => phoneSubmission('/version --anything', skills, false, false)).toThrow('Usage: /version')
  expect(() => phoneSubmission('/version', skills, false, true)).toThrow('text only')
  expect(() => phoneSubmission('/version', skills, true, false)).toThrow('finish')

  const allowed: [string, string, string, boolean][] = [
    ['/log', '/log', '/log', false],
    ['/log shot', '/log', '/log shot', false],
    ['/LOG why did tool fail', '/log', '/log why did tool fail', false],
    ['/done', '/done', '/done', false],
    ['/_mem', '/_mem', '/_mem', false],
    ['/compa keep diff', '/compact', '/compact keep diff', false],
    ['/clear', '/clear', '/clear', false],
    ['/fork branch-a', '/fork', '/fork branch-a', true],
    ['/back 2', '/back', '/back 2', true],
    ['/loop 5m watch build', '/loop', '/loop 5m watch build', false],
    ['/loop status', '/loop', '/loop status', false],
    ['/loop stop', '/loop', '/loop stop', false],
    ['/clip', '/clip', '/clip', false],
    ['/clip all', '/clip', '/clip all', false],
    ['/update', '/update', '/update', true],
    ['/restart', '/restart', '/restart', false],
    ['/restart cancel', '/restart', '/restart cancel', false],
    ['/skill list', '/skill', '/skill list', true],
    ['/privacy 7', '/privacy', '/privacy 7', true],
    ['/env list', '/env', '/env list', true],
    ['/env get API_KEY', '/env', '/env get API_KEY', true],
    ['/compute add gpu box', '/compute', '/compute add gpu box', false],
    ['/compute cancel', '/compute', '/compute cancel', false],
  ]
  for (const [input, name, canonical, foreground] of allowed) {
    expect(phoneLocalCommand(input, hints), input).toBe(name)
    expect(phoneSubmission(input, skills, false, false), input).toEqual({ kind: 'slash', text: canonical, foreground })
    expect(() => phoneSubmission(input, skills, true, false), input).toThrow('finish')
    expect(() => phoneSubmission(input, skills, false, true), input).toThrow('text only')
  }

  // Argument validation for strict local commands
  for (const [input, message] of [
    ['/_mem extra', 'Usage: /_mem'],
    ['/done now', 'Usage: /done'],
    ['/clear all', 'Usage: /clear'],
    ['/update --force', 'Usage: /update'],
    ['/restart later', 'Usage: /restart [now | cancel]'],
    ['/env get KEY --reveal', 'only available in the TUI'],
    ['/compute', 'browse machines'],
    ['/compute list', 'browse machines'],
  ] as const) {
    expect(() => phoneSubmission(input, skills, false, false), input).toThrow(message)
  }

  // TUI-only commands stay unavailable on Remote
  for (const text of ['/login', '/logout', '/exit', '/quit', '/remote', '/remote approve 12345678', '/task', '/task list']) {
    expect(phoneLocalCommand(text, hints), text).toBeNull()
    expect(() => phoneSubmission(text, skills, false, false), text).toThrow('not available on Remote')
  }

  // Session-switching commands are identified so the phone rebinds cleanly
  for (const name of ['/clear', '/fork', '/back']) expect(remoteSessionSwitchCommand(name)).toBe(true)
  for (const name of ['/log', '/done', '/version', '/share', '/compact', null]) expect(remoteSessionSwitchCommand(name)).toBe(false)
})
