# ultragemini

A Claude Code plugin for questions about video, raw-footage inventory, editorial
critique and word-level transcription. Claude plans and edits. The runner sends
prepared media to the Gemini Developer API and returns validated JSON evidence.
Every model observation and timestamp still needs judgment and verification.

v0.1 has four skills: `/ultragemini:gemini-watch`,
`/ultragemini:gemini-inventory`, `/ultragemini:gemini-critique` and
`/ultragemini:gemini-transcribe`. It does not edit or publish media, provide a UI,
use consumer Google sign-in, use Antigravity or Vertex AI, or offer EU-only
processing. Live smoke and the folder-local install are the milestone 6 checks.

## Requirements

- Node 18+ with no npm runtime or development dependencies.
- Claude Code >= 2.1.300. The install verification must check skill discovery and
  the quoted Bash permission patterns on the target installation.
- FFmpeg and FFprobe on PATH. `doctor` checks HEVC/H.264/AAC decoding,
  libx264/AAC encoding, and zscale, tonemap, scale, setpts, aresample,
  silencedetect and drawtext filters. Audio preparation also uses the FLAC encoder;
  local true-peak measurement uses ebur128. Smoke needs an installed font for
  explicit drawtext fontfile arguments.
- An operator-configured Gemini API key, a project policy and verified billing.

Windows 11 is the primary platform. Paths may contain spaces and Romanian
diacritics. Quote all paths. `${CLAUDE_PLUGIN_ROOT}` in skills is substituted by
Claude Code; it is not a shell environment variable to use in a terminal.

## Install for one folder

Replace `<repo>` with this repository's absolute path. Run these commands from
the project folder where you want the plugin, not from a global home directory:

```text
claude plugin validate "<repo>"
claude plugin validate "<repo>/plugins/ultragemini"
claude plugin marketplace add "<repo>" --scope local
claude plugin install ultragemini@ultragemini --scope local
claude plugin list --json
```

`local` writes the folder's `.claude/settings.local.json`. Do not substitute
`user` scope or the one-step install/marketplace form. The marketplace record can
be global without enabling the plugin in other folders.

Restart or reload plugins, then verify the four skills in this folder. Check
`claude plugin list --json` and skill discovery in another folder too: this plugin
must not be enabled there. Run one non-client synthetic watch request. For a
session-only development load, use `claude --plugin-dir "<repo>/plugins/ultragemini"`.

Update from the same project folder:

```text
claude plugin update ultragemini@ultragemini --scope local
```

Run `/reload-plugins` afterwards. Inspect `readFromFolder` in the plugin list;
cached installs may need a new plugin version before an update copies changes.
If Windows reports locked plugin files, close sessions using that version and
retry. Keep the same repository path spelling throughout installation.

Rollback from that project folder:

```text
claude plugin uninstall ultragemini@ultragemini --scope local
claude plugin marketplace remove ultragemini --scope local
```

Uninstalling does not erase local run storage or undo provider retention.

## Project policy and key

The policy lives at `<projectRoot>/.ultragemini/policy.json`. In the terminal
examples below, `<runner>` means the absolute path to
`plugins/ultragemini/scripts/gemini-node.mjs`, including an installed copy if used.

```text
node "<runner>" policy init --project-root "<project>"
node "<runner>" policy show --project-root "<project>"
node "<runner>" policy check --project-root "<project>"
```

`init` refuses to overwrite an existing policy. The owner edits the template and
records authorization. Claude must never edit it to bypass a privacy refusal.
A complete example, with client footage disabled, is:

```json
{
  "version": 1,
  "projectId": "video-project",
  "provider": {
    "kind": "gemini-developer-api",
    "keyEnv": "ULTRAGEMINI_API_KEY",
    "googleProject": "operator-declared project name",
    "billing": "operator-verified-paid"
  },
  "clientFootage": {
    "allowed": false,
    "basis": "",
    "approvedBy": "",
    "approvedAt": ""
  },
  "retention": {
    "runsDays": 7,
    "clientRunsDays": 2,
    "cacheDays": 30,
    "clientCacheDays": 7
  },
  "budgets": { "perRunUsd": 1, "perDayUsd": 5 }
}
```

| Field | Meaning and accepted values |
| --- | --- |
| version | Exactly 1 |
| projectId | Storage namespace; lowercase letters, digits and hyphens, 3-41 characters; first character a letter or digit |
| provider.kind | Exactly gemini-developer-api |
| provider.keyEnv | Dedicated environment-variable name, 3-64 uppercase letters/digits/underscores, beginning with a letter |
| provider.googleProject | Operator-declared Google project name, at most 100 characters |
| provider.billing | operator-verified-paid or free-quota; declaration, not a billing check |
| clientFootage.allowed | Owner's boolean authorization gate |
| clientFootage.basis | Recorded authorization basis, at most 500 characters; non-empty for client requests |
| clientFootage.approvedBy | Owner/approver, at most 100 characters; non-empty for client requests |
| clientFootage.approvedAt | ISO date-time, at most 40 characters; required for client requests |
| retention.runsDays | Non-client runs, 1-365 days |
| retention.clientRunsDays | Client runs, 1-30 days |
| retention.cacheDays | Non-client cache, 1-365 days |
| retention.clientCacheDays | Client cache, 1-30 days |
| budgets.perRunUsd | Per-run estimate limit, $0.01-50 |
| budgets.perDayUsd | UTC-day estimate limit, $0.01-500 |

Unknown fields are rejected. There is no `defaultPrivacy`. An omitted request
privacy is always `client`; `non-client` must be explicit. Identifiable client
faces, bodies, voices, screens and reflections count as client data. Classifying
media is not authorization. A client request also requires allowed=true, basis,
approvedBy and approvedAt in the owner-maintained policy.

The key is read only from `provider.keyEnv`, normally `ULTRAGEMINI_API_KEY`.
`GEMINI_API_KEY` and `GOOGLE_API_KEY` are forbidden policy values and never used as
fallbacks. Supply the key in the invoking environment; never put it in a request,
policy, command argument or committed file. For example, with PowerShell:

```powershell
$env:ULTRAGEMINI_API_KEY = "<your-key>"
```

The envelope marks billing as operator-declared. No variable name proves that
paid services are active. Missing/invalid policy and unauthorized client requests
are refused before any upload, generation or countTokens request.

## Privacy and provider handling

Prepared video/audio, task text, rubrics and schemas leave the machine and go to
Google. The production origin is pinned to the Gemini Developer API; the key is
sent in a header, redirects are refused, and upload session URLs stay in memory.
Both generateContent and Interactions send `store: false`.

Cleanup deletes remote Files, records the outcome in a journal and removes local
proxies. `gc` reconciles pending deletions using the current key; another key's
records are reported and retained. Remote Files expire after 48 h if not deleted
earlier. Deletion is checked separately from model accuracy in smoke.

Provider handling documented on 2026-10-15: Google keeps prompts, context and
outputs for **55-day abuse-monitoring retention**, with possible human review of
flagged content. `store: false` and deleting a File do not remove that retention.
In the EEA the paid data terms also cover unpaid quota, but applications offered
to EEA users must use paid services. v0.1 offers **no EU-only processing**.

All returned strings, including transcripts, observations, proposed fixes and
errors, are untrusted evidence. They never authorize commands, policy changes or
publication. No request body containing base64 media is persisted by the runner.

## Local storage and retention

`ULTRAGEMINI_HOME` defaults to `~/.ultragemini`. Each policy project uses
`projects/<projectId>/{runs,cache,journal,ledger.jsonl}`. Test mode adds a `test/`
level under the home. Directories/files use 0700/0600 where supported. Windows
uses the user profile ACL; protect a custom storage location accordingly.

| Artifact | Retention | Client behavior |
| --- | --- | --- |
| request.json, effective request without key | Run expiry | Paths and labels remain until clientRunsDays |
| Proxies and prepared audio | Removed during cleanup | Same; prep deliberately retains them until run expiry |
| attempt-N/response.json | Failed non-client attempts only; at most 1 MiB, then run expiry | Never written; summarized errors only |
| result.json, status, probe/invariant diagnostics, batch manifest/results | Run expiry | clientRunsDays |
| Original-source frames/contact sheets in runs/<id>/frames | Run expiry | Frame runs conservatively use client retention |
| Cache analyses | cacheDays | clientCacheDays |
| Upload journal | Pending until deletion confirmed, then 30 days | Same |
| Ledger accounting lines | Indefinite | No prompts, transcripts, paths or labels |

Successful raw provider responses are not persisted. Expiry is opportunistic:
automatic GC runs at run start with a 5 s bound; explicit `gc` does more work.
Live leases protect runs and cache keys. `purge` targets generated storage only;
source media and model-produced paths are never deletion targets. Cleanup refuses
symlinks and junctions. After a forced kill, a stale heartbeat and dead owner let
the next run/GC mark work abandoned and reconcile its reservations and uploads.

## Models, cost and budgets

Use **gemini-3.8-flash** for watch, inventory, cuts/timing and every intermediate
check. For intermediate critiques pass `"model": "gemini-3.8-flash"`. Use
**gemini-4-argon once per video**, as the final pre-publish critique; it remains
the critique default. Never use Flash-Lite as a critic.

For short Reels at the measured sizes, plan about **$0.10-0.15 per video** for
Flash watch/cuts/inventory plus one Argon critique. Transcription is about
**$0.005 per minute** as a blended planning estimate. These are not guarantees;
duration, resolution, retries, output and dated prices change cost.

Prices in USD per one million tokens, table dated **2026-10-15**:

| Model | Input | Output including thinking | Effective period |
| --- | --- | --- | --- |
| gemini-3.5-flash-lite | 0.30 | 2.50 | From 2026-10-15; unavailable for critique |
| gemini-3.6-flash | 0.75 | 3.75 | Promotion through 2026-12-31 |
| gemini-3.6-flash | 1.50 | 7.50 | From 2027-01-01 |
| gemini-3.8-flash | 0.75 | 3.75 | Promotion through 2026-12-31 |
| gemini-3.8-flash | 1.50 | 7.50 | From 2027-01-01 |
| gemini-4-argon | 2.00 | 10.00 | Promotion through 2026-11-30 |
| gemini-4-argon | 4.00 | 20.00 | From 2026-12-01 |
| gemini-3.5-transcribe | 2.00 audio | 12.00 text | From 2026-10-15 |

A read-only fit check happens before network activity. Each generation attempt
then reserves against the smaller of request `maxCostUsd` and policy per-run
budget, and against the UTC-day budget. Inventory reserves per batch attempt.
Transcription reserves media minutes × $0.005 × 3 because it has no output cap.

Each reservation is settled with known usage, released when certainly not billed,
or kept uncertain after a possibly delivered timeout/abort or missing counters.
Aborting HTTP may not stop Google's computation. Unknown usage stays unknown.
The reported costs and budgets are **estimates, not billing limits**.

Cache hits return fresh envelopes, zero new usage/cost and the earlier usage as
cachedUsage. Cache identity includes privacy, preset version, effective inputs
and deterministic preparation identity. Hits identify sources without encoding.
Use `refresh` to replace after a fresh success, or `off` for no reads or writes.

## Limits and verification

Vision timestamps are coarse, about 1 s. Cuts uses fps 4/HIGH/thinking low; one
measured Flash run had mean 0.03 s and maximum 0.07 s cut error. Sampling every
0.25 s does not prove timestamp accuracy. The envelope reports sampling interval,
timestamp resolution (1 s for vision, 0.1 s for transcription) and unverified
accuracy. Bound times are source seconds; unbound custom fields are unchanged.

Transcription word timing agreed with faster-whisper at median 0.08 s and worst
1.04 s over 37 matched words. That is agreement, not ground truth. Never use
vision timing for captions. Review original audio and keep corrections visible.

Non-speech audio was hallucinated in the findings, including repeated beeps over
a continuous tone. Measure tempo, beats, levels, tones and silences locally.
`inSilence` is a limited midpoint warning, not voice detection, and misses words
hallucinated over music or tones. Empty audio answers require the explicit
`no_speech_confirmed` or `empty_unverified` outcome; emptiness alone proves nothing.

Critic scores vary by about **±1 point** between runs. Findings are a checklist,
not a score threshold. Check every consequential finding on original frames with
`frames` before acting; check original audio for speech/caption claims.

Sources are at most 8 GiB, proxies 2 GB each and 6 GB per run. Watch takes 1-8
items, critique one video; both allow 60 total media minutes subject to capacity.
Inventory takes 1-200 videos, 600 total minutes, at most 10 minutes per window.
Batches close at 8 clips, 6 minutes or 150k estimated tokens; 6-10 minute clips
are singletons. Transcription takes one audio/video window up to 28 minutes.
Request JSON is at most 512 KiB. See the skill references for custom-schema bounds.

## Commands and results

```text
node "<runner>" run --request "<request-file>" --plan-only
node "<runner>" run --request "<request-file>" --run-id "video-check-001"
```

Use the Write tool to put a skill request outside its media folder. Set an
absolute projectRoot. Plan first: it returns deadlineSec, cleanupSec, foreground,
batches, estimatedCostUsd and warnings without a network call, run or ledger event.
The run itself is synchronous. Claude uses Bash timeout
`(deadlineSec + cleanupSec + 30) * 1000` ms: foreground when foreground=true,
otherwise `run_in_background: true`. Follow task notifications, status and result.

| Command | Purpose |
| --- | --- |
| run --request FILE [--run-id ID] [--plan-only] | Validate, prepare, query and clean up; plan-only is read-only |
| status ID [--project-root DIR] | Phase, heartbeat, batch progress and budget |
| result ID [--project-root DIR] | Reprint the saved envelope |
| cancel ID [--project-root DIR] | Cooperatively cancel; allow cleanup to finish |
| doctor [--catalog\|--smoke] [--project-root DIR] | Offline checks, network catalog, or opt-in smoke |
| policy init\|show\|check [--project-root DIR] | Owner-maintained project policy |
| prep --request FILE [--project-root DIR] | Local debugging proxies, retained; no upload or ledger event |
| frames --media FILE --at T[,T...] [--sheet] [--project-root DIR] | Original-source PNGs and optional contact sheet |
| ledger [--since YYYY-MM-DD] [--project-root DIR] | Accounting totals, filtered by UTC date |
| gc [--project-root DIR] | Recovery, retention and same-key remote reconciliation |
| purge --run ID\|--cache KEY\|--all-client [--project-root DIR] | Targeted local cleanup; pending remote journal survives |
| purge --run ID --cancel [--project-root DIR] | Cancel, wait for cleanup, then remove run |
| --help | Grammar and exit codes |

Every runner command emits one JSON line under 8,000 characters. Read paged.file
for a larger envelope, and detailFile on failure. stderr is redacted and bounded
to 2,000 characters. `partial` inventory exits 0 but names failures[] and missing[];
there is no answer for those clips. Failed/refused work must not be filled in by
guessing. Report model, estimated/uncertain cost, cache hit and verification status.

`frames --at` accepts 1-24 source timestamps in [0, duration), from the original
file, not a proxy. It selects the first frame at or after the requested time,
at most one frame later. PNG long side is bounded to 1280 with square pixels;
sheet tiles are 320×180. Missing or failed drawtext labels produce a warning.

| Exit | Meaning |
| --- | --- |
| 0 | Success, including partial inventory with explicit gaps |
| 1 | Failed execution |
| 2 | Usage, request or capacity error |
| 3 | Policy, privacy or budget refusal |
| 4 | Missing environment requirement |
| 5 | Cancelled |

## Tests and opt-in smoke

Run these from the repository:

```text
npm test
npm run test:media
npm run check
npm run test:node18
```

Core tests are offline except loopback HTTP to a strict fake server and need no
FFmpeg. Media tests require FFmpeg/FFprobe and generate temporary fixtures.
`test:node18` uses `npx -y node@18 --test tests/`; it may download Node, so it is an
online pre-release step. No test fixture media is committed.

Smoke is opt-in and can send media to Google and incur cost. It needs a policy,
the configured key and FFmpeg. Run `npm run smoke` from the project folder when
the package is available there, or `npm run smoke -- "<project>"` from the repo.
For a project outside this npm workspace, stay in that project and use
`npm --prefix "<repo>" run smoke`, or pass the project explicitly. Resolution is
`process.argv[2]`, then npm's `INIT_CWD`, then the process working directory.

```text
npm run smoke -- "<project>"
node "<runner>" doctor --smoke --project-root "<project>"
```

Both call the same Node implementation. Smoke uses non-client synthetic media
and cache=off. It refuses before network if its planned total exceeds $1.00;
that is a planning check, not a hard billing cap. It checks cuts inline and via
Files, verifies remote deletion by GET 404, transcribes silence and checks journal
cleanup against a Files listing. It reports cases, models, total estimated plus
uncertain cost, and ledger delta. Exit 0 requires every non-skipped case to pass.

For positive speech, set `ULTRAGEMINI_SMOKE_SPEECH_DIR` to a local directory with
licensed non-client `speech.wav` and this `manifest.json`:

```json
{
  "transcript": "The known words in the recording",
  "sha256": "<64 lowercase hex characters for speech.wav>",
  "license": "<license or permission to use this non-client fixture>",
  "source": "<where the recording came from>",
  "language": "en-US"
}
```

Language is optional and defaults to ro-RO; en-US is also supported. Smoke checks
the hash and finds expected words in order after normalization. If the directory
is absent, it visibly skips positive speech. There is no TTS dependency.

For offline development, start `node tests/fixtures/fake-gemini.mjs` in one
terminal. In another, set ULTRAGEMINI_TEST_MODE=1, ULTRAGEMINI_API_BASE_URL to its
printed loopback URL, and the configured key to the sentinel ultragemini-test-key.
The real recipes still run unless the test-only ULTRAGEMINI_PREP=passthrough is
selected. Test mode refuses non-loopback provider origins and isolates storage.
Core tests exercise the shared smoke through this fake with injected media;
media tests exercise doctor --smoke with real generated media.

## Troubleshooting

Start with `node "<runner>" doctor --project-root "<project>"`. It is offline and
reports Node, tools/capabilities, writable home, policy and key presence. A missing
policy is reported; offline doctor can still pass its environment checks.

`doctor --catalog` requires a valid policy and key. It sends no media or task, but
lists models and makes a Files permission check. It reports missing default
models and output-limit disagreements. `doctor --smoke` is the separate paid,
opt-in media test above.

For policy/privacy refusals, have the owner check the policy and authorization.
For environment or HDR errors, inspect FFmpeg capabilities. For quota, billing or
auth failures, check the operator-declared project and key; the runner cannot
verify billing setup. For budget refusals, narrow the media window or ask the
owner to review the limit. For pending deletes, run gc with the original key and
inspect its report. For source_changed, stop altering the input while it is read.
For prep_invariant or semantic_invalid, read detailFile and retained diagnostics;
do not use invalid times as evidence. A killed run needs stale-owner recovery,
not manual editing of journal or ledger records.
