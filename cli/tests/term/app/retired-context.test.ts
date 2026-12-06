import { expect, test } from 'bun:test'
import { formatLogPaths, logAnalysisPrompt } from '../../../src/term/command-handlers.js'

test('/log still reports screen and renderer logs without retired side-model traces', () => {
  expect(formatLogPaths(null)).toBeNull()
  expect(formatLogPaths('/tmp/s.screen.log', '/tmp/renderer', 'render summary'))
    .toBe('  Log: /tmp/s.screen.log\n  Renderer run: /tmp/renderer\nrender summary')
  const prompt = logAnalysisPrompt('/tmp/s.screen.log')
  expect(prompt).toContain('Screen log file to analyze:\n/tmp/s.screen.log')
  expect(prompt).toContain('Do not modify any files')
  expect(prompt).not.toContain('judge-trace')
})
