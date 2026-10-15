# Inventory request and batches

Use [inventory.json](inventory.json). Replace the project and original-file
placeholders, classify privacy, then write the request outside the media folder.
`inventory` is the implied preset. Optional `task` adds at most 4 KiB of
instructions. Custom schemas, time bindings and thinking overrides are refused.

Input has 1-200 video items, with unique stable ids and optional source windows.
The default is gemini-3.8-flash, fps 1 and LOW. Total input is at most 600 media
minutes. Each item is at most 10 minutes; use `startSec` and `endSec` for longer
files. Each source is at most 8 GiB, each proxy 2 GB and total preparation 6 GB.

A batch closes at 8 clips, 6 media minutes or a 150k-token estimate. A 6-10 minute
clip is a singleton; a singleton above 150k estimated tokens needs a smaller
window. Two workers run concurrently, with bounded preparation ahead. Each batch
attempt needs its own reservation against the shared run and daily budgets.

The parent returns `result.clips` in input order. Each clip has content, shot size,
camera motion, usable ranges, issues, best moment, people/faces, visible text,
speech presence, editorial ad suitability and notes. Bound times are source
seconds. `result.batches` keeps hook candidates and story ideas within their
batch. There is no automatic cross-batch synthesis.

| Batch outcome | Parent state | Exit | What to report |
| --- | --- | --- | --- |
| All succeed | done | 0 | Clip logs and batch scope |
| Some succeed | partial | 0 | Successful logs plus every failure and missing id |
| None succeed | failed | 1 | No completed inventory; name all missing ids |

Read `failures[]`, `missing[]`, `succeeded` and `failed` even after exit 0. The run
directory contains `batches.json` with state, attempt accounting and result files.
Re-running the same effective request with `cache: "use"` reuses successful batch
results without encoding them again. Changing ids, windows or instructions can
change the cache key. Never invent logs for clips absent from successful batches.

Ad suitability is editorial screening, not ad-policy approval. Faces visible is
evidence for privacy classification, not consent or authorization.
