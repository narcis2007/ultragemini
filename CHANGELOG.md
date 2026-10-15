# Changelog

## 0.1.0 (unreleased)

- Offline core, project policy, bounded CLI output, durable accounting and test backend.
- Test backend: set `ULTRAGEMINI_TEST_MODE=1` and `ULTRAGEMINI_BACKEND=echo`.
  `meta.echoResult`, `echoDelayMs`, `echoBeforeSend`, `echoFailures` (classifier
  signals, one per attempt), `echoUsage`, `echoMissingUsage`, `echoMedia`,
  `echoTimeMap`, `echoUpload`, `echoCleanupDelayMs` and `echoBackoffMs` drive
  the offline pipeline. `echoResultChars` and `echoDetailsChars` exercise paging.
  All test storage is isolated under `<ULTRAGEMINI_HOME>/test/`.
- Specification decisions: retain `defaultPrivacy` in policy templates as
  required by the milestone task; omitted request privacy remains `client`.
  Use Appendix A's lowercase generated IDs, project-level `LATEST`, stricter
  kind contracts and time tolerances. Presets are placeholders only in test mode;
  inventory batching and transcription content processing remain milestone 4.
