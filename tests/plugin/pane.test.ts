import { expect, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'

import { FINISHED, PANE_ID, PANE_PROPS, PLUGIN, RUNNING, seedState } from './fixtures'

const SURFACES = ['terminal', 'desktop'] as const

const CANCELABLE = { ...RUNNING, cancelFile: '/tmp/agy-cancel-agent-run-1.flag', agyPid: null }

const RESUMABLE = {
  ...FINISHED,
  agentId: 'agent-resume-1',
  status: 'error',
  exitCode: 15,
  provider: 'agy',
  conversationId: 'conv-resume-1',
  model: 'gemini-test',
  durationMs: 9100,
  detail: {
    status: 'PERMISSION_DENIED',
    error: 'A write the client policy refused stopped the run.',
    usage: { input_tokens: 1200, output_tokens: 345 },
    budget: null,
    warnings: ['NOT REVERTED: 1 change(s) refused by the client policy remain in place'],
    moreWarnings: 0,
    deniedActions: [],
    moreDeniedActions: 0,
    policyDecisions: [{ tool: 'Read', target: 'README.md', decision: 'allow', source: 'rule', rule: 'Read(*)' }],
    moreDecisions: 0,
    policyViolations: [{ tool: 'write_file', access: 'write', target: 'secrets/.env', decision: 'deny', reason: 'refused write', reverted: false }],
    moreViolations: 0,
    changedFiles: { added: [], modified: ['src/app.js', 'secrets/.env'], deleted: [], total: 2, skipped: false, error: null },
    diff: '--- a/src/app.js\n+++ b/src/app.js\n@@ -1,2 +1,2 @@\n const a = 1;\n-const b = 2;\n+const b = 3;',
    diffFiles: 1,
    diffOmitted: 1,
    diffTruncated: false,
  },
}

function mountPane($: Engine, surface: 'terminal' | 'desktop', props: { bodyColumns?: number; placement?: 'dock' | 'inline' | 'widget' | 'full' } = {}) {
  return $.ui.mount({ plugin: PLUGIN, surface, component: 'Pane', requestId: PANE_ID, props: { ...PANE_PROPS, ...props } })
}

test('each run offers its actions: details, cancel while it runs, resume once it finished', async ($, on) => {
  seedState(on, { runs: { [CANCELABLE.agentId]: CANCELABLE, [RESUMABLE.agentId]: RESUMABLE } })

  for (const surface of SURFACES) {
    const ui = await mountPane($, surface)
    const keys = (await ui.findAll({ type: 'Button' })).map((button) => button.key)
    expect(keys).toEqual([
      `agy-details:${CANCELABLE.agentId}`,
      `agy-cancel:${CANCELABLE.agentId}`,
      `agy-details:${RESUMABLE.agentId}`,
      `agy-resume:${RESUMABLE.agentId}`,
    ])
    expect((await ui.find({ type: 'Text', text: /9\.1s/ }))?.text).toBe('1 step | 9.1s | tokens in 1,200 | out 345 | total 1,545 | exit 15')
    await ui.unmount()
  }
})

test('cancel writes the run\'s cancel file and marks the run', async ($, on) => {
  const state = seedState(on, { runs: { [CANCELABLE.agentId]: CANCELABLE } })
  const writes: { path: string; text: string }[] = []
  on('fs.write', (_$, e) => {
    writes.push({ path: e.path, text: e.text })
    return { value: undefined }
  })
  on('ui.toast', () => ({ value: undefined }))

  const ui = await mountPane($, 'terminal')
  await ui.press({ key: `agy-cancel:${CANCELABLE.agentId}` })
  expect(writes).toHaveLength(1)
  expect(writes[0]?.path).toEndWith('agy-cancel-agent-run-1.flag')
  expect(writes[0]?.text).toBe('aborted\n')
  const runs = state.get('runs') as Record<string, { cancelRequestedAt?: number }>
  expect(typeof runs[CANCELABLE.agentId]?.cancelRequestedAt).toBe('number')
  await ui.unmount()
})

test('resume puts the continuation line in the prompt box', async ($, on) => {
  seedState(on, { runs: { [RESUMABLE.agentId]: RESUMABLE } })
  const fills: string[] = []
  on('prompt.read', () => ({ value: { text: '', cursor: 0 } }))
  on('prompt.fill', (_$, e) => {
    fills.push(e.text)
    return { isFilled: true }
  })
  on('ui.toast', () => ({ value: undefined }))

  const ui = await mountPane($, 'desktop')
  await ui.press({ key: `agy-resume:${RESUMABLE.agentId}` })
  expect(fills).toHaveLength(1)
  expect(fills[0]).toStartWith('Continue AGY conversation conv-resume-1 with the agy:reviewer subagent')
  expect(fills[0]).toContain('"AGY resume: conv-resume-1"')
  await ui.unmount()
})

test('details show quota, policy and the diff, and back returns to every run', async ($, on) => {
  const state = seedState(on, { runs: { [RESUMABLE.agentId]: RESUMABLE, [CANCELABLE.agentId]: CANCELABLE } })

  for (const surface of SURFACES) {
    state.set('pane_selected', null)
    const ui = await mountPane($, surface)
    await ui.press({ key: `agy-details:${RESUMABLE.agentId}` })
    expect(state.get('pane_selected')).toBe(RESUMABLE.agentId)
    await ui.redraw()
    expect(await ui.find({ type: 'Button', key: 'agy-back' })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: 'tokens: in 1,200 | out 345 | total 1,545' })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: 'deny write: secrets/.env - refused write' })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: '1 file(s) left out: a policy refused them' })).toBeDefined()
    const code = await ui.find({ type: 'Code' })
    expect(code?.props.format).toBe('diff')
    expect(String(code?.props.source)).toContain('+const b = 3;')

    await ui.press({ key: 'agy-back' })
    expect(state.get('pane_selected')).toBe(null)
    await ui.redraw()
    expect(await ui.find({ type: 'Button', key: 'agy-back' })).toBeUndefined()
    expect((await ui.findAll({ type: 'Text', text: /^AGY / })).length).toBe(2)
    await ui.unmount()
  }
})

test('a narrow pane stacks its buttons and a widget shows headers alone', async ($, on) => {
  seedState(on, { runs: { [CANCELABLE.agentId]: CANCELABLE } })

  const narrow = await mountPane($, 'terminal', { bodyColumns: 40 })
  const row = (await narrow.findAll({ type: 'Box' })).find((box) => box.children.some((child) => (child as { type?: string }).type === 'Button'))
  expect(row?.props.flexDirection).toBe('column')
  for (const text of await narrow.findAll({ type: 'Text' })) {
    expect(text.text.length).toBeLessThanOrEqual(39)
  }
  await narrow.unmount()

  const widget = await mountPane($, 'desktop', { placement: 'widget' })
  expect(await widget.findAll({ type: 'Button' })).toHaveLength(0)
  expect((await widget.find({ type: 'Text' }))?.text).toBe('AGY worker [gemini-test] - running - run_command')
  await widget.unmount()
})
