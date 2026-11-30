// Checks the verifier itself: a run that skipped the findings, or a file that failed to load, is not a pass.
import { expect, it } from 'vitest';
import { judge } from './judge.mjs';

const file = (name, tests) => ({ name: `/repo/audit/${name}`, status: tests.some(([, s]) => s === 'failed') ? 'failed' : 'passed',
  assertionResults: tests.map(([title, status]) => ({ title, status })) });
const report = (files) => ({ testResults: files });
const complete = (findingStatus) => report([
  file('f.test.ts', ['F1', 'F2', 'F3', 'F4'].map((id) => [`${id}: something holds`, findingStatus])),
  file('r.test.ts', [['control: something else holds', 'passed']]),
]);

it('passes when every finding is red on v-initial and everything is green on the fix', () => {
  expect(judge(complete('failed'), complete('passed')).ok).toBe(true);
});

it('fails when the finding tests did not run at all (for example the harness failed to import)', () => {
  const broken = report([
    { name: '/repo/audit/f.test.ts', status: 'failed', message: 'Error: Cannot find module ./harness.js', assertionResults: [] },
    file('r.test.ts', [['control: something else holds', 'passed']]),
  ]);
  const verdict = judge(broken, broken);
  expect(verdict.ok).toBe(false);
  expect(verdict.problems.join('\n')).toMatch(/did not load/);
  expect(verdict.problems.join('\n')).toMatch(/no F1 test ran/);
});

it('fails when a finding passes on v-initial', () => {
  const initial = complete('failed');
  initial.testResults[0].assertionResults[0].status = 'passed';
  expect(judge(initial, complete('passed')).ok).toBe(false);
});

it('fails when a test exists on one revision only', () => {
  const fixed = complete('passed');
  fixed.testResults[1].assertionResults.push({ title: 'control: extra', status: 'passed' });
  expect(judge(complete('failed'), fixed).ok).toBe(false);
});

it('fails when there is no report', () => {
  expect(judge(undefined, complete('passed')).ok).toBe(false);
});
