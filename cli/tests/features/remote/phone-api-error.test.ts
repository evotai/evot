import { expect, test } from 'bun:test'
import { apiError, closeFailureMessage } from '../../../src/features/remote/phone-api-error.js'

test('a gateway HTML page never covers the directory or claims that close succeeded', async () => {
  const html = '<!DOCTYPE html><html><title>502: Bad gateway</title></html>'
  for (const [status, type] of [[502,'text/html'], [403,'text/html'], [409,'text/plain']] as const) {
    const error = await apiError(new Response(html, {status, headers:{'content-type':type}}))
    expect(error.status).toBe(status)
    expect(error.message).toContain(`HTTP ${status}`)
    expect(closeFailureMessage(error)).not.toContain('<')
  }
  expect(closeFailureMessage({status:502})).toContain("Couldn't confirm whether the window closed (HTTP 502)")
  expect(closeFailureMessage(new TypeError('Connection lost'))).toContain('Check the session list')
})

test('a short refusal from evot still explains how to fix the problem', async () => {
  const reason = 'This window has an unsent draft.'
  const error = await apiError(new Response(reason, {status:409}))
  expect(error.status).toBe(409)
  expect(closeFailureMessage(error)).toBe(reason)
})
