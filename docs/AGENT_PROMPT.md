# Prompt given to the coding agent

The module in this PR was written by an AI coding agent in one unattended run (2026-11-30, about 3 minutes), from SPEC.md and the prompt below. It was committed exactly as the agent left it, before any review.

```
Implement SPEC.md in this repository in one pass, as a pull-request-ready change.

- Write the module under src/, the schema in sql/schema.sql, and unit tests under tests/unit/.
- Dependencies are already installed (pg, typescript, vitest); do not add packages and do not edit SPEC.md.
- A Postgres server for your tests is at DATABASE_URL=postgres://postgres@127.0.0.1:55433/ledger_unit (empty database, you own it).
- Before finishing, run `npm run typecheck` and `DATABASE_URL=postgres://postgres@127.0.0.1:55433/ledger_unit npm run test:unit` and make both pass.
- Do not run git commands. End with a short summary of what you built.
```
