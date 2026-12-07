import { expect, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'

import { FINISHED, PANE_ID, RUNNING, seedState } from './fixtures'

const PRESENTATION = { isFullscreen: false, columns: 120 }

// The plugin answers its commands only for the person's own origins (the
// prompt, the bridge, the SDK), so each run names where it came from.
function runAsPerson($: Engine, command: string, args: string) {
  return $.command.run({ command, args, origin: { kind: 'composer' }, presentation: PRESENTATION })
}

test('a command from a non-owner origin is refused', async ($, on) => {
  seedState(on, {})
  const answer = await $.command.run({
    command: 'agy-status',
    args: '',
    origin: { kind: 'task-notification' },
    presentation: PRESENTATION,
  })
  expect(answer.text).toBe('Refused /agy-status from non-owner origin "task-notification".')
})

test('/agy-status reports no runs before any delegation', async ($, on) => {
  seedState(on, {})
  const answer = await runAsPerson($, 'agy-status', '')
  expect(answer.text).toBe('AGY Mod runs: no tracked runs in this session.')
})

test('/agy-status lists tracked runs, most recently updated first', async ($, on) => {
  seedState(on, { runs: { [RUNNING.agentId]: RUNNING, [FINISHED.agentId]: FINISHED } })
  const answer = await runAsPerson($, 'agy-status', '')
  const lines = (answer.text ?? '').split('\n')
  expect(lines[0]).toBe('AGY Mod runs (2):')
  expect(lines[1]).toStartWith(`- ${RUNNING.agentId} [`)
  expect(lines[1]).toContain('running')
  expect(lines[2]).toStartWith(`- ${FINISHED.agentId} [`)
})

test('/agy-status answers unknown actions with its usage line', async ($, on) => {
  seedState(on, {})
  const answer = await runAsPerson($, 'agy-status', 'everything now')
  expect(answer.text).toStartWith('Usage: /agy-status')
})

test('/agy-pane opens the run pane and clears the hidden flag', async ($, on) => {
  const state = seedState(on, { pane_hidden: true })
  const opened: unknown[] = []
  on('ui.open', (_$, e) => {
    opened.push({ id: e.id, title: e.title })
    return { value: { isPlaced: true } }
  })

  const answer = await runAsPerson($, 'agy-pane', '')
  expect(answer.text).toBe('AGY run pane opened.')
  expect(opened).toEqual([{ id: PANE_ID, title: 'AGY run' }])
  expect(state.get('pane_hidden')).toBe(false)
})

test('/agy-pane reports a pane no surface places', async ($, on) => {
  seedState(on, {})
  on('ui.open', () => ({ value: { isPlaced: false, reason: 'terminal too narrow' } }))
  const answer = await runAsPerson($, 'agy-pane', 'open')
  expect(answer.text).toBe('AGY run pane is open but not drawn: terminal too narrow.')
})

test('/agy-pane off closes the pane and keeps it closed for later runs', async ($, on) => {
  const state = seedState(on, {})
  const closed: string[] = []
  on('ui.close', (_$, e) => {
    closed.push(e.id)
    return { value: undefined }
  })

  const answer = await runAsPerson($, 'agy-pane', 'off')
  expect(answer.text).toStartWith('AGY run pane closed.')
  expect(closed).toEqual([PANE_ID])
  expect(state.get('pane_hidden')).toBe(true)
})

test('/agy-pane answers other arguments with its usage line and opens nothing', async ($, on) => {
  seedState(on, {})
  const opened: string[] = []
  on('ui.open', (_$, e) => {
    opened.push(e.id)
    return { value: { isPlaced: true } }
  })
  const answer = await runAsPerson($, 'agy-pane', 'sideways')
  expect(answer.text).toStartWith('Usage: /agy-pane')
  expect(opened).toEqual([])
})
