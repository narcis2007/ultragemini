/** Small factual-shape fixtures only: the fake makes no claims about the actual uploaded image content. */
export function presetResult(body, ids, prompt) {
  const properties = body.generationConfig.responseJsonSchema.properties ?? {};
  if (properties.cuts)
    return {
      cuts: [2, 4.5].map((t_s) => ({ media_id: ids[0], t_s, transition: 'hard', confidence: 'high' })),
      camera_moves: [],
      uncertainties: [],
    };
  if (properties.evidence)
    return {
      answer: 'Visible fixture footage',
      evidence: [{ media_id: ids[0], start_s: 0, end_s: 1, observation: 'Fixture evidence' }],
      confidence: 'low',
      uncertainties: ['Fake output'],
    };
  if (properties.clips)
    return {
      clips: ids.map((clip_id) => ({
        clip_id,
        content: 'Fixture clip',
        shot_size: 'wide',
        camera_motion: 'static',
        usable_ranges: [{ start_s: 0, end_s: 1, why: 'Visible subject' }],
        issues: [],
        best_moment_s: 0.5,
        people: { present: false, faces_visible: false },
        on_screen_text: [],
        speech_present: false,
        ad_suitability: { suitable: true, concerns: [] },
        notes: 'Unverified fixture evidence',
      })),
      hook_candidates: [{ clip_id: ids[0], start_s: 0, end_s: 1, why: 'Current batch only' }],
      story_ideas: ['Use this batch in input order'],
    };
  if (properties.findings) {
    const rubric = /<RUBRIC>\n([\s\S]*?)\n<\/RUBRIC>/.exec(prompt)?.[1] ?? '';
    const bullets = rubric.split('\n').filter((line) => /^-\s/.test(line));
    const items = bullets.length
      ? bullets.map((line) => line.replace(/^-\s/, ''))
      : rubric.split('\n').filter((line) => line.trim());
    return {
      verdict: 'needs_changes',
      score: 7,
      findings: [
        {
          severity: 'minor',
          category: 'framing',
          start_s: 0,
          end_s: null,
          issue: 'Verify the frame edge',
          fix: 'Inspect an original frame',
          confidence: 'low',
        },
      ],
      strengths: ['Clear fixture subject'],
      checklist: items.map((item) => ({ item, pass: null, note: 'Verify locally' })),
    };
  }
  return { answer: 'yes' };
}
