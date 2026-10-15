import { requireThat, UGError } from './errors.mjs';
import { validateInstance } from './schema.mjs';

/** Normalize Romanian text without altering the original evidence retained alongside it. */
export function normalizeTranscript(text) {
  requireThat(typeof text === 'string', 'transcript text must be a string', 'provider_output', 1);
  return text.normalize('NFC').replace(/[şţŞŢ]/g, (letter) => ({ ş: 'ș', ţ: 'ț', Ş: 'Ș', Ţ: 'Ț' })[letter]);
}
const fold = (text) =>
  normalizeTranscript(text)
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '');

/** Validate word order and spans before aliases can combine or split any provider words. */
export function validateWordOrder(words) {
  let prior = -Infinity;
  for (const word of words) {
    requireThat(
      typeof word.text === 'string' && Number.isFinite(word.start_s) && Number.isFinite(word.end_s),
      'invalid transcript word',
      'provider_output',
      1,
    );
    if (word.start_s > word.end_s || word.start_s < prior - 0.05) {
      throw new UGError('semantic_invalid', 'invalid word range or decreasing word starts');
    }
    prior = word.start_s;
  }
}

/** Apply explicit whole-word aliases and retain the original timing span, split by character length. */
export function applyGlossary(words, glossary = []) {
  const aliases = glossary
    .map((alias, index) => ({
      ...alias,
      index,
      parts: alias.from.trim().split(/\s+/u).map(fold),
    }))
    .sort((a, b) => b.parts.length - a.parts.length || a.index - b.index);
  const output = [],
    corrections = [];
  for (let index = 0; index < words.length;) {
    const alias = aliases.find((candidate) =>
      candidate.parts.every(
        (part, offset) => words[index + offset] && fold(words[index + offset].text) === part,
      ),
    );
    if (!alias) {
      output.push({ ...words[index++] });
      continue;
    }
    const source = words.slice(index, index + alias.parts.length);
    const start = source[0].start_s,
      end = source.at(-1).end_s;
    requireThat(end >= start, 'glossary span is reversed', 'semantic_invalid', 1);
    const parts = normalizeTranscript(alias.to).trim().split(/\s+/u);
    const total = parts.reduce((sum, part) => sum + [...part].length, 0);
    let used = 0;
    corrections.push({
      from: source.map((word) => word.text).join(' '),
      to: parts.join(' '),
      start_s: start,
      end_s: end,
      word_index: output.length,
      word_count: parts.length,
    });
    for (const [partIndex, text] of parts.entries()) {
      const start_s = start + ((end - start) * used) / total;
      used += [...text].length;
      output.push({
        text,
        start_s,
        end_s: partIndex === parts.length - 1 ? end : start + ((end - start) * used) / total,
        corrected: true,
      });
    }
    index += source.length;
  }
  return { words: output, corrections };
}

/** Build unverified transcript evidence, using local measurements for the three explicit outcomes. */
export function postprocessTranscript(raw, request, audio) {
  const rawText = raw.text ?? '';
  const rawWords = (raw.words ?? []).map((word) => ({
    ...word,
    start_s: word.start_s ?? word.startSec,
    end_s: word.end_s ?? word.endSec,
  }));
  validateWordOrder(rawWords);
  const normalized = rawWords.map((word) => ({
    text: normalizeTranscript(word.text),
    start_s: word.start_s,
    end_s: word.end_s,
  }));
  const corrected = applyGlossary(normalized, request.glossary);
  let byteOffset = 0;
  const words = corrected.words.map((word) => {
    const midpoint = (word.start_s + word.end_s) / 2;
    const start_index = byteOffset;
    byteOffset += Buffer.byteLength(word.text);
    const end_index = byteOffset;
    byteOffset++;
    return {
      ...word,
      inSilence: audio.silences.some((s) => midpoint >= s.start_s && midpoint <= s.end_s),
      verification: 'unverified',
      start_index,
      end_index,
    };
  });
  const silent = audio.truePeakDbfs === '-inf' || audio.truePeakDbfs < -50;
  const outcome = words.length ? 'words' : silent ? 'no_speech_confirmed' : 'empty_unverified';
  const warnings = [];
  if (outcome === 'empty_unverified') {
    warnings.push({ code: 'review_required', detail: 'audio present without words' });
  }
  if (words.some((word) => word.inSilence)) {
    warnings.push({ code: 'in_silence', detail: 'words overlap measured silence' });
  }
  const analysis = {
    outcome,
    language: request.language,
    text: words.map((word) => word.text).join(' '),
    words,
    rawText,
    rawWords,
    corrections: corrected.corrections,
    silences: audio.silences,
  };
  validateTranscript(analysis);
  return { analysis, warnings, cacheable: outcome !== 'empty_unverified' };
}

/** Validate the bounded internal transcript contract, independent of provider JSON schema support. */
export function validateTranscript(value) {
  validateInstance(value);
  requireThat(
    ['words', 'no_speech_confirmed', 'empty_unverified'].includes(value.outcome) &&
      ['ro-RO', 'en-US'].includes(value.language) &&
      typeof value.text === 'string' &&
      typeof value.rawText === 'string' &&
      ['words', 'rawWords', 'corrections', 'silences'].every((field) => Array.isArray(value[field])),
    'invalid transcript result',
    'schema_mismatch',
    1,
  );
  validateWordOrder(value.words);
  const hasWords = value.words.length > 0;
  requireThat((value.outcome === 'words') === hasWords, 'invalid transcript outcome', 'schema_mismatch', 1);
  for (const word of value.words) {
    requireThat(
      word.verification === 'unverified' && typeof word.inSilence === 'boolean',
      'invalid word evidence flags',
      'schema_mismatch',
      1,
    );
  }
  return value;
}
