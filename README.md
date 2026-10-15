# ultragemini

Claude Code plugin under development. The offline core now probes and prepares
media and extracts original-source frames and contact sheets. The REST backend
supports custom-schema watch requests through inline media or resumable Files
uploads. Presets, transcription postprocessing and skills follow later. Requires
Node 18 or later and FFmpeg with FFprobe for media work.

Run `npm test` for the fast offline suite, `npm run test:media` for the generated
media acceptance fixtures, and `npm run check` for syntax and runtime line lengths.
The media suite requires FFmpeg and fails if it is unavailable.

Omitted request privacy always means `client`. Policies have no `defaultPrivacy`
field; remove that field from policies created during milestone 1.

`frames --media FILE --at 0,1.5 --sheet --project-root DIR` saves PNG grabs and a
contact sheet inside a retained run directory. Timestamps are source seconds in
`[0, duration)`; 1–24 grabs are allowed. Grabs use the original file, autorotation
and square pixels, with the long side bounded to 1280. Sheets use 320×180 tiles;
if labels cannot be rendered, the command returns a warning. Frame runs use client
retention conservatively and require a valid project policy, with no upload gate.

`prep --request FILE [--project-root DIR]` prepares media locally and retains the
proxies for the request's normal run retention. It requires a policy, performs no
upload and writes no ledger event. Cache hits identify sources but skip encoding.

The key comes only from the environment variable named by `provider.keyEnv` in the
project policy. Both APIs send `store: false`; Files uploads are deleted during
cleanup, with pending deletions kept in the journal for `gc`. Google's abuse
monitoring retention (55 days) still applies, flagged content may receive human
review, and v0.1 offers no EU-only processing. Local runs and cache entries expire
according to the policy. The ledger contains accounting counters, not content.

Offline HTTP tests use `tests/fixtures/fake-gemini.mjs`, also runnable standalone.
Set `ULTRAGEMINI_TEST_MODE=1`, `ULTRAGEMINI_API_BASE_URL` to its printed loopback
URL, and the configured key variable to `ultragemini-test-key`. Test mode refuses
other origins. `ULTRAGEMINI_PREP=passthrough` is test-only and avoids FFmpeg;
`ULTRAGEMINI_TRANSPORT=files` forces resumable uploads (`auto` is the default).
`doctor --catalog` checks model availability and Files permission using the policy
and key; `doctor` remains entirely offline. `doctor --smoke` arrives in milestone 4.
