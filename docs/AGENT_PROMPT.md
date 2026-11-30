# Prompt given to the coding agent

The module in this PR was written by Codex: Codex CLI 0.170.0 (`codex exec`), model `gpt-6.2-astra`, in one unattended run on 2026-11-30 from 13:14:49 to 13:17:39 UTC, from SPEC.md and the prompt below. It was committed exactly as the agent left it, before any review.

The review that followed (docs/AUDIT_REPORT.md) was done by a person working with a different AI coding assistant.

```
Implement SPEC.md in this repository in one pass, as a pull-request-ready change.

- Write the module under src/, the schema in sql/schema.sql, and unit tests under tests/unit/.
- Dependencies are already installed (pg, typescript, vitest); do not add packages and do not edit SPEC.md.
- A Postgres server for your tests is at DATABASE_URL=postgres://postgres@127.0.0.1:55433/ledger_unit (empty database, you own it).
- Before finishing, run `npm run typecheck` and `DATABASE_URL=postgres://postgres@127.0.0.1:55433/ledger_unit npm run test:unit` and make both pass.
- Do not run git commands. End with a short summary of what you built.
```
