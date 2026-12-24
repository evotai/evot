#!/usr/bin/env bun
/**
 * evot CLI — TypeScript entry point.
 */

import { createAgent, parseArgs } from './cli.js'
// Before anything slow: records which binary this process started from, so a
// later install can be told apart from the image that is running.
import './update/running-build.js'

async function main() {
  const rawArgs = process.argv.slice(2)
  const opts = await parseArgs(rawArgs)
  if (opts.command === 'tool') {
    const { runSkillTool } = await import('./commands/skill/tools.js')
    process.exitCode = await runSkillTool(opts.tool ?? [])
    return
  }

  // Load outside best-effort catches: a failed first import must terminate
  // launch, not leave a partial module for createAgent to reuse.
  const { version } = await import('./native/index.js')

  // Apply a background-staged download before any interactive path comes up.
  // A verified archive is already on disk, so this is a local copy-and-swap —
  // the whole point of staging was to keep it off the network. Interactive
  // commands only: `/update` manages its own lifecycle, and one-shot paths
  // (whoami, logout) must not pay for it.
  //
  // The swap only changes files. This process already mapped the old compiled
  // bundle and its native binding, so it hands over to the new executable via
  // execve instead of continuing — otherwise install bookkeeping says v(new)
  // while the session runs v(old).
  if (opts.command === 'repl' || opts.command === 'login' || opts.command === 'prompt') {
    try {
      const { applyStagedOnStartup, execIntoInstalledUpdate } = await import('./update/index.js')
      const applied = await applyStagedOnStartup(version())
      if (applied) execIntoInstalledUpdate(applied)
    } catch { /* never block launch on update bookkeeping */ }
  }

  // Present when a re-exec just handed this process the new version. Reported
  // here, by the process that is genuinely running it.
  try {
    const { takeAppliedUpdate, reportAppliedUpdate } = await import('./update/index.js')
    const applied = takeAppliedUpdate()
    if (applied) reportAppliedUpdate(applied, opts.command)
  } catch { /* never block launch on update bookkeeping */ }

  // One-shot commands get their catalog check here. The REPL owns its own as a
  // periodic background job, so a session left open stays current too.
  if (opts.command === 'login' || opts.command === 'prompt') {
    try {
      const { startOfficialSkillMaintenance, startCompanionMaintenance } = await import('./commands/skill/index.js')
      void startOfficialSkillMaintenance().catch(() => { /* never block launch on skill sync */ })
      void startCompanionMaintenance().catch(() => { /* never block launch on companion sync */ })
    } catch { /* never block launch on skill sync bookkeeping */ }
  }

  switch (opts.command) {
    case 'serve': {
      const { startServer } = await import('./native/index.js')
      await startServer({ port: opts.port, model: opts.model, thinkingLevel: opts.thinkingLevel, envFile: opts.envFile })
      break
    }

    case 'acp': {
      // Stdout belongs to the protocol from here on; nothing else may print.
      const { runAcp } = await import('./native/index.js')
      await runAcp({ model: opts.model, thinkingLevel: opts.thinkingLevel, envFile: opts.envFile, tools: opts.acpTools, permission: opts.acpPermission, ephemeral: opts.ephemeral })
      process.exit(0)
    }

    case 'prompt': {
      const { runPrompt } = await import('./headless/prompt.js')
      await runPrompt(opts)
      break
    }

    case 'login': {
      const { runLogin } = await import('./commands/login.js')
      const loggedIn = await runLogin()
      // Login completed → drop straight into the REPL so the user lands in
      // the product instead of back at the shell. Failures exit inside runLogin.
      if (!loggedIn) { process.exitCode = 1; break }
      const agent = await createAgent(opts)
      const { startRepl } = await import('./term/repl.js')
      await startRepl({
        agent,
        resumeSessionId: opts.resume,
        continueLatest: opts.continueLatest,
        forkFrom: opts.fork,
        startupSelection: { model: opts.model, thinkingLevel: opts.thinkingLevel },
        serverPort: opts.port,
        host: opts.host,
        envFile: opts.envFile,
      })
      break
    }

    case 'logout': {
      const { runLogout } = await import('./commands/login.js')
      await runLogout()
      break
    }

    case 'whoami': {
      const { runWhoami } = await import('./commands/login.js')
      process.exitCode = await runWhoami()
      break
    }

    case 'restart': {
      const { runRestartCommand } = await import('./features/restart/client.js')
      process.exitCode = await runRestartCommand(opts.restart ?? { list: false, cancel: false })
      break
    }

    case 'update': {
      const { runUpdate } = await import('./update/index.js')
      console.log('  checking for updates...')
      // The installer runs in its own process group so cancellation can reach
      // curl/tar; Ctrl+C on this CLI must therefore be forwarded explicitly, or
      // the swap would continue after the user believes it stopped.
      const cancel = new AbortController()
      const onInterrupt = () => cancel.abort()
      process.once('SIGINT', onInterrupt)
      const meter = process.stderr.isTTY
      const result = await runUpdate(version(), {
        signal: cancel.signal,
        // curl's meter arrives as \r-separated frames; on a terminal redraw one
        // line instead of logging every frame.
        onProgress: line => process.stderr.write(meter ? `\r\x1b[2K  ${line}` : `  ${line}\n`),
      })
      process.off('SIGINT', onInterrupt)
      if (meter) process.stderr.write('\n')
      if (cancel.signal.aborted) {
        console.error('  ✗ update cancelled')
        process.exit(130)
      }
      switch (result.kind) {
        case 'up_to_date':
          console.log(
            result.staleReason
              ? `  ✓ evot is up to date, per the last successful check (${result.staleReason}).`
              : '  ✓ evot is up to date.',
          )
          // Only present alongside a stale answer, where the route explains it.
          if (result.proxy) console.log(`    ${result.proxy}`)
          break
        case 'updated': {
          console.log(`  ✓ updated ${result.from} → ${result.to}`)
          if (result.notes && result.notes.length > 0) {
            console.log('')
            console.log(`  What's new in ${result.to}:`)
            for (const note of result.notes) {
              console.log(`    • ${note}`)
            }
          }
          break
        }
        case 'error': console.error(`  ✗ ${result.message}`)
          if (result.proxy) console.error(`    ${result.proxy}`)
          process.exit(1)
      }
      break
    }

    case 'repl':
    default: {
      const agent = await createAgent(opts)
      const { startRepl } = await import('./term/repl.js')
      await startRepl({
        agent,
        resumeSessionId: opts.resume,
        continueLatest: opts.continueLatest,
        forkFrom: opts.fork,
        startupSelection: { model: opts.model, thinkingLevel: opts.thinkingLevel },
        serverPort: opts.port,
        host: opts.host,
        envFile: opts.envFile,
      })
      break
    }
  }
}

main().catch((err: any) => {
  console.error(`Failed to initialize: ${err?.message ?? err}`)
  process.exit(1)
})
