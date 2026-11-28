# Import payloads

This folder holds JSON files consumed by the append-only importer `backend/import-json.js`.

**Rule:** the live database (Neon) is the source of truth for real event data. JSON
files here are **transport artifacts only** — they move data into the DB, then they're
done. Real payloads are **gitignored**; only `example-events.json` (this template) is
tracked, so the import format stays documented.

## File format

`import-json.js` accepts either structure:

### 1. Flat array (recommended — each row is self-contained)
```json
[
  { "date": "2026-12-25", "type": "evening", "troupe": "广州团", "city": "广州",
    "location": "江南大戏院", "content": "《帝女花》", "details": "19:30 主演：苏春梅" }
]
```

### 2. Grouped by date
```json
{
  "2026-12-25": [
    { "type": "evening", "troupe": "广州团", "city": "广州",
      "location": "江南大戏院", "content": "《帝女花》", "details": "19:30 主演：苏春梅" }
  ]
}
```

## Fields

| field     | required | notes |
|-----------|----------|-------|
| `date`    | yes      | `YYYY-MM-DD`, must be within 2025-01-01 … 2035-12-31 |
| `type`    | yes      | `afternoon` (下午场) or `evening` (晚场) |
| `troupe`  | yes      | short name matching the DB, e.g. `广州团`, `红豆团` (a new name creates a new troupe row) |
| `city`    | yes      | short name matching the DB, e.g. `广州`, `湛江`, `吴川`, `中山` (a new name creates a new city row) |
| `location`| yes      | venue name; unique per `(city, location)` |
| `content` | yes      | show title, ≤ 500 chars |
| `details` | optional | free text, e.g. start time + cast — there is no dedicated time column |

Duplicates are skipped on the natural key `(date, type, troupe, city, location, content)`,
so re-running an import is safe.

## How to import

```bash
cd backend
npm run test:safety -- --live   # optional: proves existing rows won't change
node import-json.js imports/my-show-schedule.json
```

The importer is **append-only**: it only `INSERT`s new events and new dimension rows
(`INSERT ... ON CONFLICT DO NOTHING`). It never `DELETE`s, `UPDATE`s, or `ALTER`s, and
it runs a static self-check on its own source at startup to enforce that. All writes are
in a single transaction that rolls back on error.

> Keep original Chinese names (titles, cast, venues) verbatim — do not translate or
> romanize. Only the JSON field keys are in English.
