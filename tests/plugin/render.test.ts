import { expect, test } from 'claude-code/testing'

import { FINISHED, PANE_ID, PANE_PROPS, PLUGIN, RUNNING, seedState, toolUseProps } from './fixtures'

const SURFACES = ['terminal', 'desktop'] as const

test('the run pane shows each tracked run with its transcript', async ($, on) => {
  seedState(on, { runs: { [RUNNING.agentId]: RUNNING, [FINISHED.agentId]: FINISHED } })

  for (const surface of SURFACES) {
    const ui = await $.ui.mount({ plugin: PLUGIN, surface, component: 'Pane', requestId: PANE_ID, props: PANE_PROPS })
    const headers = await ui.findAll({ type: 'Text', text: /^AGY / })
    expect(headers.map((row) => row.text)).toEqual([
      'AGY worker [gemini-test] - running - run_command',
      'AGY reviewer - done',
    ])
    expect(await ui.find({ type: 'Text', text: '[AGY step 2] run_command (ACTIVE): npm test' })).toBeDefined()
    await ui.unmount()
  }
})

test('the run pane says so when no run is tracked', async ($, on) => {
  seedState(on, {})
  const ui = await $.ui.mount({ plugin: PLUGIN, surface: 'terminal', component: 'Pane', requestId: PANE_ID, props: PANE_PROPS })
  expect((await ui.find({ type: 'Text' }))?.text).toBe('No tracked AGY runs.')
  await ui.unmount()
})

test('a pane the plugin does not own is left to the engine', async ($, on) => {
  seedState(on, { runs: { [RUNNING.agentId]: RUNNING } })
  const ui = await $.ui.mount({ plugin: PLUGIN, surface: 'desktop', component: 'Pane', requestId: 'another-pane', props: PANE_PROPS })
  expect(await ui.find({ type: 'Text', text: /^AGY / })).toBeUndefined()
  expect(await ui.keepsBeneath()).toBe(true)
  await ui.unmount()
})

test('an AGY Agent tool row carries the run badge under the engine row', async ($, on) => {
  seedState(on, { runs: { [RUNNING.agentId]: RUNNING } })

  for (const surface of SURFACES) {
    const ui = await $.ui.mount({
      plugin: PLUGIN,
      surface,
      component: 'ToolUse',
      requestId: RUNNING.toolUseId,
      props: toolUseProps(RUNNING.toolUseId),
    })
    const badge = await ui.find({ type: 'Text', text: /^AGY worker/ })
    expect(badge?.text).toBe('AGY worker | auto | gemini-test | 2 steps | running run_command')
    expect(await ui.keepsBeneath()).toBe(true)
    await ui.unmount()
  }
})

test('an Agent tool row with no tracked AGY run is drawn unchanged', async ($, on) => {
  seedState(on, { runs: { [RUNNING.agentId]: RUNNING } })
  const ui = await $.ui.mount({
    plugin: PLUGIN,
    surface: 'terminal',
    component: 'ToolUse',
    requestId: 'toolu_other',
    props: toolUseProps('toolu_other'),
  })
  expect(await ui.find({ type: 'Text', text: /^AGY / })).toBeUndefined()
  expect(await ui.keepsBeneath()).toBe(true)
  await ui.unmount()
})
