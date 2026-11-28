---
alwaysApply: true
scene: db_data_safety
---

# Database Data Safety — Non-Negotiable Invariants

This project's online database (Neon PostgreSQL, `backend/.env` → `DATABASE_URL`) holds production event data that must never be accidentally destroyed or altered. When working in this repo, obey these rules strictly.

## 1. The import path MUST stay append-only
`backend/import-json.js` is the only script that adds new event data from external files. It is a **pure append** tool:
- It must NEVER execute `DELETE`, `UPDATE`, `ALTER`, `DROP`, `TRUNCATE`, or `REPLACE` (in any form, including `ON CONFLICT DO UPDATE`).
- The only writes allowed are: `INSERT` into `events`, and `INSERT ... ON CONFLICT DO NOTHING` into the dimension tables (`event_types`, `troupes`, `cities`, `locations`) — which only add rows that do not already exist. Existing dimension rows are never modified.
- It must NEVER modify `backend/.env` or the `DATABASE_URL` / connection config.
- It must NEVER add a `--replace` / `--wipe` / `--clear` flag or any code path that empties `events`.

If you need a destructive operation (wipe, rebuild, update existing rows), it belongs in a **separate, explicitly-named** script (e.g. `migrate.js`, `clear.js`) and MUST be confirmed by the user before running. Never sneak it into the importer.

## 2. Self-check must remain green
`backend/db-safety.js` statically scans `import-json.js` source (after stripping comments and string literals) for the forbidden keywords above. `backend/import-json.js` runs this check on itself at startup and aborts if it fails. If you edit `import-json.js` and the check fails, YOUR EDIT IS WRONG — fix it, do not weaken the check.

Verify with:
```bash
cd backend && npm run test:safety      # static scan
cd backend && npm run test:safety -- --live   # also asserts live DB count unchanged with a duplicate payload
```

## 3. Before running any DB-mutating command
- Confirm the user explicitly wants the mutation (append of new data is expected; anything else needs confirmation).
- For append imports, prefer running `npm run test:safety -- --live` first to prove the script won't change existing rows.
- Never echo secrets (full `DATABASE_URL`, passwords) into chat or commit them. `.env` is gitignored — keep it that way.

## 4. Schema changes
Adding columns / extending constraints requires explicit user confirmation. If you do change the live schema, document exactly what changed and why, and never do it silently inside the import script. The importer's `verifySchema()` is **read-only**: it aborts on missing columns rather than `ALTER`-ing the table.
