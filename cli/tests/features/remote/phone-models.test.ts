import { expect, test } from 'bun:test'
import { displayedModel, selectModelFeedback } from '../../../src/features/remote/phone-models.js'

const options = [
  { spec: 'cloud:neon', label: 'gemini-4-neon', group: 'Cloud', levels: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high', warning: '' },
  { spec: 'cloud:carbon', label: 'gemini-4-carbon', group: 'Cloud', levels: ['low', 'medium', 'high'], defaultEffort: 'medium', warning: '' },
  { spec: 'local:plain', label: 'plain-model', group: 'Local', levels: [], warning: '' },
]

test('displayedModel shows active selection at idle and queued target with its own effort ladder mid-run', () => {
  expect(displayedModel({ active: 'cloud:neon', effort: 'high', pending: null, revision: 'r1', options })).toMatchObject({
    spec: 'cloud:neon',
    label: 'gemini-4-neon',
    levels: ['low', 'medium', 'high', 'xhigh'],
    effort: 'high',
  })

  // Mid-run switch without explicit effort adopts the target model's ladder and default effort.
  expect(displayedModel({
    active: 'cloud:neon',
    effort: 'xhigh',
    pending: { spec: 'cloud:carbon' },
    revision: 'r2',
    options,
  })).toMatchObject({
    spec: 'cloud:carbon',
    label: 'gemini-4-carbon',
    levels: ['low', 'medium', 'high'],
    effort: 'medium',
  })

  // Adjusting effort on the queued target shows that explicit tier.
  expect(displayedModel({
    active: 'cloud:neon',
    effort: 'xhigh',
    pending: { spec: 'cloud:carbon', effort: 'high' },
    revision: 'r3',
    options,
  })).toMatchObject({
    spec: 'cloud:carbon',
    effort: 'high',
  })

  // Switching mid-run to a model without reasoning hides effort instead of carrying the old one.
  expect(displayedModel({
    active: 'cloud:neon',
    effort: 'high',
    pending: { spec: 'local:plain' },
    revision: 'r4',
    options,
  })).toMatchObject({
    spec: 'local:plain',
    levels: [],
    effort: '',
  })
})

test('selectModelFeedback distinguishes mid-run handoff, live effort change, and idle switch', () => {
  const busy = { input: 'steer', models: { active: 'cloud:neon', pending: null } }
  expect(selectModelFeedback({ spec: 'cloud:carbon' }, busy)).toEqual(['Switching model…', 'Model queued · next request.'])
  expect(selectModelFeedback({ spec: 'cloud:neon', effort: 'xhigh' }, busy)).toEqual(['Updating thinking level…', 'Thinking level updated.'])
  expect(selectModelFeedback({ spec: 'cloud:carbon', effort: 'high' }, { input: 'steer', models: { active: 'cloud:neon', pending: { spec: 'cloud:carbon' } } }))
    .toEqual(['Switching model…', 'Model queued · next request.'])
  expect(selectModelFeedback({ spec: 'cloud:carbon' }, { input: 'send', models: { active: 'cloud:neon', pending: null } }))
    .toEqual(['Applying selection…', 'Model updated.'])
})
