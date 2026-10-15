# Watch requests

Start from [watch-basic.json](watch-basic.json) for a free question or
[cuts.json](cuts.json) for transition detection. Use [custom.json](custom.json)
only with the [custom schema guide](custom-schema.md).

Replace `projectRoot` with an absolute project path and each media path with an
original file. Relative media paths resolve against `projectRoot`. Write the
finished request outside the media folder. The examples conservatively use
`privacy: "client"`; set `non-client` only after classification.

`watch-basic` returns `answer`, `evidence[]`, `confidence` and `uncertainties[]`.
Each evidence record names `media_id`, a source `start_s`, nullable `end_s`, and
an observation. `cuts` returns `cuts[]`, `camera_moves[]` and `uncertainties[]`.
Cut records include the media id, source `t_s`, transition and confidence.

Both presets use gemini-3.8-flash. Cuts defaults to fps 4, HIGH and thinking low.
A `task` with either preset adds instructions; it is limited to 4 KiB. Do not
combine a preset with `schema`, `schemaFile` or `timeBindings`.

Optional media `startSec` and `endSec` select a source window. Bound returned
times are already mapped back to that source window. Keep ids stable and unique.
At most eight media items and 60 total media minutes are accepted, subject to
model capacity. A request file is at most 512 KiB.
