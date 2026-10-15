# ultragemini

Claude Code plugin under development. The offline core now probes and prepares
media and extracts original-source frames and contact sheets. The Gemini REST
backend, presets and skills follow later. Requires Node 18 or later and FFmpeg
with FFprobe for media work. No network calls are implemented.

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
