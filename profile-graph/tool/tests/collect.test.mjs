// SPDX-License-Identifier: MIT
/**
 * @fileoverview Collector tests for Proposal 236 against the fixture tree in
 * tests/fixtures/mini-repo, plus git-history reads against a throwaway repo.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { test } from 'node:test';

import {
  collectAgents,
  collectDocAreas,
  collectGitHistory,
  collectListings,
  collectPackages,
  collectProposals,
  collectProviders,
  collectSkills,
  collectToolkits,
  humanize,
  normalizeStatus,
  parseFrontmatter,
  parseToolFile,
  statsForPath,
  truncate,
  walk,
} from '../lib/collect.mjs';

const FIXTURE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'mini-repo');

function runGit(cwd, args) {
  return execFileSync(
    'git',
    ['-C', cwd, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.com', '-c', 'commit.gpgsign=false', ...args],
    { stdio: 'pipe' }
  );
}

test('parseFrontmatter reads folded blocks, quotes and plain bodies', () => {
  const folded = parseFrontmatter(
    '---\nname: demo\ndescription: >\n  line one\n  line two\n---\n\nbody here\n'
  );
  assert.equal(folded.data.name, 'demo');
  assert.equal(folded.data.description, 'line one line two');
  assert.equal(folded.body.trim(), 'body here');

  const quoted = parseFrontmatter('---\nname: "He said \\"hi\\""\nother: \'single\'\n---\nbody');
  assert.equal(quoted.data.name, 'He said "hi"');
  assert.equal(quoted.data.other, 'single');
  assert.equal(quoted.body, 'body');

  const plain = parseFrontmatter('# Title\n\ntext');
  assert.deepEqual(plain.data, {});
  assert.equal(plain.body, '# Title\n\ntext');

  const unterminated = parseFrontmatter('---\nname: x\n');
  assert.deepEqual(unterminated.data, {});
});

test('parseToolFile extracts slug and name, and rejects non-tools', () => {
  const one = [
    "class WP_MCP_AI_Tool_Demo_One {",
    "\tpublic function get_slug() { return 'demo_one'; }",
    "\tpublic function get_name() { return __( 'Demo One', 'wp-mcp-ai' ); }",
    '}',
  ].join('\n');
  assert.deepEqual(parseToolFile(one, 'one.php'), { slug: 'demo_one', name: 'Demo One' });

  const slugOnly = "function get_slug() {\n\treturn 'demo-two';\n}";
  assert.deepEqual(parseToolFile(slugOnly, 'two.php'), { slug: 'demo-two', name: 'Demo Two' });

  assert.equal(parseToolFile('<?php class Not_A_Tool {}', 'helper.php'), null);
});

test('normalizeStatus maps proposal status lines to the five keys', () => {
  const cases = [
    ['Implemented (2026-12-01)', 'shipped'],
    ['Shipped', 'shipped'],
    ['Merged', 'shipped'],
    ['Partially implemented', 'partial'],
    ['In progress', 'in-progress'],
    ['Implementing', 'in-progress'],
    ['Proposed', 'proposed'],
    ['Awaiting review', 'proposed'],
    ['Research', 'proposed'],
    ['', 'unknown'],
    ['Deferred (2026)', 'unknown'],
  ];
  for (const [raw, expected] of cases) {
    assert.equal(normalizeStatus(raw), expected, `normalizeStatus(${JSON.stringify(raw)})`);
  }
});

test('humanize and truncate keep labels readable', () => {
  assert.equal(humanize('wp-plugin-bootstrap'), 'Wp Plugin Bootstrap');
  assert.equal(humanize(''), '');
  const long = truncate('word '.repeat(100), 40);
  assert.ok(long.length <= 40);
  assert.ok(long.endsWith('word…'));
  assert.equal(truncate('  short   text  '), 'short text');
});

test('collectSkills and collectAgents read frontmatter and paths', async () => {
  const skills = await collectSkills(FIXTURE);
  assert.equal(skills.length, 1);
  assert.deepEqual(skills[0], {
    id: 'skill:demo-skill',
    type: 'skill',
    label: 'Demo Skill',
    summary: 'A fixture skill that exercises folded frontmatter and keeps the em dash — intact.',
    path: '.agents/skills/demo-skill/SKILL.md',
  });

  const agents = await collectAgents(FIXTURE);
  assert.equal(agents.length, 1);
  assert.equal(agents[0].id, 'agent:demo-agent');
  assert.equal(agents[0].label, 'Demo Agent');
  assert.equal(agents[0].summary, 'Fixture agent with a quoted description.');
  assert.equal(agents[0].path, '.github/agents/demo-agent.agent.md');
});

test('collectPackages builds package nodes and only known depends_on edges', async () => {
  const { nodes, edges } = await collectPackages(FIXTURE);
  assert.deepEqual(nodes.map((node) => node.id), ['package:pkg-a', 'package:pkg-b']);
  assert.equal(nodes[0].label, 'pkg-a');
  assert.equal(nodes[0].metrics.package, '@nvdigitalsolutions/pkg-a');
  assert.equal(nodes[0].metrics.version, '1.2.3');
  assert.equal(nodes[0].path, 'packages/pkg-a');
  assert.deepEqual(edges, [{ source: 'package:pkg-a', target: 'package:pkg-b', type: 'depends_on' }]);
});

test('collectToolkits walks recursively and adds the base-tools group', async () => {
  const { nodes, groups, total } = await collectToolkits(FIXTURE);
  assert.equal(total, 5);
  assert.deepEqual(nodes.map((node) => node.id), ['toolkit:base', 'toolkit:demo-tools']);

  const base = nodes.find((node) => node.id === 'toolkit:base');
  assert.equal(base.label, 'Base tools');
  assert.equal(base.metrics.tools, 2);
  assert.deepEqual(groups['toolkit:base'].tools.map((tool) => tool.slug).sort(), ['base_one', 'base_two']);

  const demo = nodes.find((node) => node.id === 'toolkit:demo-tools');
  assert.equal(demo.label, 'Demo Tools');
  assert.equal(demo.metrics.tools, 3, 'nested tool counts, the helper class does not');
  assert.deepEqual(
    groups['toolkit:demo-tools'].tools.map((tool) => tool.slug).sort(),
    ['demo_three', 'demo_one', 'demo-two'].sort()
  );
  assert.equal(
    groups['toolkit:demo-tools'].tools.find((tool) => tool.slug === 'demo-two').name,
    'Demo Two'
  );
});

test('collectProviders derives labels from curated names and slug fallback', async () => {
  const nodes = await collectProviders(FIXTURE);
  assert.deepEqual(nodes.map((node) => node.id), ['provider:custombox', 'provider:openai']);
  assert.equal(nodes[0].label, 'Custombox');
  assert.equal(nodes[1].label, 'OpenAI');
  assert.equal(nodes[1].path, 'includes/infrastructure/providers/class-wp-mcp-ai-openai-provider-client.php');
});

test('collectDocAreas counts markdown files per docs folder', async () => {
  const areas = await collectDocAreas(FIXTURE);
  assert.deepEqual(areas.map((node) => `${node.id}:${node.metrics.files}`), [
    'doc-area:guides:2',
    'doc-area:project:4',
    'doc-area:reference:1',
  ]);
  const files = await walk(path.join(FIXTURE, 'docs'), (name) => name.endsWith('.md'));
  assert.equal(files.length, 7);
});

test('collectProposals groups companion files and links related proposals once', async () => {
  const { nodes, edges } = await collectProposals(FIXTURE);
  assert.deepEqual(nodes.map((node) => node.id), ['proposal:001', 'proposal:002']);

  const first = nodes[0];
  assert.equal(first.label, '001 · First fixture proposal');
  assert.equal(first.status, 'shipped');
  assert.equal(first.created_at, '2026-11-20');
  assert.equal(first.path, 'docs/project/proposals/001-first-proposal-proposal.md');
  assert.equal(first.metrics.files, 2);

  const second = nodes[1];
  assert.equal(second.label, '002 · Second fixture proposal');
  assert.equal(second.status, 'partial');
  assert.equal(second.created_at, '2026-12-20');
  assert.equal(second.metrics.files, 1);

  assert.equal(edges.length, 1);
  assert.equal(edges[0].type, 'related_to');
  assert.deepEqual([edges[0].source, edges[0].target].sort(), ['proposal:001', 'proposal:002']);
});

test('collectListings reads plugin readme headers', async () => {
  const listings = await collectListings(FIXTURE);
  assert.equal(listings.length, 1);
  assert.equal(listings[0].id, 'listing:demo-plugin');
  assert.equal(listings[0].label, 'Demo Plugin');
  assert.equal(listings[0].metrics.version, '1.2.3');
  assert.equal(listings[0].path, 'plugins/demo-plugin');
});

test('collectors tolerate a tree that is missing those folders', async () => {
  const missing = path.join(FIXTURE, 'does-not-exist');
  assert.deepEqual(await collectSkills(missing), []);
  assert.deepEqual(await collectAgents(missing), []);
  assert.deepEqual(await collectProviders(missing), []);
  assert.deepEqual(await collectDocAreas(missing), []);
  assert.deepEqual(await collectListings(missing), []);
  assert.deepEqual(await collectProposals(missing), { nodes: [], edges: [] });
  assert.deepEqual(await collectPackages(missing), { nodes: [], edges: [] });
  const toolkits = await collectToolkits(missing);
  assert.equal(toolkits.total, 0);
  assert.equal(toolkits.nodes.length, 1, 'base tools node still exists');
});

test('statsForPath prefers a file hit and falls back to its directory', () => {
  const history = {
    files: new Map([['docs/note.md', { first: 1, last: 3, heat: 2 }]]),
    dirs: new Map([['docs', { first: 1, last: 3, heat: 2 }]]),
  };
  assert.deepEqual(statsForPath(history, 'docs/note.md'), { first: 1, last: 3, heat: 2 });
  assert.deepEqual(statsForPath(history, 'docs/'), { first: 1, last: 3, heat: 2 }, 'a trailing slash still hits the directory');
  assert.equal(statsForPath(history, 'docs/nested/'), null);
  assert.equal(statsForPath(history, 'docs/missing.md'), null);
  assert.equal(statsForPath(history, ''), null);
});

test('collectGitHistory fails soft outside a git repository', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'nvoos-profile-graph-nogit-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  let inRepo = false;
  try {
    inRepo = runGit(dir, ['rev-parse', '--is-inside-work-tree']).toString().trim() === 'true';
  } catch {
    inRepo = false;
  }
  if (inRepo) {
    t.skip('os.tmpdir() is inside a git repository on this machine');
    return;
  }

  const history = await collectGitHistory(dir, { sinceDays: 90 });
  assert.equal(history.files.size, 0);
  assert.equal(history.dirs.size, 0);
  assert.equal(history.window.commits, 0);
  assert.equal(history.window.from, null);
});

test('collectGitHistory reads first, last and heat from a real repository', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'nvoos-profile-graph-git-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  try {
    runGit(dir, ['init', '--quiet', '-b', 'main']);
  } catch {
    t.skip('git is not available');
    return;
  }
  await mkdir(path.join(dir, 'docs'), { recursive: true });
  await writeFile(path.join(dir, 'docs', 'note.md'), '# one\n');
  runGit(dir, ['add', 'docs/note.md']);
  runGit(dir, ['commit', '--quiet', '-m', 'first']);

  const history = await collectGitHistory(dir, { sinceDays: 90, now: Date.now() });
  assert.equal(history.window.commits, 1);
  assert.ok(history.window.from && history.window.to);

  const file = statsForPath(history, 'docs/note.md');
  assert.ok(file, 'the changed file is recorded');
  assert.equal(file.heat, 1, 'a commit today counts as heat');
  assert.equal(file.first, file.last);

  const dirStats = statsForPath(history, 'docs');
  assert.ok(dirStats, 'ancestor directories are aggregated');
  assert.equal(dirStats.heat, 1);
  assert.equal(statsForPath(history, 'docs/missing.md'), null);
});

// The CI checkout is a blob:none partial clone. Rename detection in `git log`
// reads blob content and turns every missing blob into a lazy promisor fetch,
// which hung the daily workflow; `--no-renames` keeps the read tree-only.
test('collectGitHistory reads a partial clone without lazy blob fetches', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'nvoos-profile-graph-partial-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const origin = path.join(root, 'origin');
  const bare = path.join(root, 'server.git');
  const partial = path.join(root, 'partial');

  try {
    await mkdir(origin, { recursive: true });
    runGit(origin, ['init', '--quiet', '-b', 'main']);
    await writeFile(path.join(origin, 'a.txt'), 'line one\nline two\nline three\n');
    await writeFile(path.join(origin, 'b.txt'), 'other\n');
    runGit(origin, ['add', '-A']);
    runGit(origin, ['commit', '--quiet', '-m', 'one']);
    runGit(origin, ['mv', 'a.txt', 'renamed.txt']);
    await writeFile(path.join(origin, 'renamed.txt'), 'line one\nline two changed\nline three\n');
    runGit(origin, ['add', '-A']);
    runGit(origin, ['commit', '--quiet', '-m', 'two']);

    runGit(root, ['clone', '--quiet', '--bare', origin, bare]);
    runGit(bare, ['config', 'uploadpack.allowFilter', 'true']);
    execFileSync(
      'git',
      ['clone', '--quiet', '--filter=blob:none', '--no-checkout', '--single-branch', pathToFileURL(bare).href, partial],
      { stdio: 'pipe' }
    );
  } catch (error) {
    t.skip(`partial-clone fixture unavailable: ${String(error?.message || error).split('\n')[0]}`);
    return;
  }

  const promisor = execFileSync('git', ['-C', partial, 'config', '--get', 'remote.origin.promisor'], {
    stdio: 'pipe',
  })
    .toString()
    .trim();
  assert.equal(promisor, 'true', 'fixture really is a partial clone');

  const packsBefore = (await readdir(path.join(partial, '.git', 'objects', 'pack'))).sort();
  const history = await collectGitHistory(partial, { sinceDays: 90, now: Date.now() });
  const packsAfter = (await readdir(path.join(partial, '.git', 'objects', 'pack'))).sort();

  assert.deepEqual(packsAfter, packsBefore, 'no promisor fetch created a pack file');
  assert.equal(history.window.commits, 2);
  assert.ok(history.files.has('renamed.txt'), 'the new path is recorded');
  assert.ok(history.files.has('a.txt'), 'a rename counts against the old path too');
});
