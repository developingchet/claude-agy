import { expect, test } from 'claude-code/testing'

import { seedState } from './fixtures'

const PRESENTATION = { isFullscreen: false, columns: 120 }

const STATS = {
  ok: true,
  status: 'SUCCESS',
  exit_code: 0,
  window: { since: '2026-11-30T12:00:00.000Z', until: '2026-12-07T12:00:00.000Z', label: '7d' },
  journal: { entries_read: 3, truncated: false, journaled: true },
  total: 3,
  succeeded: 2,
  failed: 1,
  running: 0,
  by_status: { SUCCESS: 2, TIMEOUT: 1 },
  by_exit_code: { 0: 2, 12: 1 },
  by_provider: { agy: 2, codex: 1 },
  by_model: { flash: 2, '(default)': 1 },
  by_mode: { auto: 2, 'read-only': 1 },
  by_transport: { 'stream-json': 3 },
  duration_ms: { count: 3, median: 3000, p95: 9000, max: 9000 },
  tokens: { runs_with_usage: 1, input_tokens: 1200, output_tokens: 300, total_tokens: 1500 },
  policy: { runs_with_policy_data: 0, permission_denials: 0, policy_violations: 0, denied_actions: 0 },
  recent_failures: [
    { run_id: 'r2', conversation_id: 'conv-2', status: 'TIMEOUT', exit_code: 12, provider: 'codex', model: null, started_at: '2026-12-07T10:00:00.000Z', duration_ms: 9000, error: 'Timed out' },
  ],
}

test('/agy-stats runs the wrapper\'s stats and reports it as text', async ($, on) => {
  seedState(on, {})
  const calls: string[][] = []
  on('process.run', (_$, e) => {
    calls.push([...e.argv])
    return { value: { exitCode: 0, stdout: JSON.stringify(STATS), stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })

  const answer = await $.command.run({ command: 'agy-stats', args: '--since 7d', origin: { kind: 'composer' }, presentation: PRESENTATION })
  expect(calls).toHaveLength(1)
  expect(calls[0]?.slice(2)).toEqual(['stats', '--since', '7d'])
  const lines = (answer.text ?? '').split('\n')
  expect(lines[0]).toBe('AGY stats (last 7d): 3 runs, 2 succeeded, 1 failed')
  expect(lines).toContain('Duration: median 3.0s, p95 9.0s, max 9.0s (3 finished runs)')
  expect(lines).toContain('Tokens: in 1,200, out 300, total 1,500 (1 run recorded usage)')
  expect(lines).toContain('Policy: denials and violations not recorded in the journal for these runs.')
  expect(lines).toContain('- conv-2 [TIMEOUT] (exit 12, codex, 9.0s, 2026-12-07 10:00) - Timed out')
})

test('/agy-stats --json passes the summary through', async ($, on) => {
  seedState(on, {})
  on('process.run', () => ({ value: { exitCode: 0, stdout: JSON.stringify(STATS), stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }))
  const answer = await $.command.run({ command: 'agy-stats', args: '--json', origin: { kind: 'composer' }, presentation: PRESENTATION })
  expect(JSON.parse(answer.text ?? '{}').by_provider).toEqual({ agy: 2, codex: 1 })
})
