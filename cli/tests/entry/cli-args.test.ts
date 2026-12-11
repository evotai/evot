import { describe, test, expect } from 'bun:test'
import { parseArgs, applyCliOpts, argvForRestart } from '../../src/cli.js'

describe('parseArgs', () => {
  test('-f / --file collects files', async () => {
    const opts = await parseArgs(['-p', 'hello', '-f', 'a.ts', '--file', 'b.ts'])
    expect(opts.command).toBe('prompt')
    expect(opts.files).toEqual(['a.ts', 'b.ts'])
  })

  test('--host takes over once, never again through restart argv', async () => {
    expect(await parseArgs(['--host','--resume','sid'])).toMatchObject({host:true, resume:'sid'})
    expect(argvForRestart(['--host','--port','8083'],null)).toEqual(['--port','8083'])
    expect(argvForRestart(['--resume','old','--host'],'sid')).toEqual(['--resume','sid'])
  })

  test('-r is short alias for --resume', async () => {
    const opts = await parseArgs(['-p', 'hello', '-r', 'my-session'])
    expect(opts.resume).toBe('my-session')
  })

  test('--resume still works', async () => {
    const opts = await parseArgs(['-p', 'hello', '--resume', 'sid-123'])
    expect(opts.resume).toBe('sid-123')
  })

  test('-c / --continue resumes the latest session', async () => {
    const shortOpts = await parseArgs(['-p', 'hello', '-c'])
    const longOpts = await parseArgs(['-p', 'hello', '--continue'])
    expect(shortOpts.continueLatest).toBe(true)
    expect(longOpts.continueLatest).toBe(true)
  })

  test('files defaults to empty array', async () => {
    const opts = await parseArgs(['-p', 'hello'])
    expect(opts.files).toEqual([])
    expect(opts.skillNames).toEqual([])
  })

  test('acp parses its tool policy and ephemeral flag', async () => {
    const defaults = await parseArgs(['acp'])
    expect(defaults.command).toBe('acp')
    expect(defaults.acpTools).toBe('full')
    expect(defaults.ephemeral).toBe(false)
    expect(defaults.acpPermission).toBe('ask')

    const opts = await parseArgs(['acp', '--tools', 'none', '--permission', 'allow', '--ephemeral', '--model', 'test:alpha'])
    expect(opts.acpPermission).toBe('allow')
    expect(opts.command).toBe('acp')
    expect(opts.acpTools).toBe('none')
    expect(opts.ephemeral).toBe(true)
    expect(opts.model).toBe('test:alpha')
  })

  test('--skill selects skills by name', async () => {
    const opts = await parseArgs(['-p', 'hello', '--skill', 'review', '--skill', 'custom'])
    expect(opts.skillNames).toEqual(['review', 'custom'])
  })

  test('one-shot skill filtering does not affect interactive TUI', async () => {
    const selected: string[][] = []
    const addedDirs: string[][] = []
    const agent = {
      setLimits() {},
      appendSystemPrompt() {},
      addSkillsDirs(dirs: string[]) { addedDirs.push(dirs) },
      setSkillNames(names: string[]) { selected.push(names) },
    }

    const replOpts = await parseArgs(['--skill', 'review', '--skills', '/repl/skills'])
    applyCliOpts(agent as any, replOpts)
    expect(selected).toEqual([])
    expect(addedDirs).toEqual([['/repl/skills']])

    const promptOpts = await parseArgs(['-p', 'hello', '--skill', 'review', '--skills', '/prompt/skills'])
    applyCliOpts(agent as any, promptOpts)
    expect(selected).toEqual([['review']])
    expect(addedDirs).toEqual([['/repl/skills'], ['/prompt/skills']])

    const noSkillPrompt = await parseArgs(['-p', 'hello'])
    applyCliOpts(agent as any, noSkillPrompt)
    expect(selected).toEqual([['review'], []])
  })

  test('--model and --thinking-level are independent startup overrides', async () => {
    const both = await parseArgs(['-p', 'hi', '--model', 'anthropic:claude-opus-4-8', '--thinking-level', 'high'])
    expect(both.model).toBe('anthropic:claude-opus-4-8')
    expect(both.thinkingLevel).toBe('high')

    const levelOnly = await parseArgs(['--resume', 'sid', '--thinking-level', 'max'])
    expect(levelOnly.model).toBeUndefined()
    expect(levelOnly.thinkingLevel).toBe('max')
    expect(levelOnly.resume).toBe('sid')

    expect((await parseArgs([])).thinkingLevel).toBeUndefined()
  })

  test('-p -f -r together', async () => {
    const opts = await parseArgs(['-p', 'review', '-f', 'src/cli.ts', '-f', 'src/prompt.ts', '-r', 'task-1'])
    expect(opts.command).toBe('prompt')
    expect(opts.prompt).toBe('review')
    expect(opts.files).toEqual(['src/cli.ts', 'src/prompt.ts'])
    expect(opts.resume).toBe('task-1')
  })

  test('login and logout accept an optional subscription target', async () => {
    const bare = await parseArgs(['login'])
    expect(bare.command).toBe('login')
    expect(bare.loginTarget).toBeUndefined()
    expect(await parseArgs(['login', 'google-ai-ultra'])).toMatchObject({ command: 'login', loginTarget: 'google-ai-ultra' })
    expect(await parseArgs(['logout', 'google-ai-ultra'])).toMatchObject({ command: 'logout', loginTarget: 'google-ai-ultra' })
    const withFlag = await parseArgs(['login', '--env-file', 'custom.env'])
    expect(withFlag).toMatchObject({ command: 'login', envFile: 'custom.env' })
    expect(withFlag.loginTarget).toBeUndefined()
  })
})

describe('argvForRestart', () => {
  test('pins the live session and drops continue/resume flags', () => {
    expect(argvForRestart([], 'sess-1')).toEqual(['--resume', 'sess-1'])
    expect(argvForRestart(['-c'], 'sess-1')).toEqual(['--resume', 'sess-1'])
    expect(argvForRestart(['--continue', '--env-file', 'evot.env'], 'sess-1'))
      .toEqual(['--env-file', 'evot.env', '--resume', 'sess-1'])
    expect(argvForRestart(['-r', 'old', '--port', '8082'], 'sess-1'))
      .toEqual(['--port', '8082', '--resume', 'sess-1'])
    expect(argvForRestart(['--resume', 'old'], 'sess-1')).toEqual(['--resume', 'sess-1'])
  })

  test('a pinned session replaces the startup selection flags', () => {
    // The session's saved selection includes any /model or effort change made
    // since startup; re-sending the flags would override it.
    expect(argvForRestart(['--model', 'grok-4.6', '--thinking-level', 'high', '--port', '8082'], 'sess-1'))
      .toEqual(['--port', '8082', '--resume', 'sess-1'])
  })

  test('keeps unrelated flags and omits resume when there is no session', () => {
    expect(argvForRestart(['--env-file', 'evot.env', '--model', 'grok-4.6', '--thinking-level', 'low'], null))
      .toEqual(['--env-file', 'evot.env', '--model', 'grok-4.6', '--thinking-level', 'low'])
    expect(argvForRestart(['-c', '--env-file', 'evot.env'], null))
      .toEqual(['--env-file', 'evot.env'])
  })
})
