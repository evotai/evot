import { describe, expect, test } from 'bun:test'
import { handleSlashCommand, type CommandContext, type SlashAction } from '../../../src/term/app/composer/slash-commands.js'
import { createInitialState } from '../../../src/term/app/run/state.js'

function notice(action: SlashAction): Extract<SlashAction, { kind: 'notice' }> {
  if (action.kind !== 'notice') throw new Error(`expected notice, got ${action.kind}`)
  return action
}

describe('term commands', () => {
  const mkCtx = (): CommandContext => ({
    agent: {
      model: 'claude-3-5-sonnet',
      setProvider(spec: string) { this.model = spec },
      configInfo: () => ({ provider: 'p1' }),
    },
    appState: createInitialState('claude-3-5-sonnet', '/tmp'),
    configInfo: {
      provider: 'p1',
      protocol: 'openai', envPath: '', hasApiKey: true, baseUrl: null, thinkingLevel: '',
      availableModels: [
        { provider: 'p1', model: 'shared', spec: 'p1:shared' },
        { provider: 'p2', model: 'shared', spec: 'p2:shared' },
      ],
    },
  })

  test('/help opens overlay', () => {
    expect(handleSlashCommand('/help', mkCtx())).toEqual({ kind: 'overlay', overlay: { kind: 'help' } })
  })

  test('/plan is rejected without changing conversation state', () => {
    const ctx = mkCtx()
    const result = handleSlashCommand('/plan', ctx)
    expect(result.kind).toBe('notice')
    expect(notice(result).appState).toBeUndefined()
    expect(notice(result).lines[0]?.text).toContain('Unknown command: /plan')
  })

  test('/model updates model and reports its resolved provider', () => {
    const ctx = mkCtx()
    ctx.agent.configInfo = () => ({ provider: 'p2' })
    const result = handleSlashCommand('/model p2:shared', ctx)
    expect(ctx.agent.model).toBe('p2:shared')
    expect(notice(result).appState?.model).toBe('p2:shared')
    expect(notice(result).lines[0]?.text).toContain('p2:shared@p2')
  })

  test('/model uses strict provider switching for a configured model', () => {
    const ctx = mkCtx()
    let selected = ''
    ctx.agent.setProvider = (spec: string) => { selected = spec; ctx.agent.model = 'shared' }
    ctx.agent.configInfo = () => ({ provider: 'p2' })

    handleSlashCommand('/model p2:shared', ctx)

    expect(selected).toBe('p2:shared')
  })

  test('/model n distinguishes the same model from different providers', () => {
    const ctx = mkCtx()
    ctx.agent.model = 'shared'
    ctx.appState = createInitialState('shared', '/tmp')
    const result = handleSlashCommand('/model n', ctx)
    expect(ctx.agent.model).toBe('p2:shared')
    expect(notice(result).appState?.model).toBe('shared')
    expect(notice(result).lines[0]?.text).toContain('shared@p2')
  })

  test('/model without arg returns empty result for selector', () => {
    expect(handleSlashCommand('/model', mkCtx())).toEqual({ kind: 'deferred' })
  })

  test('/new starts an unbound session that persists on first prompt', () => {
    expect(handleSlashCommand('/new', mkCtx())).toEqual({ kind: 'new_session' })
  })

  test('/clear only clears local context', () => {
    expect(handleSlashCommand('/clear', mkCtx())).toEqual({ kind: 'clear_context' })
  })

  test('/exit exits the REPL', () => {
    expect(handleSlashCommand('/exit', mkCtx())).toEqual({ kind: 'exit' })
  })

  test('/restart is safe by default; now and cancel are explicit, anything else shows usage', () => {
    expect(handleSlashCommand('/restart', mkCtx())).toEqual({ kind: 'restart', mode: 'safe' })
    expect(handleSlashCommand('/restart now', mkCtx())).toEqual({ kind: 'restart', mode: 'now' })
    expect(handleSlashCommand('/restart cancel', mkCtx())).toEqual({ kind: 'restart', mode: 'cancel' })
    expect(notice(handleSlashCommand('/restart later', mkCtx())).lines[0]?.text).toContain('Usage: /restart [now | cancel]')
  })

  test('/compact defers to the async app command path', () => {
    expect(handleSlashCommand('/compact preserve decisions', mkCtx())).toEqual({ kind: 'deferred' })
  })

  test('/resume defers to async handler', () => {
    // /resume is handled asynchronously in handleSlashInput
    expect(handleSlashCommand('/resume abc', mkCtx())).toEqual({ kind: 'deferred' })
  })

  test('/resume with no arg returns empty result for selector', () => {
    expect(handleSlashCommand('/resume', mkCtx())).toEqual({ kind: 'deferred' })
  })

  test('/login defers to the async app command path', () => {
    expect(handleSlashCommand('/login', mkCtx())).toEqual({ kind: 'deferred' })
  })

  test('/logout defers to the async app command path', () => {
    expect(handleSlashCommand('/logout', mkCtx())).toEqual({ kind: 'deferred' })
  })

  test('removed /history command returns unknown-command message', () => {
    expect(notice(handleSlashCommand('/history', mkCtx())).lines[0]?.text).toContain('Unknown command: /history')
  })

  test('unknown command returns system message', () => {
    expect(notice(handleSlashCommand('/wat', mkCtx())).lines[0]?.text).toContain('Unknown command')
  })
})
