import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { aggregateFindings, normalizeFindings } from '../scripts/lib/orchestrate/second-opinion.mjs';
import { initGitRepo, makeTempDir, removeTempDir, runWrapperAsync } from './helpers/agy-harness.mjs';

test('findings on the same file and nearby lines from different reviewers are grouped by wording', () => {
  const result = aggregateFindings([
    { reviewer: 'r1', findings: [
      { file: 'src/a.js', line: 10, severity: 'high', summary: 'Null dereference when config is missing' },
      { file: 'src/b.js', line: 3, severity: 'low', summary: 'Unused import' },
      { file: 'src/a.js', line: 12, severity: 'medium', summary: 'Second issue nearby from the same reviewer' },
    ] },
    { reviewer: 'r2', findings: [
      { file: 'src/a.js', line: 11, severity: 'critical', summary: 'Crash when config missing' },
      { file: 'src/c.js', line: null, severity: 'info', summary: 'Consider a comment' },
    ] },
    { reviewer: 'r3', findings: [
      { file: 'src/b.js', line: null, severity: 'low', summary: 'unused import of fs' },
    ] },
  ]);
  assert.equal(result.similar_findings.length, 2);
  const crash = result.similar_findings[0];
  assert.equal(crash.file, 'src/a.js');
  assert.equal(crash.severity, 'critical');
  assert.deepEqual(crash.severities, ['critical', 'high']);
  assert.deepEqual(crash.reviewers, ['r1', 'r2']);
  assert.deepEqual(result.similar_findings[1].reviewers, ['r1', 'r3']);
  assert.deepEqual(result.severity_conflicts.map((c) => c.file), ['src/a.js']);
  assert.deepEqual(result.single_reviewer.map((c) => [c.file, c.reviewers]), [['src/a.js', ['r1']], ['src/c.js', ['r2']]]);
});

test('reviewer output is normalised and malformed entries are dropped', () => {
  assert.equal(normalizeFindings(null), null);
  assert.equal(normalizeFindings({ issues: [] }), null);
  assert.deepEqual(normalizeFindings({ findings: [
    { file: './src/a.js', line: 4, severity: 'HIGH', summary: 'x' },
    { file: 'b/src/b.js', severity: 'whatever', summary: 'y' },
    { file: 5, severity: 'low', summary: 'bad file' },
    { file: 'c.js', line: -1, severity: 'low', summary: 'negative line' },
  ] }), [
    { file: 'src/a.js', line: 4, severity: 'high', summary: 'x' },
    { file: 'b/src/b.js', line: null, severity: 'info', summary: 'y' },
    { file: 'c.js', line: null, severity: 'low', summary: 'negative line' },
  ]);
});

async function withReviewRepo(fn) {
  const dir = makeTempDir('claude-agy-review-');
  try {
    const repo = path.join(dir, 'repo');
    fs.mkdirSync(repo);
    initGitRepo(repo, { 'app.js': 'export const x = 1;\n' });
    return await fn({ dir, repo, record: path.join(dir, 'record.json') });
  } finally {
    removeTempDir(dir);
  }
}

test('review sends the same diff to every reviewer read-only and reports similar findings', async () => {
  await withReviewRepo(async ({ repo, record }) => {
    fs.appendFileSync(path.join(repo, 'app.js'), 'export const y = x / 0;\n');
    const res = await runWrapperAsync([
      'review', '--diff', 'HEAD', '--cwd', repo, '--reviewers', 'gemini-4-hydrogen-low,gemini-4-carbon-low', '--focus', 'arithmetic', '--compact',
    ], {
      env: {
        CLAUDE_PLUGIN_OPTION_DEFAULT_TRANSPORT: 'acp',
        FAKE_AGY_RECORD_FILE: record,
        FAKE_AGY_RECORD_PROMPT: '1',
        FAKE_AGY_STRUCTURED_JSON: JSON.stringify({ findings: [{ file: 'app.js', line: 2, severity: 'high', summary: 'Division by zero' }] }),
      },
      timeoutMs: 120000,
    });
    assert.equal(res.code, 0, res.stdout + res.stderr);
    assert.equal(res.json.status, 'SUCCESS');
    assert.deepEqual(res.json.reviewers.map((r) => [r.id, r.ok, r.finding_count]), [['gemini-4-hydrogen-low', true, 1], ['gemini-4-carbon-low', true, 1]]);
    assert.equal(res.json.similar_findings.length, 1);
    assert.deepEqual(res.json.similar_findings[0].reviewers, ['gemini-4-hydrogen-low', 'gemini-4-carbon-low']);
    const recorded = JSON.parse(fs.readFileSync(record, 'utf8'));
    assert.equal(recorded.argv[recorded.argv.indexOf('--mode') + 1], 'plan');
    assert.ok(recorded.argv.includes('--json-schema'));
    assert.match(recorded.promptText, /Focus: arithmetic/);
    assert.match(recorded.promptText, /\+export const y = x \/ 0;/);
  });
});

test('review reports a reviewer that returns no findings array', async () => {
  await withReviewRepo(async ({ repo }) => {
    fs.appendFileSync(path.join(repo, 'app.js'), 'export const z = 3;\n');
    const res = await runWrapperAsync(['review', '--diff', 'HEAD', '--cwd', repo, '--compact'], {
      env: { FAKE_AGY_RESPONSE: 'Looks fine to me.' },
      timeoutMs: 60000,
    });
    assert.equal(res.code, 2, res.stdout + res.stderr);
    assert.equal(res.json.status, 'AGY_FAILED');
    assert.equal(res.json.reviewers[0].ok, false);
  });
});

test('review of an unchanged tree reports no changes without starting a run', async () => {
  await withReviewRepo(async ({ repo, record }) => {
    const res = await runWrapperAsync(['review', '--diff', 'HEAD', '--cwd', repo, '--compact'], {
      env: { FAKE_AGY_RECORD_FILE: record },
      timeoutMs: 60000,
    });
    assert.equal(res.code, 0);
    assert.equal(res.json.status, 'NO_CHANGES');
    assert.ok(!fs.existsSync(record));
  });
});

test('review refuses an unsafe base ref and model flags after "--"', async () => {
  await withReviewRepo(async ({ repo }) => {
    const ref = await runWrapperAsync(['review', '--diff', '--output=x', '--cwd', repo, '--compact'], { timeoutMs: 30000 });
    assert.equal(ref.code, 1);
    const transport = await runWrapperAsync(['review', '--diff', 'HEAD', '--cwd', repo, '--', '--transport=acp']);
    assert.equal(transport.code, 1);
    assert.match(transport.json.error, /requires --transport stream-json/);
    const model = await runWrapperAsync(['review', '--diff', 'HEAD', '--cwd', repo, '--compact', '--', '--model', 'x'], { timeoutMs: 30000 });
    assert.equal(model.code, 1);
    assert.match(model.json.error, /--reviewers/);
  });
});

test('review reports binary-only changes and lists omissions alongside reviewable edits', async () => {
  await withReviewRepo(async ({ repo, record }) => {
    fs.writeFileSync(path.join(repo, 'logo.bin'), Buffer.from([0, 1, 2]));
    const review = () => runWrapperAsync(['review', '--diff', 'HEAD', '--cwd', repo], {
      env: { FAKE_AGY_RECORD_FILE: record, FAKE_AGY_STRUCTURED_JSON: '{"findings":[]}' },
    });
    const only = await review();
    assert.equal(only.code, 2);
    assert.equal(only.json.status, 'NO_REVIEWABLE_CHANGES');
    assert.deepEqual(only.json.skipped_files, [{ path: 'logo.bin', reason: 'binary' }]);
    assert.ok(only.json.warnings.length);
    assert.ok(!fs.existsSync(record));

    fs.appendFileSync(path.join(repo, 'app.js'), '// edit\n');
    const mixed = await review();
    assert.equal(mixed.code, 0, mixed.stdout);
    assert.deepEqual(mixed.json.skipped_files, only.json.skipped_files);
    assert.equal(mixed.json.reviewers.length, 1);
  });
});

test('line zero is unknown and unrelated nearby findings stay independent', () => {
  for (const line of [0, 31]) {
    const findings = (summary, n) => normalizeFindings({ findings: [{ file: 'a.js', line: n, summary }] });
    const a = findings('Invoice rounding', line);
    if (!line) assert.equal(a[0].line, null);
    const result = aggregateFindings([{ reviewer: 'a', findings: a }, { reviewer: 'b', findings: findings('Guest handling', line && line + 1) }]);
    assert.equal(result.similar_findings.length, 0);
  }
});

test('similar summaries cannot bridge distinct reports or differently cased paths', () => {
  const row = (reviewer, file, summary) => ({ reviewer, findings: [{ file, summary, line: 1, severity: 'low' }] });
  const result = aggregateFindings([
    row('one', 'A.js', 'invoice rounding'),
    row('two', 'A.js', 'invoice rounding customer address'),
    row('three', 'A.js', 'customer address'),
    row('four', 'a.js', 'invoice rounding'),
  ]);
  assert.deepEqual(result.similar_findings.map(g => g.reviewers), [['one', 'two']]);
  assert.equal(result.single_reviewer.length, 2);
});

test('similarity preserves contrary evidence, Unicode and real a/ and b/ directories', () => {
  const paths = new Set(['a/index.ts', 'b/index.ts', 'index.ts', 'src/i.ts']);
  const row = (reviewer, file, summary) => ({ reviewer, findings: normalizeFindings({ findings: [{ file, summary, line: 11 }] }, paths) });
  const result = aggregateFindings([
    row('a', 'a/index.ts', 'Round invoice total up'),
    row('b', 'b/index.ts', 'Round invoice total down'),
    row('a', 'src/i.ts', 'Apply tax before discount'),
    row('b', 'b/src/i.ts', 'Apply tax after discount'),
    row('a', 'index.ts', 'Ошибка обработки скидки'),
    row('b', 'index.ts', 'Ошибка обработки скидки'),
  ]);
  assert.deepEqual(result.agreements, []);
  assert.equal(result.similar_findings.length, 2);
  assert.deepEqual(result.single_reviewer.map(g => g.file), ['a/index.ts', 'b/index.ts']);
  assert.deepEqual(result.similar_findings.find(g => g.file === 'src/i.ts').summaries.map(s => s.summary),
    ['Apply tax before discount', 'Apply tax after discount']);
});
