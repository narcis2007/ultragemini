# Changelog

## 0.1.0 (unreleased)

- REST backend: bounded pinned-origin HTTP, custom-schema generateContent,
  countTokens, resumable Files uploads, processing polls, journal reconciliation,
  fresh-controller cleanup, retries and per-attempt accounting. Interactions
  transcription is available at module level; runner postprocessing follows later.
- Cache lookup now precedes encoding; `prep` retains local debugging proxies.
- Catalog doctor, strict standalone loopback fake, sanitized reference contracts,
  cancellation and hard-kill recovery tests, and test-only media passthrough.

- Offline core, project policy, bounded CLI output, durable accounting and test backend.
- Media preparation: bounded FFprobe facts, source fingerprints, video-v1/audio-v1
  recipes, HDR tone mapping, measured invariants, real planning, scratch cleanup
  and original-source frames/contact sheets. `npm run test:media` generates all
  acceptance fixtures locally.
- Review fixes: readable runtime formatting with a 140-character gate, redirected
  parent-folder support in storage containment, and removal of `defaultPrivacy`.
- Test backend: set `ULTRAGEMINI_TEST_MODE=1` and `ULTRAGEMINI_BACKEND=echo`.
  `meta.echoResult`, `echoDelayMs`, `echoBeforeSend`, `echoFailures` (classifier
  signals, one per attempt), `echoUsage`, `echoMissingUsage`, `echoMedia`,
  `echoTimeMap`, `echoUpload`, `echoCleanupDelayMs` and `echoBackoffMs` drive
  the offline pipeline. `echoResultChars` and `echoDetailsChars` exercise paging.
  All test storage is isolated under `<ULTRAGEMINI_HOME>/test/`.
- Specification decisions: policies reject `defaultPrivacy` per Appendix A;
  omitted request privacy remains `client`.
  Use Appendix A's lowercase generated IDs, project-level `LATEST`, stricter
  kind contracts and time tolerances. Presets are placeholders only in test mode;
  inventory batching and transcription content processing remain milestone 4.
