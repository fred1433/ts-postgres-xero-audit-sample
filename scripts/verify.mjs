// One command for the whole audit: `npm test`.
// 1. The merged module (tag v-initial): typecheck and its own unit tests, then the audit suite.
// 2. The fixed module (this checkout): typecheck, unit tests, audit suite.
// It passes only if F1-F3 fail on v-initial and everything passes on the fix.
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, mkdirSync } from 'node:fs';

process.env.DATABASE_URL ??= 'postgres://postgres:postgres@127.0.0.1:55432/postgres';
const WT = '.worktrees/v-initial';
mkdirSync('audit/out', { recursive: true });
if (!existsSync(WT)) execFileSync('git', ['worktree', 'add', '--detach', WT, 'v-initial'], { stdio: 'ignore' });

const run = (label, args, env = {}) => {
  const r = spawnSync('npx', args, { env: { ...process.env, ...env }, encoding: 'utf8' });
  console.log(`${r.status === 0 ? 'pass' : 'FAIL'}  ${label}`);
  return r.status === 0;
};
const audit = (label, root) => {
  const file = `audit/out/${label}.json`;
  spawnSync('npx', ['vitest', 'run', 'audit', '--reporter=json', `--outputFile=${file}`], {
    env: { ...process.env, LEDGER_LABEL: label, ...(root ? { LEDGER_ROOT: root } : {}) }, encoding: 'utf8',
  });
  const report = JSON.parse(readFileSync(file, 'utf8'));
  return report.testResults.flatMap((f) => f.assertionResults.map((t) => ({ name: t.title, status: t.status })));
};

let ok = true;
ok = run('v-initial: tsc --strict', ['tsc', '--noEmit', '-p', WT]) && ok;
ok = run('v-initial: its own unit tests', ['vitest', 'run', '--root', WT, 'tests/unit']) && ok;
ok = run('fixed:     tsc --strict', ['tsc', '--noEmit']) && ok;
ok = run('fixed:     unit tests', ['vitest', 'run', 'tests/unit']) && ok;

const initial = audit('v-initial', WT);
const fixed = audit('v-fixed');
const finding = (n) => /^F\d+:/.test(n);
console.log('\naudit test                                                                 v-initial  fixed');
for (const t of initial) {
  const f = fixed.find((x) => x.name === t.name);
  const expected = finding(t.name) ? t.status === 'failed' && f?.status === 'passed' : t.status === 'passed' && f?.status === 'passed';
  if (!expected) ok = false;
  console.log(`${t.name.slice(0, 74).padEnd(75)} ${t.status.padEnd(10)} ${f?.status ?? 'missing'}${expected ? '' : '   <- unexpected'}`);
}
console.log(ok ? '\nAs expected: findings red on v-initial, all green on the fix.' : '\nUnexpected result, see above.');
process.exit(ok ? 0 : 1);
