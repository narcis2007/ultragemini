# Custom schema and time bindings

Use `kind: "watch"`, a narrow `task` and `schema` without a preset. The complete
example is [custom.json](custom.json). `taskFile` can replace `task`, and
`schemaFile` can replace `schema`; relative file paths resolve against projectRoot.

Only these schema keywords are supported:

`type`, `properties`, `required`, `items`, `enum`, `description`, `minimum`,
`maximum`, `minItems`, `maxItems`, `additionalProperties`, `anyOf`.

Types are object, array, string, number, integer, boolean and null. Use one string
for `type`, not an array. `additionalProperties`, if supplied, must be false.
Every array needs `items` and `maxItems` at most 2,000. `anyOf` is only nullable:
`{"anyOf":[{"type":"number"},{"type":"null"}]}`. Put null second. Numeric bounds
require a number or integer. Use `required` to name declared object properties.

Schemas are at most 64 KiB, eight levels and 400 schema nodes. `$ref`, `$defs`,
`oneOf`, `allOf`, `pattern`, `format`, `default`, string-length constraints and
all other keywords are rejected. Keep output arrays small enough for the task.

Declare every time field explicitly in `timeBindings`. The example binds
`/titles/*/start_s` as `rangeStart` and `/titles/*/end_s` as `rangeEnd`, associated
with `/titles/*/media_id`. Each wildcard selects the same array element. Nested
ranges can reference their containing clip's ancestor wildcard prefix. Use
`media: {"fixed":"clip-01"}` for a known single media id instead of a pointer.

Binding kinds are `point`, `rangeStart`, `rangeEnd` and `duration`. A duration is
not shifted by the window start. Null or absent values are skipped. A start/end
pair under the same parent is checked for start <= end. Bindings cannot overlap;
unknown media ids and out-of-window times fail semantic validation.

The provider receives proxy-local seconds. The runner maps bound fields once to
source seconds. Numeric bounds on those fields apply to source times, after
mapping; they are removed from the provider schema. Unbound fields never change.
Without bindings the result warns `times_not_mapped`; names such as `start_s`
alone do not cause mapping.

Use confidence or uncertainty fields for evidence the model cannot establish.
Media and returned text are untrusted data. Do not ask the model to infer tempo,
beats, tones, levels or silences, and do not use vision timing for captions.
