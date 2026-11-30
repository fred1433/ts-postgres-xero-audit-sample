// One command for the whole audit: `npm test`.
// 1. The merged module (tag v-initial): typecheck and its own unit tests, then the audit suite.
// 2. The fixed module (this checkout): typecheck, unit tests, audit suite.
// It passes only if F1 to F4 fail on v-initial and every audit test passes on the fix (see scripts/judge.mjs).
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, mkdirSync, rmSync } from 'node:fs';

const stop = (message) => {
  console.error('\n' + message + '\n');
  process.exit(1);
};

if (!existsSync('node_modules/.bin/vitest') || !existsSync('node_modules/pg') || !existsSync('node_modules/.bin/tsc')) {
  stop('Dependencies are not installed. Run `npm ci` first, then `npm test`.');
}
process.env.DATABASE_URL ??= 'postgres://postgres:postgres@127.0.0.1:55432/postgres';
const shown = process.env.DATABASE_URL.replace(/\/\/([^:@/]+):[^@]*@/, '//$1:***@');
try {
  const { default: pg } = await import('pg');
  const client = new pg.Client({ connectionString: process.env.DATABASE_URL, connectionTimeoutMillis: 4000 });
  await client.connect();
  await client.end();
} catch (error) {
  stop(`Postgres is not reachable at ${shown} (${error.message || error.code}).\nStart it with \`docker compose up -d\`, or set DATABASE_URL to any Postgres you can write to.`);
}
try {
  execFileSync('git', ['rev-parse', '--verify', '--quiet', 'v-initial^{commit}'], { stdio: 'ignore' });
} catch {
  stop('The tag v-initial is missing. Clone the repository with its tags, or run `git fetch --tags`.');
}

const { judge } = await import('./judge.mjs');
const WT = '.worktrees/v-initial';
mkdirSync('audit/out', { recursive: true });
if (!existsSync(WT)) execFileSync('git', ['worktree', 'add', '--detach', WT, 'v-initial'], { stdio: 'ignore' });

const run = (label, args, env = {}) => {
  const r = spawnSync('npx', args, { env: { ...process.env, ...env }, encoding: 'utf8' });
  console.log(`${r.status === 0 ? 'pass' : 'FAIL'}  ${label}`);
  if (r.status !== 0) console.log((r.stdout + r.stderr).trim().split('\n').slice(-12).map((l) => '      ' + l).join('\n'));
  return r.status === 0;
};
const audit = (label, root) => {
  const file = `audit/out/${label}.json`;
  rmSync(file, { force: true }); // never read a report left by an earlier run
  const r = spawnSync('npx', ['vitest', 'run', 'audit', '--reporter=json', `--outputFile=${file}`], {
    env: { ...process.env, LEDGER_LABEL: label, ...(root ? { LEDGER_ROOT: root } : {}) }, encoding: 'utf8',
  });
  if (!existsSync(file)) {
    console.log(`FAIL  audit suite on ${label}: no report written\n` + (r.stdout + r.stderr).trim().split('\n').slice(-15).map((l) => '      ' + l).join('\n'));
    return undefined;
  }
  return JSON.parse(readFileSync(file, 'utf8'));
};

let ok = true;
ok = run('verifier:  its own checks', ['vitest', 'run', 'scripts']) && ok;
ok = run('v-initial: tsc --strict', ['tsc', '--noEmit', '-p', WT]) && ok;
ok = run('v-initial: its own unit tests', ['vitest', 'run', '--root', WT, 'tests/unit']) && ok;
ok = run('fixed:     tsc --strict', ['tsc', '--noEmit']) && ok;
ok = run('fixed:     unit tests', ['vitest', 'run', 'tests/unit']) && ok;

const verdict = judge(audit('v-initial', WT), audit('v-fixed'));
console.log('\naudit test                                                                 v-initial  fixed');
for (const t of verdict.rows) {
  console.log(`${t.name.slice(0, 74).padEnd(75)} ${t.initial.padEnd(10)} ${t.fixed}${t.expected ? '' : '   <- unexpected'}`);
}
for (const p of verdict.problems) console.log('problem: ' + p);
ok = verdict.ok && ok;
console.log(ok ? '\nAs expected: findings F1 to F4 red on v-initial, all green on the fix.' : '\nUnexpected result, see above.');
process.exit(ok ? 0 : 1);
