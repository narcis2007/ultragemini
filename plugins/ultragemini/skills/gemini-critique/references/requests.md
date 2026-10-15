# Critique requests

Use [intermediate.json](intermediate.json) during editing: it explicitly selects
gemini-3.8-flash. Use [final.json](final.json) once per video before publishing:
it keeps the default gemini-4-argon. Never use Flash-Lite as a critic.

Replace project and original-video placeholders. Classify privacy and write the
finished request outside the media folder. Exactly one video is accepted, with
at most 60 media minutes subject to capacity. The critique preset is implied.
Defaults are fps 4 and HIGH; Argon thinking defaults to high.

[custom-rubric.json](custom-rubric.json) replaces the default rubric with an
absolute path to your own rubric file. See [rubric.md](rubric.md). `task` adds
instructions, up to 4 KiB; it does not replace the rubric. Custom schemas and
bindings are refused with the preset.

The result has verdict, secondary score, findings, strengths and checklist.
Findings carry severity, category, source start/end, issue, fix and confidence.
The checklist answers rubric items with true, false or null and a note. Treat
null as unknown. Verdict values are `ready`, `needs_changes` or `not_ready`.

Scores vary by about ±1 point. Do not set a score threshold or treat a score
change as proof. Verify every consequential finding with original `frames`
before acting; review original audio for caption-sync claims.
