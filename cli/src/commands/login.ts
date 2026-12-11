import { exec } from 'node:child_process'
import { createInterface } from 'node:readline'

import {
  authBegin,
  authPoll,
  oauthLoginCancel,
  oauthLoginStart,
  oauthLoginSubmitUrl,
  oauthLoginWait,
  oauthLogout,
  oauthStatus,
} from '../native/index.js'
import { DEFAULT_SERVER, defaultDeps, loginDeniedMessage, runDeviceLogin, type LoginOutcome } from './login-flow.js'

export { DEFAULT_SERVER }

export const GOOGLE_AI_ULTRA_PROVIDER = 'google-ai-ultra'

export function isOAuthProviderTarget(target: string | undefined): target is typeof GOOGLE_AI_ULTRA_PROVIDER {
  return target?.trim().toLowerCase() === GOOGLE_AI_ULTRA_PROVIDER
}

export async function runLogin(target?: string): Promise<boolean> {
  const normalized = target?.trim().toLowerCase()
  if (normalized && normalized !== 'evot') {
    if (isOAuthProviderTarget(normalized)) {
      return runOAuthLogin(normalized)
    }
    console.error(`  ✗ unknown login target: ${target} (supported: evot, ${GOOGLE_AI_ULTRA_PROVIDER})`)
    return false
  }

  console.log('\nevot login\n')
  const fingerprint = await deviceFingerprint()

  try {
    const { outcome } = await runDeviceLogin(
      { ...defaultDeps, begin: authBegin, poll: authPoll },
      DEFAULT_SERVER,
      fingerprint,
      (url) => {
        openLoginBrowser(url)
        console.log(`Open this URL in your browser to log in:\n\n  ${url}\n`)
      },
    )
    report(outcome)
    return outcome.status === 'success'
  } catch (err) {
    console.error(`  ✗ cannot reach evot server (${DEFAULT_SERVER})`)
    console.error(`    ${err instanceof Error ? err.message : err}`)
    process.exit(1)
  }
}

async function runOAuthLogin(provider: string): Promise<boolean> {
  console.log(`\nevot login ${provider}\n`)
  let sessionId: string | null = null
  let rl: ReturnType<typeof createInterface> | null = null
  const onSigint = () => {
    if (sessionId) void oauthLoginCancel(sessionId)
    rl?.close()
  }
  process.once('SIGINT', onSigint)

  try {
    const started = await oauthLoginStart(provider)
    sessionId = started.session_id
    openLoginBrowser(started.auth_url)
    console.log(`Open this URL in your browser to sign in to ${started.provider_name}:\n\n  ${started.auth_url}\n`)
    if (started.notice) {
      const link = started.notice_url ? ` (${started.notice_url})` : ''
      console.log(`  ${started.notice}${link}\n`)
    }

    if (process.stdin.isTTY) {
      rl = createInterface({ input: process.stdin, output: process.stdout })
      rl.question(
        'If your browser is on another machine, paste the final redirect URL here:\n> ',
        (answer) => {
          const trimmed = answer.trim()
          if (trimmed && sessionId) {
            void oauthLoginSubmitUrl(sessionId, trimmed)
          }
        },
      )
    }

    const result = await oauthLoginWait(started.session_id)
    rl?.close()
    const suffix = result.email ? ` (${result.email})` : ''
    console.log(`\n  ✓ ${result.label}${suffix}`)
    return true
  } catch (err) {
    rl?.close()
    if (sessionId) await oauthLoginCancel(sessionId).catch(() => {})
    console.error(`  ✗ ${err instanceof Error ? err.message : err}`)
    return false
  } finally {
    process.off('SIGINT', onSigint)
  }
}

function report(outcome: LoginOutcome): void {
  switch (outcome.status) {
    case 'success':
      console.log(`  ✓ logged in as ${outcome.user.name} <${outcome.user.email}>`)
      if (outcome.syncError) console.warn(`  ⚠ model sync failed: ${outcome.syncError}`)
      break
    case 'denied':
      console.error(`  ✗ ${loginDeniedMessage(outcome)}`)
      break
    case 'timeout':
      console.error('  ✗ login timed out, try again')
      break
  }
}

export async function runLogout(target?: string): Promise<void> {
  const normalized = target?.trim().toLowerCase()
  if (normalized && normalized !== 'evot') {
    if (!isOAuthProviderTarget(normalized)) {
      console.error(`  ✗ unknown logout target: ${target} (supported: evot, ${GOOGLE_AI_ULTRA_PROVIDER})`)
      process.exitCode = 1
      return
    }
    const removed = await oauthLogout(normalized)
    if (removed) {
      console.log(`  ✓ logged out of ${normalized}`)
    } else {
      console.log(`  not signed in to ${normalized}`)
    }
    return
  }
  const { authLogout } = await import('../native/index.js')
  await authLogout()
  console.log('  ✓ logged out')
}

export async function runWhoami(): Promise<number> {
  const { authWhoami } = await import('../native/index.js')
  const user = await authWhoami()
  const subscriptions = oauthStatus()
  if (!user && subscriptions.length === 0) {
    console.log('  not logged in (run `evot login` or `/login`, or configure a provider with an API key)')
    return 1
  }
  if (user) {
    console.log(`  ${user.name} <${user.email}> (${user.id})`)
  }
  for (const sub of subscriptions) {
    const account = sub.email ? ` (${sub.email})` : ''
    console.log(`  ${sub.label} [${sub.provider}]${account}`)
  }
  return 0
}

export async function deviceFingerprint(): Promise<string> {
  const { createHash } = await import('node:crypto')
  const os = await import('node:os')
  return createHash('sha256')
    .update(`${os.hostname()}:${os.platform()}:${os.arch()}:${os.userInfo().username}`)
    .digest('hex')
    .slice(0, 32)
}

export function openLoginBrowser(url: string): void {
  const cmd = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'start ""' : 'xdg-open'
  exec(`${cmd} "${url}"`, () => {})
}
