import { describe, expect, test } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../../../', import.meta.url))
const selfPath = fileURLToPath(import.meta.url)

interface Step {
  uses?: string
  run?: string
  with?: Record<string, string>
}
interface Job {
  steps: Step[]
}
interface Workflow {
  env?: Record<string, string>
  jobs: Record<string, Job>
}

const ci = Bun.YAML.parse(readFileSync(join(root, '.github/workflows/ci.yml'), 'utf8')) as Workflow
const release = Bun.YAML.parse(readFileSync(join(root, '.github/workflows/release.yml'), 'utf8')) as Workflow

function allSteps(workflow: Workflow): Step[] {
  return Object.values(workflow.jobs).flatMap(job => job.steps)
}

function findNativeContractTests(dir: string, prefix = ''): string[] {
  const found: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      found.push(...findNativeContractTests(full, rel))
    } else if (entry.name.endsWith('.test.ts') && full !== selfPath) {
      const content = readFileSync(full, 'utf8')
      if (content.includes('process.env.EVOT_TEST_NATIVE_CONTRACT')) found.push(rel)
    }
  }
  return found.sort()
}

describe('CI workflow reliability contract', () => {
  test('ci.yml and release.yml pin an explicit Bun version instead of latest', () => {
    for (const [name, workflow] of [['ci.yml', ci], ['release.yml', release]] as const) {
      expect(workflow.env?.BUN_VERSION, `${name} should define env.BUN_VERSION`).toMatch(/^\d+\.\d+\.\d+$/)
      const bunSteps = allSteps(workflow).filter(step => step.uses?.startsWith('oven-sh/setup-bun@'))
      expect(bunSteps.length).toBeGreaterThan(0)
      for (const step of bunSteps) {
        expect(step.with?.['bun-version']).toBe('${{ env.BUN_VERSION }}')
      }
    }
  })

  test('ci.yml uses frozen lockfile installs and validates Linux NAPI builds via build:napi', () => {
    const installSteps = allSteps(ci).filter(step => step.run?.includes('bun install'))
    expect(installSteps.length).toBeGreaterThan(0)
    for (const step of installSteps) {
      expect(step.run).toContain('bun install --frozen-lockfile')
    }

    const linuxBuild = ci.jobs.build!.steps.find(step => step.run?.includes('build:napi'))
    expect(linuxBuild).toBeDefined()
    expect(ci.jobs.build!.steps.some(step => step.run?.includes('npx napi build'))).toBe(false)
  })

  test('every EVOT_TEST_NATIVE_CONTRACT test file is executed by CI', () => {
    const nativeFiles = findNativeContractTests(join(root, 'cli/tests'), 'tests')
    expect(nativeFiles.length).toBeGreaterThan(0)
    const contractStep = ci.jobs['test-cli-macos']!.steps.find(step =>
      step.run?.includes('EVOT_TEST_NATIVE_CONTRACT=1'),
    )
    expect(contractStep?.run).toBeDefined()
    for (const file of nativeFiles) {
      expect(contractStep!.run).toContain(file)
    }
  })
})
