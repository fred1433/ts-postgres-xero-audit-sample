# ts-postgres-xero-audit-sample

A worked example of a money-and-stock audit on a small TypeScript and Postgres module that talks to Xero.

- **The module** (`src/`, `sql/`) was written by Codex (Codex CLI 0.170.0) in one unattended run of about 3 minutes, from [`SPEC.md`](SPEC.md) and the prompt in [`docs/AGENT_PROMPT.md`](docs/AGENT_PROMPT.md), merged as [PR 1](../../pull/1) and tagged `v-initial`. Audited commit: `36bc6d6`. It never changes.
- **The audit** ([`docs/AUDIT_REPORT.md`](docs/AUDIT_REPORT.md)) reviews that merged change, done by a person with an AI coding assistant. Four findings (F1 to F4); each has tests in `audit/` that fail on `v-initial`. Suspicions that were examined and turned out wrong are kept, with the test that passes.
- **The fix** is tagged `v-fixed`. The same audit tests run on both tags.
- **Xero is simulated** (`sim/xero-sim.ts`). Each rule the simulator enforces is quoted from Xero's public developer documentation in [`sim/SOURCES.md`](sim/SOURCES.md), or marked as a simplification. Passing against the simulator is not validation against real Xero. All transactions are synthetic.

## Run it

```sh
npm ci
docker compose up -d     # Postgres 16 on 127.0.0.1:55432
npm test
```

`npm test` checks that dependencies and Postgres are there (and says what to run if not), checks out `v-initial` into `.worktrees/`, runs `tsc --strict` and the module's own unit tests on both versions, then runs the audit suite on both and prints a table. It exits 0 only if every F1 to F4 test fails on `v-initial`, every audit test passes on the fix, the same tests ran on both, and no test file failed to load (`scripts/judge.mjs`, itself tested in `scripts/judge.test.mjs`).

Any Postgres works: set `DATABASE_URL` instead of starting Docker.

Single suites: `npm run test:audit` (audit on the working tree), `npm run test:unit`, `npm run typecheck`. To point the audit at another checkout: `LEDGER_ROOT=path/to/checkout npm run test:audit`.

## Layout

| Path | What |
|---|---|
| `src/`, `sql/schema.sql`, `tests/unit/` | the module and its own tests |
| `sim/` | simulated Xero Accounting API subset and its sources |
| `audit/f*.test.ts` | findings, red on `v-initial` |
| `audit/r*.test.ts` | suspicions examined and refuted |
| `audit/sim-conformance.test.ts` | one check per documented rule the simulator follows |
| `audit/x1-inventory-snapshot.test.ts` | the day-one reconciliation queries (stock against an external inventory snapshot, ledger payments against Xero), run on synthetic rows (assumed schema) |
| `scripts/verify.mjs`, `scripts/judge.mjs` | the one-command check and the rule it applies |
| `audit/out/` | traces written by the tests (ignored by git) |
