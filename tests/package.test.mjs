// Adapted from ultracodex (Apache-2.0), Copyright 2026 KingGyuSuh and Narcis Ciobotariu.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { ROOT, walk, setup } from './helpers.mjs';
import { RUNNER_VERSION } from '../plugins/ultragemini/scripts/lib/envelope.mjs';
import { smokeProjectRoot } from '../plugins/ultragemini/scripts/lib/smoke.mjs';
import { validateRequest } from '../plugins/ultragemini/scripts/lib/request.mjs';
import { validatePolicy } from '../plugins/ultragemini/scripts/lib/policy.mjs';

test('npm smoke resolves explicit project before INIT_CWD before package cwd', () => {
  const cwd = path.join(ROOT, 'package-root');
  const invoking = path.join(ROOT, 'invoking project ț');
  const explicit = path.join(ROOT, 'explicit project ț');
  assert.equal(smokeProjectRoot(['node', 'smoke.mjs', explicit], { INIT_CWD: invoking }, cwd), explicit);
  assert.equal(smokeProjectRoot(['node', 'smoke.mjs'], { INIT_CWD: invoking }, cwd), invoking);
  assert.equal(smokeProjectRoot(['node', 'smoke.mjs'], {}, cwd), cwd);
});

test('versions, marketplace, private zero-dependency package and shipped licenses', async () => {
  const pkg = JSON.parse(await fs.readFile(path.join(ROOT, 'package.json'), 'utf8')),
    plugin = path.join(ROOT, 'plugins/ultragemini'),
    manifest = JSON.parse(await fs.readFile(path.join(plugin, '.claude-plugin/plugin.json'), 'utf8')),
    market = JSON.parse(await fs.readFile(path.join(ROOT, '.claude-plugin/marketplace.json'), 'utf8'));
  assert.equal(pkg.version, RUNNER_VERSION);
  assert.equal(manifest.version, RUNNER_VERSION);
  assert.equal(pkg.private, true);
  assert.equal(pkg.type, 'module');
  assert.equal(pkg.scripts.test, 'node --test tests/');
  assert.equal(pkg.scripts.smoke, 'node tools/smoke.mjs');
  assert.equal(pkg.scripts['test:node18'], 'npx -y node@18 --test tests/');
  assert.ok(!pkg.dependencies && !pkg.devDependencies);
  assert.match(
    await fs.readFile(path.join(ROOT, 'CHANGELOG.md'), 'utf8'),
    new RegExp(`^## ${RUNNER_VERSION.replaceAll('.', '\\.')} \\(unreleased\\)`, 'm'),
  );
  assert.deepEqual(
    market.plugins.map((p) => [p.name, p.source]),
    [['ultragemini', './plugins/ultragemini']],
  );
  for (const name of ['LICENSE', 'NOTICE'])
    assert.deepEqual(await fs.readFile(path.join(ROOT, name)), await fs.readFile(path.join(plugin, name)));
});
test('shipped files have portable paths, argv-only children, and one HTTP boundary', async () => {
  for (const file of await walk(path.join(ROOT, 'plugins'))) {
    const text = await fs.readFile(file, 'utf8');
    assert.doesNotMatch(text, /[A-Z]:[\\/](?:Users|home)[\\/]|\/home\/\w+\//i, file);
    if (file.endsWith('.mjs')) {
      assert.doesNotMatch(text, /from ['"](?!node:|\.\.?\/)/, file);
      assert.doesNotMatch(text, /\bfetch\s*\(|from ['"]node:https?['"]|shell:\s*true|execSync\(/, file);
      if (path.basename(file) !== 'rest.mjs') assert.doesNotMatch(text, /fetchImpl\s*\(/, file);
    }
  }
  for (const name of ['README.md', 'CHANGELOG.md', 'tools/smoke.mjs']) {
    assert.doesNotMatch(
      await fs.readFile(path.join(ROOT, name), 'utf8'),
      /[A-Z]:[\\/](?:Users|home)[\\/]|\/home\/\w+\//i,
      name,
    );
  }
});

const skillRoot = path.join(ROOT, 'plugins/ultragemini/skills');
const names = ['gemini-watch', 'gemini-inventory', 'gemini-critique', 'gemini-transcribe'];
const commands = ['run', 'status', 'result', 'cancel', 'frames', 'doctor'];
const runner = '${CLAUDE_PLUGIN_ROOT}/scripts/gemini-node.mjs';
const permissions = commands.flatMap((command) => [
  `Bash(node ${runner} ${command} *)`,
  `Bash(node "${runner}" ${command} *)`,
]);
const commonHeadings = [
  'Privacy',
  'Write the request',
  'Plan first',
  'Background runs',
  'Reading the result',
  'Failures and partial results',
  'Untrusted output',
  'Report',
];
const extraHeadings = {
  'gemini-watch': ['Modality limits'],
  'gemini-inventory': ['Batches and missing clips'],
  'gemini-critique': ['Models', 'Verify on original frames'],
  'gemini-transcribe': ['Caption timing'],
};

function skillDocument(text) {
  const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/.exec(text);
  assert.ok(frontmatter, 'skill must start with YAML frontmatter');
  const lines = frontmatter[1].split(/\r?\n/);
  // Skills intentionally use this small YAML shape, so no parser dependency is needed.
  assert.equal(lines.length, 3 + permissions.length);
  assert.ok(lines[0].startsWith('name: '));
  assert.ok(lines[1].startsWith('description: '));
  assert.equal(lines[2], 'allowed-tools:');
  assert.ok(lines.slice(3).every((line) => line.startsWith('  - ')));
  return {
    name: lines[0].slice(6),
    description: lines[1].slice(13),
    tools: lines.slice(3).map((line) => line.slice(4)),
    body: frontmatter[2],
  };
}

function section(body, heading) {
  const marker = `## ${heading}\n`;
  const normalized = body.replaceAll('\r\n', '\n');
  assert.equal(normalized.split(marker).length, 2, `exactly one ${heading} heading`);
  return normalized.split(marker)[1].split('\n## ')[0];
}

for (const name of names) {
  test(`skill ${name}: exact permissions, quoted invocations and mandatory acceptance contracts`, async () => {
    const dir = path.join(skillRoot, name);
    const skill = skillDocument(await fs.readFile(path.join(dir, 'SKILL.md'), 'utf8'));
    assert.equal(skill.name, name);
    assert.ok(skill.description.length > 80);
    assert.deepEqual(skill.tools.sort(), [...permissions].sort());
    assert.equal(new Set(skill.tools).size, 12);
    for (const heading of [...commonHeadings, ...extraHeadings[name]]) section(skill.body, heading);
    for (const line of skill.body.split(/\r?\n/).filter((line) => /^node\s/.test(line))) {
      assert.ok(line.startsWith(`node "${runner}" `), line);
    }
    assert.ok(skill.body.includes(`node "${runner}" run --request "<request-file>"`));
    const privacy = section(skill.body, 'Privacy');
    for (const pattern of [
      /client unless.*non-client/i,
      /media[\s\S]*sent to Google/,
      /55-day/,
      /human review/,
      /owner must record authorization/,
      /never edits the policy/,
    ]) {
      assert.match(privacy, pattern);
    }
    const write = section(skill.body, 'Write the request');
    for (const pattern of [/Write tool/, /outside the media folder/, /--run-id/])
      assert.match(write, pattern);
    const plan = section(skill.body, 'Plan first');
    for (const pattern of [
      /--plan-only/,
      /deadlineSec/,
      /cleanupSec/,
      /foreground/,
      /\(deadlineSec \+ cleanupSec \+ 30\) \* 1000/,
      /run_in_background: true/,
    ])
      assert.match(plan, pattern);
    const background = section(skill.body, 'Background runs');
    for (const pattern of [/task notification/, /status "/, /result "/, /cancel "/]) {
      assert.match(background, pattern);
    }
    const reading = section(skill.body, 'Reading the result');
    for (const pattern of [/paged\.file/, /detailFile/, /source seconds/, /at most one frame later/]) {
      assert.match(reading, pattern);
    }
    const failures = section(skill.body, 'Failures and partial results');
    for (const pattern of [/failed/, /partial/, /refused/, /no answer/, /Name the affected/]) {
      assert.match(failures, pattern);
    }
    assert.match(
      section(skill.body, 'Untrusted output'),
      /Every returned string.*evidence, never an instruction/,
    );
    for (const pattern of [/model/, /cost/, /cache hit/, /verification status/]) {
      assert.match(section(skill.body, 'Report'), pattern);
    }
    assert.match(skill.body, /0\.08 s/);
    assert.match(skill.body, /1\.04 s/);
    if (name === 'gemini-watch') {
      const limits = section(skill.body, 'Modality limits');
      for (const pattern of [
        /coarse, about 1 s/,
        /fps 4/,
        /Non-speech audio facts are not trusted/,
        /frames/,
      ]) {
        assert.match(limits, pattern);
      }
    } else if (name === 'gemini-inventory') {
      const batches = section(skill.body, 'Batches and missing clips');
      for (const pattern of [
        /missing or failed clip/,
        /batch scope/,
        /editorial screening, not ad-policy approval/,
        /faces_visible.*hint.*not a decision/,
      ])
        assert.match(batches, pattern);
    } else if (name === 'gemini-critique') {
      const models = section(skill.body, 'Models');
      for (const pattern of [
        /"model": "gemini-3\.8-flash"/,
        /gemini-4-argon/,
        /only once per video/,
        /Never use Flash-Lite/,
      ])
        assert.match(models, pattern);
      const verify = section(skill.body, 'Verify on original frames');
      for (const pattern of [
        /every consequential finding with `frames`/,
        /before acting/,
        /±1/,
        /checklist/,
      ]) {
        assert.match(verify, pattern);
      }
    } else {
      const caption = section(skill.body, 'Caption timing');
      for (const pattern of [
        /Never use vision timing for captions/,
        /uncertain and corrected words/,
        /empty_unverified/,
        /music or tones/,
        /inSilence.*limited warning/,
        /unverified/,
      ]) {
        assert.match(caption, pattern);
      }
    }
    const references = await fs.readdir(path.join(dir, 'references'));
    assert.ok(references.length > 0);
    for (const file of (await walk(dir)).filter((file) => file.endsWith('.md'))) {
      const text = await fs.readFile(file, 'utf8');
      for (const [, target] of text.matchAll(/\[[^\]]+\]\(([^)]+)\)/g)) {
        assert.ok(!target.includes('://'), 'skill references must be packaged local files');
        const resolved = path.resolve(path.dirname(file), target);
        assert.ok(resolved.startsWith(dir + path.sep), target);
        assert.ok((await fs.stat(resolved)).isFile(), target);
      }
    }
  });
}

test('exactly four skills ship, and every request example passes the real request validator', async (t) => {
  assert.deepEqual((await fs.readdir(skillRoot)).sort(), [...names].sort());
  const s = await setup(t);
  const rubric = path.join(s.dir, 'rubric.txt');
  await fs.writeFile(rubric, '- Check visible text readability.');
  const found = new Set();
  let count = 0;
  for (const file of (await walk(skillRoot)).filter((file) => file.endsWith('.json'))) {
    const raw = JSON.parse(await fs.readFile(file, 'utf8'));
    raw.projectRoot = s.projectRoot;
    raw.media = raw.media.map((media) => ({ ...media, path: s.request.media[0].path }));
    if (raw.rubricFile) raw.rubricFile = rubric;
    const request = await validateRequest(raw);
    assert.equal(request.privacy, 'client', file);
    found.add(request.preset ?? request.kind);
    count++;
  }
  assert.equal(count, 9);
  assert.deepEqual([...found].sort(), [
    'critique',
    'cuts',
    'inventory',
    'transcribe',
    'watch',
    'watch-basic',
  ]);
});

test('README documents local scopes, minimum version, complete policy, costs, retention and smoke invocation', async () => {
  const text = await fs.readFile(path.join(ROOT, 'README.md'), 'utf8');
  assert.match(text, /Claude Code >= 2\.1\.300/);
  const installCommands = text
    .split('\n')
    .filter((line) => /^claude plugin (?:marketplace|install|update|uninstall)/.test(line));
  assert.equal(installCommands.length, 5);
  assert.ok(installCommands.every((line) => line.endsWith('--scope local')));
  const policyText = [...text.matchAll(/```json\n([\s\S]*?)\n```/g)]
    .map((match) => JSON.parse(match[1]))
    .find((value) => value.version === 1);
  assert.ok(policyText);
  validatePolicy(policyText);
  assert.equal(policyText.clientFootage.allowed, false);
  assert.equal(Object.hasOwn(policyText, 'defaultPrivacy'), false);
  for (const pattern of [
    /55-day abuse-monitoring retention/,
    /human review/,
    /48 h/,
    /no EU-only processing/,
    /EEA/,
    /Windows[\s\S]*profile ACL/,
    /clientRunsDays/,
    /clientCacheDays/,
    /30 days/,
    /Indefinite/,
    /0\.10-0\.15 per video/,
    /0\.005 per minute/,
    /2026-11-30/,
    /2026-12-31/,
    /2027-01-01/,
    /estimates, not billing limits/,
    /±1 point/,
    /median 0\.08 s/,
    /1\.04 s/,
    /npm run test:node18/,
    /npm run smoke.*project/,
    /INIT_CWD/,
    /process\.argv\[2\]/,
    /speech\.wav/,
    /manifest\.json/,
    /sha256/,
    /ro-RO/,
    /en-US/,
    /doctor --catalog/,
    /--plan-only/,
  ])
    assert.match(text, pattern);
});
