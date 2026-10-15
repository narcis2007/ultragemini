# Gemini API REST reference for a zero-dependency Node 18+ client (video + audio analysis)

Researched 2026-10-15 from the live official docs (raw `.md.txt` copies of every page cited are in
`ultragemini-research/raw/`). No API call was made and no key was used. Items I could not verify
from an official page are tagged **[UNVERIFIED]**; doc-vs-doc contradictions are tagged **[CONFLICT]**.

Base host (Gemini Developer API): `https://generativelanguage.googleapis.com`
Auth for every call: header `x-goog-api-key: $GEMINI_API_KEY` (do not use `?key=` - it lands in logs).

---------------------------------------------------------------------------------------------------
## 0. Ten things that will bite you

1. **The docs moved to the Interactions API.** `POST /v1beta/interactions` is "recommended for all new
   projects"; `generateContent` is "now considered legacy" but "remains fully supported"
   (https://ai.google.dev/gemini-api/docs/interactions). All generateContent examples now live under
   `/docs/generate-content/...` (e.g. `.../generate-content/video-understanding`). `gemini-3.5-transcribe`
   is documented ONLY on Interactions.
2. **Interactions uses snake_case and a different shape** (`input[]` of typed content, `uri`, `mime_type`,
   `generation_config`, `steps`). generateContent uses camelCase (`contents[].parts[]`, `fileData`,
   `generationConfig`). Official REST samples for generateContent are written in snake_case
   (`file_data`, `inline_data`) - proto3 JSON accepts both, responses come back camelCase.
3. **temperature/topP/topK are "no longer supported and silently ignored on Gemini 3.6 Flash and newer"**
   (generateContent reference, GenerationConfig). For 3.x the guidance is "keep defaults; temperature < 1.0 can
   loop/degrade". => Omit all three.
4. **Thinking:** `gemini-3.8-flash` and `gemini-4-argon` do NOT support `thinkingLevel: "minimal"` (error);
   Argon cannot disable thinking; Argon rejects `thinkingBudget` + `thinkingLevel` together (400).
   `maxOutputTokens` includes thinking tokens - too small a cap gives `MAX_TOKENS` with empty text.
5. **Structured output:** current official REST sample uses `generationConfig.responseFormat.text
   {mimeType, schema}`; `responseSchema` is marked deprecated; `responseJsonSchema` (+`responseMimeType`) is
   still in the reference. JSON Schema is a SUBSET (list in 1.5).
6. **Inline limit contradiction [CONFLICT]:** older prose says 20 MB total request; the newest
   "file input methods" page says 100 MB per request. Use Files API above ~20 MB total (base64 adds 33%).
7. **Interactions are stored server-side by default** (`store=true`; 55 days paid / 1 day free). Send
   `"store": false` for private media (incompatible with `background:true`).
8. **Token accounting numbers conflict between pages** (frame tokens 66/258 vs 70/280; audio 32 vs 25 tok/s).
   Never hardcode - read `usageMetadata` or call `:countTokens`.
9. **gemini-3.5-transcribe limits:** 1 h per request, **30 min when word timestamps or diarization are on**;
   `custom_vocabulary` cannot be combined with timestamps/diarization (HTTP 400 - confirmed by Google staff on
   the forum); `smart` mode cannot be combined with them either.
10. **Empty-success failure mode:** forum reports of HTTP 200 + zero output tokens on gemini-3.5-transcribe
    (28 Aug 2026, no official resolution seen) and on other models for long audio. Treat "200 but no text" as
    a retryable/fallback condition.

---------------------------------------------------------------------------------------------------
## 1. generateContent (v1beta)

Docs: https://ai.google.dev/api/generate-content ,
https://ai.google.dev/gemini-api/docs/generate-content/video-understanding ,
https://ai.google.dev/gemini-api/docs/generate-content/audio

### 1.1 Endpoint
`POST https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent`
(streaming: `:streamGenerateContent?alt=sse`). Headers: `x-goog-api-key`, `Content-Type: application/json`.

Request body top-level fields (reference): `contents[]` (required), `systemInstruction` (text only),
`generationConfig`, `safetySettings[]`, `tools[]`, `toolConfig`, `cachedContent`, `serviceTier`
(`standard|flex|priority`), `store` (bool, request logging), `labels`, `continuationToken`.

### 1.2 Video via Files API URI, clipped + fps + structured output + thinking
`videoMetadata` is a **sibling** of `fileData`/`inlineData` inside the same Part (Part JSON: "metadata" union).
Offsets are protobuf Duration strings: seconds with optional fraction, ending in `s` (`"3.5s"`, `"40s"`).
`fps` is a number in (0.0, 24.0], default 1.0. Clipping/fps only apply to static processing.

```json
{
  "contents": [{
    "role": "user",
    "parts": [
      {
        "fileData": { "fileUri": "https://generativelanguage.googleapis.com/v1beta/files/abc123", "mimeType": "video/mp4" },
        "videoMetadata": { "startOffset": "10s", "endOffset": "70.5s", "fps": 2 },
        "mediaProcessing": "STATIC"
      },
      { "text": "Describe each scene change with timestamps (MM:SS)." }
    ]
  }],
  "systemInstruction": { "parts": [{ "text": "You are a video analyst." }] },
  "generationConfig": {
    "mediaResolution": "MEDIA_RESOLUTION_LOW",
    "thinkingConfig": { "thinkingLevel": "low", "includeThoughts": false },
    "maxOutputTokens": 16384,
    "responseFormat": {
      "text": {
        "mimeType": "application/json",
        "schema": {
          "type": "object",
          "properties": {
            "scenes": { "type": "array", "items": { "type": "object",
              "properties": { "start": {"type":"string"}, "end": {"type":"string"}, "summary": {"type":"string"} },
              "required": ["start","end","summary"] } }
          },
          "required": ["scenes"]
        }
      }
    }
  },
  "safetySettings": [
    { "category": "HARM_CATEGORY_HARASSMENT",        "threshold": "BLOCK_ONLY_HIGH" },
    { "category": "HARM_CATEGORY_HATE_SPEECH",       "threshold": "BLOCK_ONLY_HIGH" },
    { "category": "HARM_CATEGORY_SEXUALLY_EXPLICIT", "threshold": "BLOCK_ONLY_HIGH" },
    { "category": "HARM_CATEGORY_DANGEROUS_CONTENT", "threshold": "BLOCK_ONLY_HIGH" }
  ]
}
```
Notes
- The reference marks `VideoMetadata` "deprecated: use `GenerateContentRequest.processing_options`", but no such
  field appears in the request-body list and the current guide still uses `videoMetadata`. Keep using it. **[UNVERIFIED which replaces it]**
- `mediaProcessing`: `STATIC` (fixed rate, default for all models) | `AGENTIC` (model navigates the video; only
  3.8 Flash, 3.6 Flash, 3.5 Flash-Lite, Argon; "defaults to static"; up to 88% fewer tokens on long video).
  With AGENTIC the candidate parts contain extra `toolCall`/`toolResponse` parts (`MEDIA_PROCESSING`) and the nav
  cost shows up in `thoughtsTokenCount` / `toolUsePromptTokenCount`. When extracting text, only join parts that
  have `text` and are not `thought:true`. Clipping/fps are static-only.
- Per-part resolution (Gemini 3 only): `"mediaResolution": {"level": "MEDIA_RESOLUTION_HIGH"}` on the Part.
  Global: `generationConfig.mediaResolution` (enum). Values: `MEDIA_RESOLUTION_UNSPECIFIED|LOW|MEDIUM|HIGH`
  (+`ULTRA_HIGH` per part only; irrelevant for video). For video, LOW and MEDIUM are identical (70 tok/frame).
- Inline variant: replace `fileData` with `"inlineData": {"mimeType":"video/mp4","data":"<base64>"}`.
- YouTube (preview, free): `"fileData": {"fileUri":"https://www.youtube.com/watch?v=..."}` (public videos only,
  up to 10 per request on 2.5+).
- `fileData.mimeType` is optional per the reference but send it.

### 1.3 Audio parts
```json
{ "contents": [{ "role":"user", "parts": [
  { "inlineData": { "mimeType": "audio/mp3", "data": "<base64>" } },
  { "text": "Transcribe with speaker labels and MM:SS timestamps." } ] }] }
```
or `{"fileData":{"fileUri":"...files/xyz","mimeType":"audio/mp3"}}`.
Timestamps in prompts use `MM:SS`. Audio is downsampled to 16 Kbps mono (multi-channel merged).

### 1.4 generationConfig field names (camelCase)
`stopSequences[]` (max 5), `responseMimeType` (`text/plain|application/json|text/x.enum`), `responseFormat`,
`responseSchema` (deprecated), `responseJsonSchema`, `responseModalities`, `candidateCount`, `maxOutputTokens`,
`temperature` (range [0,2]; ignored on 3.6 Flash+), `topP`, `topK`, `seed`, `presencePenalty`, `frequencyPenalty`,
`responseLogprobs`, `logprobs`, `thinkingConfig`, `mediaResolution`, `audioTranscriptionConfig`.

### 1.5 responseSchema vs responseJsonSchema vs responseFormat
| Field | Schema dialect | Status |
|---|---|---|
| `responseSchema` | OpenAPI-3.0 subset (`Schema` object) | "Deprecated. Use `responseFormat`" |
| `responseJsonSchema` (+ `responseMimeType:"application/json"`) | JSON Schema **subset**; `responseSchema` must then be omitted | in reference; SDKs emit it |
| `responseFormat.text {mimeType, schema}` | JSON Schema subset | used by all current REST samples |

`responseJsonSchema` supported keywords (reference): `$id $defs $ref $anchor type format title description enum
(string/number) items prefixItems minItems maxItems minimum maximum anyOf oneOf(=anyOf) properties
additionalProperties required` + non-standard `propertyOrdering`. NOT supported (ignored/rejected): `pattern`,
`minLength/maxLength`, `const`, `allOf`, `not`, `if/then`, etc. `type:["string","null"]` is allowed for nullable.
Cyclic `$ref` only in non-required properties. Output keys follow schema key order. Schema can be rejected if too
large/deep. Always validate output client-side. Model support: Argon, 3.8 Flash, 3.6 Flash, 3.5 Flash-Lite all OK.
Docs: https://ai.google.dev/gemini-api/docs/generate-content/structured-output

### 1.6 thinkingConfig (https://ai.google.dev/gemini-api/docs/generate-content/thinking)
`{ "includeThoughts": bool, "thinkingLevel": "minimal|low|medium|high", "thinkingBudget": int }`
| Level | 3.8 Flash | 3.6 Flash | 4 Argon | 3.5 Flash-Lite |
|---|---|---|---|---|
| minimal | error | ok | error | ok (default) |
| low | ok | ok | ok | ok |
| medium | ok (default) | ok (default) | ok (default) | ok |
| high | ok (dynamic) | ok (dynamic) | ok (dynamic) | ok (dynamic) |
`thinkingBudget` is for 2.5 only; on Argon it is deprecated (alone: mapped to nearest level + warning; with
`thinkingLevel`: 400). Thought summaries: set `includeThoughts:true`; returned as parts with `"thought": true`.
Thinking tokens are billed as output at the full raw amount (not the summary length).
Argon output: 32,768 tokens per non-streaming request, 65,536 streaming; beyond that use `maxOutputTokens` higher +
`finishReason:"CONTINUATION"` with `continuationToken` (echo the same `contents` plus `continuationToken`).

### 1.7 safetySettings
`[{ "category": "...", "threshold": "..." }]`. Categories: `HARM_CATEGORY_HARASSMENT, _HATE_SPEECH,
_SEXUALLY_EXPLICIT, _DANGEROUS_CONTENT`, (`_CIVIC_INTEGRITY` deprecated), `_JAILBREAK`. Thresholds:
`BLOCK_LOW_AND_ABOVE, BLOCK_MEDIUM_AND_ABOVE, BLOCK_ONLY_HIGH, BLOCK_NONE, OFF`. One entry per category max.

### 1.8 Response shape
```json
{
  "candidates": [{
    "content": { "role": "model", "parts": [
      { "text": "Thought summary...", "thought": true },
      { "text": "{\"scenes\":[...]}", "thoughtSignature": "<opaque, optional>" } ] },
    "finishReason": "STOP",
    "index": 0,
    "safetyRatings": [ { "category": "HARM_CATEGORY_HARASSMENT", "probability": "NEGLIGIBLE" } ]
  }],
  "usageMetadata": {
    "promptTokenCount": 6120,
    "candidatesTokenCount": 410,
    "thoughtsTokenCount": 95,
    "toolUsePromptTokenCount": 0,
    "cachedContentTokenCount": 0,
    "totalTokenCount": 6625,
    "promptTokensDetails": [ { "modality": "VIDEO", "tokenCount": 4200 },
                             { "modality": "AUDIO", "tokenCount": 1900 },
                             { "modality": "TEXT",  "tokenCount": 20 } ]
  },
  "modelVersion": "gemini-3.5-flash-lite",
  "responseId": "..."
}
```
(Example numbers illustrative; field names are from the reference.)
- `totalTokenCount = prompt + toolUsePrompt + thoughts + candidates`. Billable output = `candidatesTokenCount +
  thoughtsTokenCount` (thoughts are NOT inside `candidatesTokenCount`).
- `Modality` enum: `TEXT, IMAGE, VIDEO, AUDIO, DOCUMENT`.
- `finishReason` values: `STOP, MAX_TOKENS, SAFETY, RECITATION, LANGUAGE, OTHER, BLOCKLIST, PROHIBITED_CONTENT,
  SPII, MALFORMED_FUNCTION_CALL, IMAGE_SAFETY, IMAGE_PROHIBITED_CONTENT, IMAGE_OTHER, NO_IMAGE, IMAGE_RECITATION,
  UNEXPECTED_TOOL_CALL, TOO_MANY_TOOL_CALLS, MISSING_THOUGHT_SIGNATURE, MALFORMED_RESPONSE, ESCALATION,
  PUP_LIMITED_DISABLED, CONTINUATION` (+ `FINISH_REASON_UNSPECIFIED`). Candidate also has `finishMessage`.
- Prompt blocked: no `candidates`; `promptFeedback: {"blockReason":"SAFETY|OTHER|BLOCKLIST|PROHIBITED_CONTENT|IMAGE_SAFETY",
  "safetyRatings":[...]}`. HTTP is still 200.
- `modelStatus: {modelStage, retirementTime, message}` (STABLE/PREVIEW/LEGACY/RETIRED...) - useful for a doctor warning.
- Extract text defensively: `candidates?.[0]?.content?.parts?.filter(p => typeof p.text === 'string' && !p.thought).map(p=>p.text).join('')`.
  Empty `parts` (`[{}]`) with `finishReason:"STOP"` has been reported.

### 1.9 Temperature guidance (Gemini 3+)
https://ai.google.dev/gemini-api/docs/gemini-3 and troubleshooting: "strongly recommend keeping temperature at the
default of 1.0; setting it below 1.0 may cause looping/degraded reasoning". 3.6 Flash+ ignore it anyway. Omit.
(The troubleshooting page still says temperature range 0.0-1.0; the reference says [0.0, 2.0]. Irrelevant if omitted.)

---------------------------------------------------------------------------------------------------
## 2. Size limits, length, formats

| Item | Value | Source |
|---|---|---|
| Inline per request | **100 MB per request/payload (50 MB PDF)** | https://ai.google.dev/gemini-api/docs/file-input-methods (comparison table) |
| Inline per request (older prose) | **20 MB total incl. prompt+system instruction** | audio and video guides **[CONFLICT]** |
| Files API per file / per project / retention | 2 GB / 20 GB / 48 h | https://ai.google.dev/gemini-api/docs/files |
| Video guide table | File API 20 GB paid / 2 GB free; inline "<100 MB" | video-understanding |
| External HTTPS/signed URL | 15 MB per file | file-input-methods |
| GCS registration (`files:register`) | 2 GB per file, no storage cap, access up to 30 days | file-input-methods / api/files |
| Max video length (1M-ctx models) | ~3 h at low/default res, ~1 h at high res (static) | video-understanding |
| Max audio per prompt | 9.5 h total | audio |
| gemini-3.5-transcribe audio | 1 h; 30 min with diarization/word timestamps | transcribe |

Recommendation: inline only when total JSON body <= ~20 MB (raw media <= ~14 MB after base64's +33%); otherwise Files API.
Always Files API for repeated use of the same media. Max 10 YouTube videos/request.

MIME types
- Video: `video/mp4, video/mpeg, video/mov, video/avi, video/x-flv, video/mpg, video/webm, video/wmv, video/3gpp`
  (generateContent guide lists `video/quicktime` instead of `video/mov` **[CONFLICT]** - for `.mov` try
  `video/quicktime`; the Blob reference says `video/*`).
- Audio: `audio/wav, audio/mp3, audio/aiff, audio/aac, audio/ogg, audio/flac, audio/mpeg, audio/m4a, audio/l16,
  audio/opus, audio/alaw, audio/mulaw, audio/webm` (transcribe + Interactions enum).

---------------------------------------------------------------------------------------------------
## 3. Files API (REST) - resumable upload

Docs: https://ai.google.dev/gemini-api/docs/files , https://ai.google.dev/api/files

**Step 1 - start** `POST https://generativelanguage.googleapis.com/upload/v1beta/files`
Headers:
```
x-goog-api-key: $KEY
X-Goog-Upload-Protocol: resumable
X-Goog-Upload-Command: start
X-Goog-Upload-Header-Content-Length: <total bytes>
X-Goog-Upload-Header-Content-Type: <mime>
Content-Type: application/json
```
Body: `{"file":{"display_name":"my-video"}}` (the docs also show snake_case here; `displayName` is the reference name).
Response: HTTP 200, **header `x-goog-upload-url`** = session URL (read it case-insensitively; the docs' curl greps the headers dump). Body is ignored.
The JS SDK also sends optional `X-Goog-Upload-File-Name`.

**Step 2 - upload + finalize** `POST <x-goog-upload-url>` (the docs' curl uses default POST with --data-binary)
```
X-Goog-Upload-Offset: 0
X-Goog-Upload-Command: upload, finalize
(Content-Length set automatically; body = raw bytes)
```
Response body (finalize) + header `x-goog-upload-status: final`:
```json
{ "file": {
  "name": "files/abc-123", "displayName": "my-video", "mimeType": "video/mp4", "sizeBytes": "12345678",
  "createTime": "...", "updateTime": "...", "expirationTime": "<createTime+48h>", "sha256Hash": "...",
  "uri": "https://generativelanguage.googleapis.com/v1beta/files/abc-123",
  "state": "PROCESSING", "source": "UPLOADED" } }
```
Chunked variant (what the official JS SDK does, `src/cross/_cross_uploader.ts`, 8 MB chunks): repeat POST to the same URL with
`X-Goog-Upload-Offset: <n>` and `X-Goog-Upload-Command: upload` for intermediate chunks (response header
`x-goog-upload-status: active`), and `upload, finalize` on the last chunk (status `final`). Retries 3x with 1 s doubling.
Chunk protocol detail is from SDK source, not from the REST docs.

**Poll** `GET https://generativelanguage.googleapis.com/v1beta/{name}` (name = `files/abc-123`) until `state`:
`STATE_UNSPECIFIED | PROCESSING | ACTIVE | FAILED`. On FAILED the File has `error` (google.rpc.Status).
Video files get `videoMetadata: {"videoDuration":"123.4s"}` (handy to pre-check max length). Only ACTIVE files
may be used in prompts (audio is usually ACTIVE almost immediately; video takes seconds-minutes). Docs poll every 5 s.

**Delete** `DELETE /v1beta/files/{id}` -> `{}`. **List** `GET /v1beta/files?pageSize=100&pageToken=` (default 10, max 100).
Limits: 2 GB/file, 20 GB/project, auto-deleted after 48 h (`expirationTime`), no download of user uploads, free of charge.
File ID <= 40 chars `[a-z0-9-]`, not starting/ending with `-`.

Node 18+ sketch (no deps):
```js
import { open, stat } from 'node:fs/promises';
const BASE = 'https://generativelanguage.googleapis.com';
export async function uploadFile(path, mimeType, displayName, key) {
  const { size } = await stat(path);
  const s = await fetch(`${BASE}/upload/v1beta/files`, { method: 'POST', headers: {
    'x-goog-api-key': key, 'X-Goog-Upload-Protocol': 'resumable', 'X-Goog-Upload-Command': 'start',
    'X-Goog-Upload-Header-Content-Length': String(size), 'X-Goog-Upload-Header-Content-Type': mimeType,
    'Content-Type': 'application/json' }, body: JSON.stringify({ file: { display_name: displayName } }) });
  if (!s.ok) throw new Error(`start ${s.status} ${await s.text()}`);
  const url = s.headers.get('x-goog-upload-url');
  const CH = 8 * 1024 * 1024, fh = await open(path, 'r'); let off = 0, res;
  try {
    while (off < size) {
      const len = Math.min(CH, size - off), buf = Buffer.alloc(len);
      const { bytesRead } = await fh.read(buf, 0, len, off);
      const last = off + bytesRead >= size;
      res = await fetch(url, { method: 'POST', headers: { 'X-Goog-Upload-Offset': String(off),
        'X-Goog-Upload-Command': last ? 'upload, finalize' : 'upload' }, body: buf.subarray(0, bytesRead) });
      if (!res.ok) throw new Error(`upload ${res.status} ${await res.text()}`);
      off += bytesRead;
    }
  } finally { await fh.close(); }
  return (await res.json()).file;
}
export async function waitActive(file, key, timeoutMs = 600000) {
  const t0 = Date.now();
  for (;;) {
    const r = await (await fetch(`${BASE}/v1beta/${file.name}`, { headers: { 'x-goog-api-key': key } })).json();
    if (r.state === 'ACTIVE') return r;
    if (r.state === 'FAILED') throw new Error('file FAILED ' + JSON.stringify(r.error));
    if (Date.now() - t0 > timeoutMs) throw new Error('file processing timeout');
    await new Promise(r => setTimeout(r, 5000));
  }
}
```

---------------------------------------------------------------------------------------------------
## 4. Interactions API and gemini-3.5-transcribe

Docs: https://ai.google.dev/gemini-api/docs/transcribe , https://ai.google.dev/gemini-api/docs/interactions ,
https://ai.google.dev/api/interactions-api , https://ai.google.dev/gemini-api/docs/models/gemini-3.5-transcribe

`POST https://generativelanguage.googleapis.com/v1beta/interactions` (stable `v1` also exists per the reference banner;
get: `GET /v1beta/interactions/{id}`, cancel (background only): `POST /v1beta/interactions/{id}/cancel`, delete: `DELETE /v1beta/interactions/{id}`).
Headers: `x-goog-api-key`, `Content-Type: application/json`.

### 4.1 Word timestamps + diarization (verbatim mode), Files URI
```json
{
  "model": "gemini-3.5-transcribe",
  "store": false,
  "input": [ { "type": "audio", "uri": "https://generativelanguage.googleapis.com/v1beta/files/xyz", "mime_type": "audio/mp3" } ],
  "generation_config": {
    "transcription_config": {
      "language_codes": ["ro-RO"],
      "mode": { "type": "verbatim", "diarization_mode": "speaker", "timestamp_granularities": ["word"] }
    }
  }
}
```
Inline audio instead of `uri`: `{"type":"audio","data":"<base64>","mime_type":"audio/wav"}`.
`transcription_config` fields: `language_codes[]` (BCP-47; omit/[] = auto-detect + code-switching; `ro-RO` is supported;
85+ locales), `custom_vocabulary[]` (<=1000, best <=100), `mode` = `"smart"` or object
`{type:"verbatim", diarization_mode:"speaker", timestamp_granularities:["word"]}` (verbatim is the default).
Note the key is `diarization_mode: "speaker"` (NOT a `diarization` object). Up to 8 speakers (3+ "experimental"),
labels `spk_1`, `spk_2`.
Rules: smart + (timestamps|diarization) = invalid; custom_vocabulary + (timestamps|diarization) = HTTP 400
`custom_vocabulary is incompatible with timestamps|diarization` (forum thread, confirmed by Google staff
https://discuss.ai.google.dev/t/gemini-3-5-transcribe-documented-custom-vocabulary-diarization-timestamps-configuration-is-rejected-by-the-interactions-api/180240 ).
Word timestamps may reduce accuracy. Limits: 1 h per request; 30 min if timestamps/diarization. Model max audio via this
endpoint is NOT the 9.5 h of the general audio guide. Batch/Flex/Priority: not supported. Google Search grounding: no.

### 4.2 Response
`output_text` is an **SDK convenience property**, not a REST field (the REST `Interaction` has `steps`, not `output_text`;
the SDK joins the trailing consecutive `text` blocks). Build it yourself.
```json
{
  "id": "interactions/abc123xyz",
  "status": "completed",
  "steps": [ {
    "id": "step_001", "type": "model_output",
    "content": [ {
      "type": "text",
      "text": "Hello world",
      "annotations": [
        { "type": "word_info", "text": "Hello", "speaker": "spk_1", "start_offset": "0.100s", "end_offset": "0.450s", "start_index": 0, "end_index": 5 },
        { "type": "word_info", "text": "world", "speaker": "spk_1", "start_offset": "0.500s", "end_offset": "0.850s", "start_index": 6, "end_index": 11 }
      ] } ] } ],
  "usage": { "input_tokens_by_modality": [ { "modality": "audio", "tokens": 138 } ],
             "total_input_tokens": 139, "total_output_tokens": 4, "total_thought_tokens": 0, "total_tokens": 143 }
}
```
- `start_offset`/`end_offset` are strings like `"0.100s"` (seconds + `s`). `start_index/end_index` are byte offsets into `text`
  (annotation base type; the transcribe doc's sample omits them - they are in the reference).
- `speaker` only when diarization on; offsets only when timestamps on.
- `status`: `in_progress | requires_action | completed | failed | cancelled | incomplete (e.g. max_tokens) | queued`.
  Also `errors[]` ({code,message}) on the interaction. Check `status === "completed"` AND non-empty text.
- Usage keys: `total_input_tokens, total_output_tokens, total_thought_tokens, total_tool_use_tokens, total_cached_tokens,
  total_tokens`, plus `input_tokens_by_modality[]`, `output_tokens_by_modality[]` (`modality` lower-case).
- Interaction `steps[].type` includes `model_output`, `thought` (`{signature, summary:[{type:"text",text}]}`), tool steps,
  `processing_call/result` (agentic video).

### 4.3 Interactions for general video/audio analysis (alternative to 1.x)
```json
{
  "model": "gemini-3.6-flash",
  "store": false,
  "input": [
    { "type": "video", "uri": "https://generativelanguage.googleapis.com/v1beta/files/abc123", "mime_type": "video/mp4",
      "processing": { "type": "static", "start_offset": "10s", "end_offset": "70s", "fps": 2 }, "resolution": "low" },
    { "type": "text", "text": "Summarize in 5 bullets." }
  ],
  "system_instruction": "You are a video analyst.",
  "response_format": { "type": "text", "mime_type": "application/json", "schema": { "type": "object", "properties": {"summary":{"type":"string"}}, "required":["summary"] } },
  "generation_config": { "thinking_level": "low", "max_output_tokens": 8192, "thinking_summaries": "none" }
}
```
- Per the reference `start_offset`/`end_offset` are **strings with `s`** ("10.5s"); the guide's samples show bare integers
  (1200) **[CONFLICT]** - send strings.
- `processing` is `"static" | "agentic"` or the object above. `resolution`: `low|medium|high|ultra_high` per content item.
- `response_format` is a TOP-LEVEL field (not inside `generation_config`). `generation_config` fields in the reference:
  `max_output_tokens, seed, stop_sequences, thinking_level (minimal|low|medium|high), thinking_summaries (auto|none),
  tool_choice, transcription_config, speech_config, video_config`. `temperature` is only mentioned in prose.
- `safety_settings[]` exist in the reference (`{type:"hate_speech"|..., threshold:"block_only_high"|..., method}`) although the
  guide says custom safety settings are not yet in Interactions **[CONFLICT]**. Also not in Interactions yet: Batch API,
  explicit caching.
- `service_tier: flex|standard|priority|deferred`. Retention `store=true`: 55 days paid / 1 day free.
- Error body (Interactions): `{"error":{"code":"invalid_request","message":"..."}}` (snake_case string code).

### 4.4 Can generateContent do gemini-3.5-transcribe?
- The generateContent reference defines `generationConfig.audioTranscriptionConfig {languageCodes[], customVocabulary[],
  wordTimestamp:boolean, diarization:boolean, mode:"VERBATIM"|"SMART"}` and a response Part field
  `audioTranscription {text, speakerLabel, words:[{word,startOffset,endOffset}]}`.
- A forum report (28 Aug 2026, https://discuss.ai.google.dev/t/gemini-3-5-transcribe-returns-empty-transcription-http-200-zero-output-tokens-on-all-documented-rest-paths/179937)
  says `:generateContent` accepts the model (HTTP 200) but returned `parts:[{}]` with `finishReason:"STOP"` (and the
  Interactions call returned 0 output tokens); no official reply. A later thread (5 Oct 2026) says custom_vocabulary
  now works with `smart` + `language_codes`. Official docs show Interactions only => use Interactions for transcribe;
  keep a fallback of `gemini-3.5-flash-lite` (or 3.6 Flash) via generateContent with a transcription prompt (no word timestamps).
  **[UNVERIFIED whether the generateContent transcribe path works today.]**

### 4.5 Transcribe pricing
$2.00 / 1M audio-input tokens ("$0.003/min"), $12.00 / 1M text-output tokens ("$0.002/min"), blended ~$0.005/min
(assumes 25 audio tokens/s in, 175 text tokens/min out). Free tier: free of charge (content used to improve products).
`gemini-3.5-transcribe-live` (streaming, 10 min/session) is $3.50 / $21.00. Source: https://ai.google.dev/gemini-api/docs/pricing#gemini-3.5-transcribe

---------------------------------------------------------------------------------------------------
## 5. Errors and retries

### 5.1 generateContent / Files / models (google.rpc.Status JSON)
https://ai.google.dev/gemini-api/docs/generate-content/api-errors
```json
{ "error": { "code": 400, "message": "API key not valid. Please pass a valid API key.", "status": "INVALID_ARGUMENT",
  "details": [ { "@type": "type.googleapis.com/google.rpc.ErrorInfo", "reason": "API_KEY_INVALID", "domain": "googleapis.com",
                 "metadata": { "service": "generativelanguage.googleapis.com" } } ] } }
```
| HTTP | status | Meaning | Retry? |
|---|---|---|---|
| 400 | INVALID_ARGUMENT / FAILED_PRECONDITION | malformed body, bad param; FAILED_PRECONDITION = free tier not available in country / billing | NO |
| 401 | (UNAUTHENTICATED) | key missing/invalid (Interactions code `authentication`) | NO |
| 402 | RESOURCE_EXHAUSTED | Prepay credits depleted - **status string is RESOURCE_EXHAUSTED, so branch on HTTP code** | NO |
| 403 | PERMISSION_DENIED | wrong/blocked/leaked key, no access | NO |
| 404 | NOT_FOUND | bad model id or referenced file missing/expired | NO |
| 408 | - | request timeout | yes |
| 409 | ABORTED | conflict | app-level retry |
| 429 | RESOURCE_EXHAUSTED | RPM/TPM/RPD/spend-based limit (10-min spend window: T1 $10, T2 $50, T3 $200) | yes with backoff, BUT daily quota (RPD resets midnight Pacific) will not clear in seconds: if the message mentions per-day/quota, stop |
| 499 | CANCELLED | client closed | no |
| 500 | INTERNAL | server error (can be caused by overlong context) | yes (few times) |
| 502 | - | bad gateway | yes |
| 503 | UNAVAILABLE | overloaded | yes; may switch model |
| 504 | DEADLINE_EXCEEDED | prompt/context too big to finish in time | yes once, with larger client timeout, or shrink input |

Interactions code mapping: `invalid_request, failed_precondition, out_of_range(416), parameter_unknown, authentication(401),
payment_required(402), permission_denied, not_found, model_not_found(404), already_exists, aborted(409),
rate_limit_exceeded | quota_exceeded | too_many_requests (429), cancelled(499), api_error(500), unimplemented(501),
service_unavailable(503), deadline_exceeded(504)`. Block codes: `safety, recitation, language, prohibited_content, spii,
blocklist, content_blocked`... (https://ai.google.dev/gemini-api/docs/api-errors).

### 5.2 Retry guidance
- Official: exponential backoff + jitter, bounded retries; retry `429, 408, 5xx`; never retry 400/402/403
  (https://ai.google.dev/gemini-api/docs/troubleshooting#retry-strategy).
- SDK defaults to mirror (js-genai `src/_api_client.ts`): 5 attempts total, initial delay 1 s, multiplier 2, max 60 s, jitter,
  retry on `408, 429, 500, 502, 503, 504`. Python SDK: up to 4 retries.
- `Retry-After`: **not documented** on any page I opened. 429 bodies often carry `details[]` with
  `@type: type.googleapis.com/google.rpc.RetryInfo` and `retryDelay: "32s"` **[UNVERIFIED in docs]** - honor `Retry-After`
  header if present, else RetryInfo, else backoff.
- HTTP 200 is not success: check `promptFeedback.blockReason`, `finishReason`, non-empty parts, (Interactions) `status`.
  Long video requests need long client timeouts (use `AbortSignal.timeout(600_000)`); a 504 usually means the request is too big.

---------------------------------------------------------------------------------------------------
## 6. Pricing (Standard paid tier, USD per 1M tokens) - https://ai.google.dev/gemini-api/docs/pricing (page dated 15 Oct 2026)

| Model | Input | Output (incl. thinking) | Cached input | Batch / Flex (in/out) | Priority (in/out) |
|---|---|---|---|---|---|
| `gemini-3.5-flash-lite` | **$0.30** (text/image/video/audio) | **$2.50** | $0.03 (+$1.00/MTok/h storage) | $0.15 / $1.25 | $0.54 / $4.50 |
| `gemini-3.6-flash` | **$0.75** thru 31 Dec 2026, **$1.50** from 1 Jan 2027 | **$3.75** -> **$7.50** | $0.075 -> $0.15 (storage $0.50 -> $1.00 /MTok/h) | $0.375/$1.875 -> $0.75/$3.75 | $1.35/$6.75 -> $2.70/$13.50 |
| `gemini-3.8-flash` | same as 3.6 Flash (same dates) | same | same | same | same |
| `gemini-4-argon` | **$2.00** thru 30 Nov 2026, **$4.00** from 1 Dec 2026 | **$10.00** -> **$20.00** | $0.10 -> $0.20 (implicit only) | $1/$5 -> $2/$10 | $3.60/$18 -> $7.20/$36 |
| `gemini-3.5-transcribe` | $2.00 audio ($0.003/min) | $12.00 text ($0.002/min) | - | not supported | not supported |

- No separate audio-input price is listed for 3.6/3.8 Flash or Argon (single input price); Flash-Lite explicitly covers
  "text / image / video / audio" at one price. Argon is not on the free tier; 3.5 Flash-Lite/3.6/3.8 are free-tier (data used to improve products).
- The promo ("introductory") prices end 30 Nov 2026 (Argon) and 31 Dec 2026 (3.6/3.8 Flash): budget with the post-promo rate.
- Cost example (default static video, ~100 tok/s => 10 min = ~60k tokens): Flash-Lite $0.018 in; 3.6/3.8 Flash $0.045
  (promo) / $0.09 (2027); Argon $0.12 (promo) / $0.24 (Dec+); plus output+thinking.

### Token accounting
| Item | Value | Source |
|---|---|---|
| Video, static, default 1 fps; Gemini 3 frame tokens | **70** (unspecified/low/medium), **280** (high) | https://ai.google.dev/gemini-api/docs/media-resolution |
| same, older figures on the video guide | 66 (low) / 258 (other) per frame; "~100 tok/s low, ~300 tok/s high"; tokens guide says 263 tok/s | video-understanding, tokens **[CONFLICT]** |
| Audio | **25 tok/s** (media-resolution page; transcribe pricing footnote) vs **32 tok/s** (audio, tokens, video guides; 1 min = 1,920) | **[CONFLICT]** |
| fps | frame tokens scale linearly with `fps` | tokens guide |
| Agentic | variable; navigation = thought tokens, loaded frames/audio/transcript = tool-use tokens | video-understanding |
| Plan | `POST /v1beta/models/{m}:countTokens` with `{"contents":[...]}` (or `generateContentRequest`) returns `totalTokens` (+ modality breakdown) - free to call | https://ai.google.dev/api/tokens |
Context: 1,048,576 tokens (Argon: unified input+output). 3.5 Flash-Lite/3.6/3.8: input 1,048,576, output 65,536.

---------------------------------------------------------------------------------------------------
## 7. Model list ("doctor" check)

`GET https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000` (default 50, max 1000; follow `nextPageToken`).
`GET /v1beta/models/{id}` for one. Response:
```json
{ "models": [ { "name": "models/gemini-3.5-flash-lite", "baseModelId": "gemini-3.5-flash-lite", "version": "...",
  "displayName": "...", "description": "...", "inputTokenLimit": 1048576, "outputTokenLimit": 65536,
  "supportedGenerationMethods": ["generateContent", "countTokens", "..."], "thinking": true,
  "temperature": 1.0, "maxTemperature": 2.0, "topP": 0.95, "topK": 64 } ], "nextPageToken": "..." }
```
Doctor ideas: 200 vs 400 (`API_KEY_INVALID`)/403 => key; each wanted model present as `models/<id>`; `supportedGenerationMethods`
contains `generateContent`; `inputTokenLimit` >= needed; `thinking` flag; `GET /v1beta/files?pageSize=1` proves Files API
access. Deprecation info (`modelStatus.modelStage`/`retirementTime`) is only on generateContent responses, not in models.list. `models.list` uses `models/` prefix; the Interactions `model` field takes the bare id.
The Interactions reference's model enum is stale (lacks gemini-4-argon and gemini-3.5-transcribe) - do not validate against it.
**[UNVERIFIED]** whether `gemini-3.5-transcribe` lists `generateContent` or an Interactions method in `supportedGenerationMethods`.

---------------------------------------------------------------------------------------------------
## 8. Vertex AI (now "Gemini Enterprise Agent Platform") for EU-only processing

Docs: https://docs.cloud.google.com/gemini-enterprise-agent-platform/resources/locations (old `/vertex-ai/generative-ai/docs/learn/locations` redirects),
.../resources/data-residency , .../models/start , .../reference/models/inference ,
.../models/start/express-mode/overview

### 8.1 Base URLs (all `POST ...:generateContent` or `:streamGenerateContent`)
- Regional: `https://{LOCATION}-aiplatform.googleapis.com/v1/projects/{PROJECT}/locations/{LOCATION}/publishers/google/models/{MODEL}:generateContent`
  e.g. `https://europe-west4-aiplatform.googleapis.com/v1/projects/P/locations/europe-west4/publishers/google/models/gemini-3.6-flash:generateContent`.
  Regional endpoint hostname decides where it is processed.
- **EU multi-region** (ML processing stays inside EU member states; UK/Switzerland excluded):
  `https://aiplatform.eu.rep.googleapis.com/v1/projects/{PROJECT}/locations/eu/publishers/google/models/{MODEL}:generateContent`
- Global (NO residency guarantee, "don't use if you have ML processing requirements"):
  `https://aiplatform.googleapis.com/v1/projects/{PROJECT}/locations/global/publishers/google/models/{MODEL}:generateContent`
- The locations page lists gemini-4-argon, gemini-3.8-flash, gemini-3.6-flash, gemini-3.5-flash-lite and gemini-3.5-transcribe
  in the Multi-region (us/eu) and Europe blocks; the HTML table is flattened so **confirm per model/region on the live page**. Gemini 3.x preview models were
  global-only earlier (forum) - GA 3.5+ appear regional/EU now. **[UNVERIFIED per-model EU availability]**
- Private Google Access does not work with `.rep.` multi-region hosts; use Private Service Connect for private networking.

### 8.2 Auth
- Standard: OAuth2 access token from ADC / service account: `Authorization: Bearer $(gcloud auth print-access-token)`, role `roles/aiplatform.user`.
  Node without deps: mint a token yourself (service-account JWT -> `https://oauth2.googleapis.com/token`) or read `gcloud auth print-access-token`.
- API keys: "standard API key" (bound to a service account) also works with the Agent Platform per the quickstart; **express mode** key is
  sent as `x-goog-api-key` (or `key` query) to the global host `https://aiplatform.googleapis.com/v1/publishers/google/models/MODEL_ID:streamGenerateContent`
  with **no project/location** - so it cannot pin EU. Express mode is Preview, @gmail.com sign-up, 90-day free tier, only a short
  model list (gemini-2.5-*, gemini-3-flash-preview, gemini-3.1-pro-preview, image models; the 3.5+/4 models are NOT on it). Not suitable for EU-only.

### 8.3 Is the body the same?
Mostly yes (camelCase `contents/parts/inlineData|fileData/videoMetadata/generationConfig/safetySettings/systemInstruction/thinkingConfig/
mediaResolution/mediaProcessing`), with differences:
- Include `"role":"user"` on contents (Vertex samples always do).
- `fileData.fileUri` may be a `gs://` URI (no Files API upload; stage media in a GCS bucket in the EU). Inline limits differ (not verified).
- `videoMetadata.startOffset/endOffset` documented as Duration **objects** `{ "seconds": 60, "nanos": 0 }` (the Developer API takes
  strings like `"60s"`; the canonical proto3-JSON Duration is the string, but test on Vertex) **[UNVERIFIED]**; `fps` same (0,24].
- `generationConfig` on Vertex reference shows `responseSchema` and `audioTimestamp`; `responseJsonSchema`/`responseFormat` are not
  listed on the page I read **[UNVERIFIED]** - for portability emit `responseMimeType` + `responseSchema` on Vertex.
- No `store` / Files API; `cachedContent` name is `projects/{p}/locations/{l}/cachedContents/{id}`.
- Same google.rpc error JSON. Interactions API and gemini-3.5-transcribe request shape on Vertex: **not verified** (Vertex also has Chirp 3 STT).
- Pricing on Vertex is separate (not checked).

---------------------------------------------------------------------------------------------------
## 9. Items to test on first live run (cannot be verified offline)
1. `responseFormat.text` vs `responseJsonSchema` accepted by each target model (3.5 Flash-Lite, 3.6, 3.8, Argon).
2. `videoMetadata` offsets as `"10s"` strings on generateContent; and on Vertex as string vs `{seconds,nanos}`.
3. Real inline ceiling (20 MB vs 100 MB) via a controlled oversize request.
4. `mediaProcessing: "STATIC"` accepted by Flash-Lite and Argon; confirm the field name casing in REST (`mediaProcessing`).
5. Whether camelCase is accepted in Interactions bodies (only snake_case is documented).
6. `gemini-3.5-transcribe` on generateContent (`audioTranscriptionConfig`) and what `supportedGenerationMethods` reports.
7. Presence of `Retry-After` / `RetryInfo` on 429/503.
8. Tokens per second of video/audio for the chosen model (compare `countTokens` vs doc figures).

## 10. Sources opened (all fetched 2026-10-15)
- https://ai.google.dev/api/generate-content
- https://ai.google.dev/api/interactions-api
- https://ai.google.dev/api/files
- https://ai.google.dev/api/models
- https://ai.google.dev/api/tokens
- https://ai.google.dev/gemini-api/docs/interactions
- https://ai.google.dev/gemini-api/docs/video-understanding and /generate-content/video-understanding
- https://ai.google.dev/gemini-api/docs/audio and /generate-content/audio
- https://ai.google.dev/gemini-api/docs/transcribe
- https://ai.google.dev/gemini-api/docs/files
- https://ai.google.dev/gemini-api/docs/file-input-methods
- https://ai.google.dev/gemini-api/docs/media-resolution and /generate-content/media-resolution
- https://ai.google.dev/gemini-api/docs/generate-content/thinking
- https://ai.google.dev/gemini-api/docs/generate-content/structured-output
- https://ai.google.dev/gemini-api/docs/gemini-3 , /generate-content/text-generation (temperature note)
- https://ai.google.dev/gemini-api/docs/tokens
- https://ai.google.dev/gemini-api/docs/pricing
- https://ai.google.dev/gemini-api/docs/models and /models/{gemini-4-argon, gemini-3.8-flash, gemini-3.6-flash, gemini-3.5-flash-lite, gemini-3.5-transcribe}
- https://ai.google.dev/gemini-api/docs/api-errors , /generate-content/api-errors , /troubleshooting , /rate-limits
- https://raw.githubusercontent.com/googleapis/js-genai/main/src/_api_client.ts and src/cross/_cross_uploader.ts (SDK retry + chunked upload behaviour)
- Forum: https://discuss.ai.google.dev/t/gemini-3-5-transcribe-documented-custom-vocabulary-diarization-timestamps-configuration-is-rejected-by-the-interactions-api/180240 ,
  https://discuss.ai.google.dev/t/gemini-3-5-transcribe-returns-empty-transcription-http-200-zero-output-tokens-on-all-documented-rest-paths/179937 ,
  https://discuss.ai.google.dev/t/gemini-3-5-transcribe-custom-vocabulary-appears-to-have-no-effect
- Vertex: https://docs.cloud.google.com/gemini-enterprise-agent-platform/resources/locations , .../resources/data-residency , .../models/start ,
  .../reference/models/inference , .../models/start/express-mode/overview
