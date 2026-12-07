// Shared state and props for the plugin tests run by `claude plugin test`.

import type { On } from 'claude-code'

export const PLUGIN = 'agy'
export const PANE_ID = 'agy-run-transcript'

export const RUNNING = {
  agentId: 'agent-run-1',
  role: 'worker',
  subagentType: 'agy:worker',
  toolUseId: 'toolu_running',
  status: 'running',
  phase: 'tool',
  mode: 'auto',
  model: 'gemini-test',
  steps: 2,
  activeTool: 'run_command',
  transcript: ['[AGY step 1] read_file (DONE)', '[AGY step 2] run_command (ACTIVE): npm test'],
  startedAt: 1000,
  updatedAt: 2000,
}

export const FINISHED = {
  agentId: 'agent-done-1',
  role: 'reviewer',
  subagentType: 'agy:reviewer',
  toolUseId: 'toolu_done',
  status: 'done',
  phase: 'done',
  mode: 'read-only',
  model: null,
  steps: 1,
  activeTool: null,
  transcript: [],
  startedAt: 500,
  updatedAt: 1500,
}

export type StateWrites = Map<string, unknown>

/**
 * Answers the plugin's `$.state` from a map seeded with `initial`, keyed by
 * state key, and records every write in it.
 */
export function seedState(on: On, initial: Record<string, unknown>): StateWrites {
  const values: StateWrites = new Map(Object.entries(initial))
  let version = 1
  on('state.get', (_$, e) => ({ value: { value: values.get(e.key), version } }))
  on('state.set', (_$, e) => {
    values.set(e.key, e.value)
    version += 1
    return { value: { isSet: true, version } }
  })
  return values
}

export const PANE_PROPS = {
  title: 'AGY run',
  isFocused: false,
  bodyColumns: 100,
  placement: 'dock',
  scroll: { offset: 0, bodyRows: 30 },
  view: {},
} as const

export function toolUseProps(toolUseId: string) {
  return {
    tool_use_id: toolUseId,
    tool: 'Agent',
    input: { subagent_type: 'agy:worker', prompt: 'fix the failing test' },
    isRunning: true,
    isErrored: false,
    isInterrupted: false,
  }
}
