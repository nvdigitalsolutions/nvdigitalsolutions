// SPDX-License-Identifier: MIT
/**
 * @fileoverview Reads the NV oOS working tree into raw profile-graph facts.
 *
 * Invariant: every collector is read-only and tolerant — a missing directory
 * yields an empty result, never a throw, so a partial checkout still builds.
 * Parses static source text only; never executes PHP or a config file.
 */

import { execFile } from 'node:child_process';
import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { nodeId, slugify } from './schema.mjs';

const execFileAsync = promisify(execFile);

/** Hard ceiling for the history read, so a pathological clone fails soft. */
const GIT_HISTORY_TIMEOUT_MS = 240000;

async function pathExists(target) {
  try {
    await stat(target);
    return true;
  } catch {
    return false;
  }
}

async function readDirSafe(dir) {
  try {
    return await readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

async function readFileSafe(file) {
  try {
    return await readFile(file, 'utf8');
  } catch {
    return '';
  }
}

/** Recursively list files under `dir` matching `filter(name)` (depth-limited). */
export async function walk(dir, filter = () => true, maxDepth = 8, depth = 0) {
  if (depth > maxDepth) return [];
  const out = [];
  for (const entry of await readDirSafe(dir)) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...(await walk(full, filter, maxDepth, depth + 1)));
    } else if (entry.isFile() && filter(entry.name, full)) {
      out.push(full);
    }
  }
  return out;
}

/** Minimal YAML-subset frontmatter reader (single-level keys + folded blocks). */
export function parseFrontmatter(text) {
  const source = String(text ?? '');
  if (!source.startsWith('---')) return { data: {}, body: source };
  const end = source.indexOf('\n---', 3);
  if (end === -1) return { data: {}, body: source };
  const block = source.slice(3, end).replace(/\r/g, '');
  const body = source.slice(end + 4).replace(/^\r?\n/, '');
  const data = {};
  const lines = block.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const match = /^([A-Za-z0-9_-]+):(?:\s+(.*))?$/.exec(lines[i]);
    if (!match) continue;
    const key = match[1];
    let value = (match[2] ?? '').trim();
    if (value === '>' || value === '|' || value.startsWith('>') || value.startsWith('|')) {
      const folded = [];
      while (i + 1 < lines.length && (/^\s+/.test(lines[i + 1]) || lines[i + 1] === '')) {
        folded.push(lines[i + 1].trim());
        i++;
      }
      value = folded.join(' ').trim();
    } else if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1).replace(/\\"/g, '"');
    }
    data[key] = value;
  }
  return { data, body };
}

/** 180-char summary that never cuts mid-word. */
export function truncate(value, max = 280) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  if (text.length <= max) return text;
  const cut = text.slice(0, max - 1);
  const space = cut.lastIndexOf(' ');
  return `${cut.slice(0, space > max * 0.6 ? space : max - 1)}…`;
}

/** Title-case a slug (`wp-plugin-bootstrap` → `Wp Plugin Bootstrap`). */
export function humanize(slug) {
  return String(slug ?? '')
    .split(/[-_]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ');
}

/** Normalise a proposal `**Status:**` line to one of the five status keys. */
export function normalizeStatus(raw) {
  const text = String(raw ?? '').toLowerCase();
  if (!text) return 'unknown';
  if (/partial|partially|in part/.test(text)) return 'partial';
  if (/implementing|in progress|in[- ]flight|wip|ongoing|\bactive\b|underway/.test(text)) return 'in-progress';
  if (/implement|shipped|deploy|complete|done|validated|landed|adopted|merged|guide followed/.test(text)) return 'shipped';
  if (/propos|draft|pending|awaiting|idea|research|ready for|plan/.test(text)) return 'proposed';
  return 'unknown';
}

export async function collectSkills(repoDir) {
  const root = path.join(repoDir, '.agents', 'skills');
  const nodes = [];
  for (const entry of await readDirSafe(root)) {
    if (!entry.isDirectory()) continue;
    const slug = entry.name;
    const file = path.join(root, slug, 'SKILL.md');
    if (!(await pathExists(file))) continue;
    const { data } = parseFrontmatter(await readFileSafe(file));
    nodes.push({
      id: nodeId('skill', slug),
      type: 'skill',
      label: humanize(data.name || slug),
      summary: truncate(data.description || ''),
      path: `.agents/skills/${slug}/SKILL.md`,
    });
  }
  return nodes;
}

export async function collectAgents(repoDir) {
  const root = path.join(repoDir, '.github', 'agents');
  const nodes = [];
  for (const entry of await readDirSafe(root)) {
    if (!entry.isFile() || !entry.name.endsWith('.agent.md')) continue;
    const slug = entry.name.replace(/\.agent\.md$/, '');
    const { data } = parseFrontmatter(await readFileSafe(path.join(root, entry.name)));
    nodes.push({
      id: nodeId('agent', slug),
      type: 'agent',
      label: data.name || slug,
      summary: truncate(data.description || ''),
      path: `.github/agents/${entry.name}`,
    });
  }
  return nodes;
}

export async function collectPackages(repoDir) {
  const root = path.join(repoDir, 'packages');
  const nodes = [];
  const edges = [];
  const known = new Map();

  for (const entry of await readDirSafe(root)) {
    if (!entry.isDirectory()) continue;
    const manifest = path.join(root, entry.name, 'package.json');
    if (!(await pathExists(manifest))) continue;
    let pkg;
    try {
      pkg = JSON.parse(await readFileSafe(manifest));
    } catch {
      continue;
    }
    const name = String(pkg.name || entry.name);
    const short = name.replace(/^@[^/]+\//, '');
    const id = nodeId('package', short);
    known.set(name, id);
    nodes.push({
      id,
      type: 'package',
      label: short,
      summary: truncate(pkg.description || ''),
      path: `packages/${entry.name}`,
      metrics: { version: pkg.version || '', package: name },
    });
  }

  for (const entry of await readDirSafe(root)) {
    if (!entry.isDirectory()) continue;
    const manifest = path.join(root, entry.name, 'package.json');
    if (!(await pathExists(manifest))) continue;
    let pkg;
    try {
      pkg = JSON.parse(await readFileSafe(manifest));
    } catch {
      continue;
    }
    const fromId = known.get(String(pkg.name || ''));
    if (!fromId) continue;
    const deps = {
      ...(pkg.dependencies || {}),
      ...(pkg.peerDependencies || {}),
      ...(pkg.optionalDependencies || {}),
    };
    for (const dep of Object.keys(deps)) {
      const target = known.get(dep);
      if (target && target !== fromId) {
        edges.push({ source: fromId, target, type: 'depends_on' });
      }
    }
  }

  return { nodes, edges };
}

const GET_SLUG_RE = /function\s+get_slug\s*\(\s*\)\s*\{\s*return\s+['"]([^'"]+)['"]/;
const GET_NAME_RE = /function\s+get_name\s*\(\s*\)\s*\{\s*return\s+(?:__\(\s*)?['"]([^'"]+)['"]/;

/** Parse one PHP tool file into `{ slug, name }`, or null when it is not a tool. */
export function parseToolFile(source, fileName) {
  const text = String(source ?? '');
  const slug = GET_SLUG_RE.exec(text);
  if (!slug) return null;
  const name = GET_NAME_RE.exec(text);
  return {
    slug: slug[1],
    name: name ? name[1] : humanize(slugify(slug[1])),
  };
}

function parseToolsInFiles(files, sources) {
  const tools = [];
  for (let i = 0; i < files.length; i++) {
    const parsed = parseToolFile(sources[i], files[i]);
    if (parsed) tools.push(parsed);
  }
  return tools.sort((a, b) => (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0));
}

export async function collectToolkits(repoDir) {
  const root = path.join(repoDir, 'addons', 'pro', 'includes', 'tools');
  const nodes = [];
  const groups = {};
  let total = 0;

  for (const entry of await readDirSafe(root)) {
    if (!entry.isDirectory()) continue;
    const dir = path.join(root, entry.name);
    const files = await walk(dir, (name) => name.endsWith('.php'));
    const sources = await Promise.all(files.map((file) => readFileSafe(file)));
    const tools = parseToolsInFiles(files, sources);
    const id = nodeId('toolkit', entry.name);
    total += tools.length;
    groups[id] = { label: humanize(entry.name), count: tools.length, tools };
    nodes.push({
      id,
      type: 'toolkit',
      label: humanize(entry.name),
      summary: `${tools.length} ${tools.length === 1 ? 'tool' : 'tools'}`,
      path: `addons/pro/includes/tools/${entry.name}`,
      metrics: { tools: tools.length },
    });
  }

  const baseDir = path.join(repoDir, 'includes', 'tools');
  const baseFiles = await walk(baseDir, (name) => name.endsWith('.php'));
  const baseSources = await Promise.all(baseFiles.map((file) => readFileSafe(file)));
  const baseTools = parseToolsInFiles(baseFiles, baseSources);
  total += baseTools.length;
  groups['toolkit:base'] = { label: 'Base tools', count: baseTools.length, tools: baseTools };
  nodes.push({
    id: 'toolkit:base',
    type: 'toolkit',
    label: 'Base tools',
    summary: `${baseTools.length} tools in NV oOS core`,
    path: 'includes/tools',
    metrics: { tools: baseTools.length },
  });

  nodes.sort((a, b) => (a.id < b.id ? -1 : 1));
  return { nodes, groups, total };
}

const PROVIDER_LABELS = {
  openai: 'OpenAI',
  gemini: 'Google Gemini',
  anthropic: 'Anthropic',
  ollama: 'Ollama',
  'lm-studio': 'LM Studio',
  huggingface: 'Hugging Face',
  cloudflare: 'Cloudflare',
  deepseek: 'DeepSeek',
  baseten: 'Baseten',
  'digitalocean': 'DigitalOcean',
  kimi: 'Kimi',
  nvidia: 'NVIDIA',
  openrouter: 'OpenRouter',
  unsloth: 'Unsloth',
  zai: 'Z.ai',
};

export async function collectProviders(repoDir) {
  const root = path.join(repoDir, 'includes', 'infrastructure', 'providers');
  const nodes = [];
  for (const entry of await readDirSafe(root)) {
    if (!entry.isFile() || !entry.name.endsWith('.php')) continue;
    const match = /^class-wp-mcp-ai-(.+)-provider-client\.php$/.exec(entry.name);
    if (!match) continue;
    const slug = match[1];
    nodes.push({
      id: nodeId('provider', slug),
      type: 'provider',
      label: PROVIDER_LABELS[slug] || humanize(slug),
      summary: 'Model provider client',
      path: `includes/infrastructure/providers/${entry.name}`,
    });
  }
  nodes.sort((a, b) => (a.id < b.id ? -1 : 1));
  return nodes;
}

export async function collectDocAreas(repoDir) {
  const root = path.join(repoDir, 'docs');
  const nodes = [];
  for (const entry of await readDirSafe(root)) {
    if (!entry.isDirectory()) continue;
    const dir = path.join(root, entry.name);
    const files = await walk(dir, (name) => name.endsWith('.md'));
    nodes.push({
      id: nodeId('doc-area', entry.name),
      type: 'doc-area',
      label: entry.name,
      summary: `${files.length} markdown ${files.length === 1 ? 'file' : 'files'}`,
      path: `docs/${entry.name}`,
      metrics: { files: files.length },
    });
  }
  nodes.sort((a, b) => (a.id < b.id ? -1 : 1));
  return nodes;
}

const PROPOSAL_FILE_RE = /^(\d{3})-(.+)\.md$/;

export async function collectProposals(repoDir) {
  const root = path.join(repoDir, 'docs', 'project', 'proposals');
  const files = (await readDirSafe(root))
    .filter((entry) => entry.isFile() && PROPOSAL_FILE_RE.test(entry.name))
    .map((entry) => entry.name)
    .sort();

  const byNumber = new Map();
  for (const file of files) {
    const number = PROPOSAL_FILE_RE.exec(file)[1];
    if (!byNumber.has(number)) byNumber.set(number, []);
    byNumber.get(number).push(file);
  }

  const nodes = [];
  const relations = new Map();

  for (const [number, group] of [...byNumber.entries()].sort()) {
    const primary =
      group.find((f) => f.endsWith('-proposal.md')) || group[0];
    const texts = await Promise.all(group.map((f) => readFileSafe(path.join(root, f))));
    const primaryText = texts[group.indexOf(primary)] || '';

    const heading = /^#\s+(.+)$/m.exec(primaryText);
    let title = heading ? heading[1].trim() : primary;
    title = title
      .replace(/^Proposal\s+\d+\s*[—–-]\s*/i, '')
      .replace(/\s*\(Proposal\s+\d+\)\s*$/i, '')
      .trim();

    const statusMatch = /^\s*(?:-\s*)?\*\*Status:\*\*\s*(.+)$/m.exec(primaryText);
    const dateMatch = /^\s*(?:-\s*)?\*\*Date:\*\*\s*(\d{4}-\d{2}-\d{2})/m.exec(primaryText);

    nodes.push({
      id: nodeId('proposal', number),
      type: 'proposal',
      label: `${number} · ${truncate(title, 46)}`,
      summary: title,
      status: normalizeStatus(statusMatch ? statusMatch[1] : ''),
      ...(dateMatch ? { created_at: dateMatch[1] } : {}),
      path: `docs/project/proposals/${primary}`,
      metrics: { files: group.length, number },
    });

    for (const text of texts) {
      const linkRe = /\]\(\.?\/?(\d{3})-[^)]*\.md\)/g;
      let match;
      while ((match = linkRe.exec(text))) {
        const other = match[1];
        if (other === number) continue;
        const key = number < other ? `${number}|${other}` : `${other}|${number}`;
        relations.set(key, { source: nodeId('proposal', other), target: nodeId('proposal', number) });
      }
    }
  }

  const edges = [...relations.values()].map((pair) => ({ ...pair, type: 'related_to' }));
  return { nodes, edges };
}

export async function collectListings(repoDir) {
  const root = path.join(repoDir, 'plugins');
  const nodes = [];
  for (const entry of await readDirSafe(root)) {
    if (!entry.isDirectory() || !/^[a-z0-9-]+$/.test(entry.name)) continue;
    const readme = path.join(root, entry.name, 'readme.txt');
    if (!(await pathExists(readme))) continue;
    const text = await readFileSafe(readme);
    const title = /^===\s*(.+?)\s*===$/m.exec(text);
    const stable = /^Stable tag:\s*(.+)$/m.exec(text);
    nodes.push({
      id: nodeId('listing', entry.name),
      type: 'listing',
      label: title ? title[1] : entry.name,
      summary: 'WordPress.org plugin listing',
      path: `plugins/${entry.name}`,
      metrics: { version: stable ? stable[1].trim() : '' },
    });
  }
  nodes.sort((a, b) => (a.id < b.id ? -1 : 1));
  return nodes;
}

/**
 * Per-path git history within `sinceDays`: `{ first, last, heat }` where heat
 * is the number of commits touching the path in the last 14 days. Shallow
 * clones simply report what they have — never a fabricated date.
 */
export async function collectGitHistory(repoDir, { sinceDays = 90, now = Date.now() } = {}) {
  const result = { files: new Map(), dirs: new Map(), window: { sinceDays, from: null, to: null, commits: 0 } };
  let stdout = '';
  try {
    const out = await execFileAsync(
      'git',
      [
        '-C',
        repoDir,
        '-c',
        'core.quotepath=false',
        'log',
        `--since=${sinceDays} days ago`,
        // --no-renames is load-bearing in a partial (blob:none) clone: without
        // it rename detection reads blob content, and every missing blob turns
        // into a lazy promisor fetch. The CI checkout is partial, so the daily
        // run hung on this until the flag was added.
        '--no-renames',
        '--format=C%ct',
        '--name-only',
      ],
      { maxBuffer: 64 * 1024 * 1024, timeout: GIT_HISTORY_TIMEOUT_MS }
    );
    stdout = out.stdout || '';
  } catch {
    return result;
  }

  const hotCutoff = Math.floor(now / 1000) - 14 * 86400;
  let current = 0;
  let commits = 0;
  let minTs = Infinity;
  let maxTs = 0;

  const bump = (map, key, ts) => {
    let entry = map.get(key);
    if (!entry) {
      entry = { first: ts, last: ts, heat: 0 };
      map.set(key, entry);
    }
    if (ts < entry.first) entry.first = ts;
    if (ts > entry.last) entry.last = ts;
    if (ts >= hotCutoff) entry.heat += 1;
  };

  const ancestorCache = new Map();
  const ancestors = (filePath) => {
    if (ancestorCache.has(filePath)) return ancestorCache.get(filePath);
    const parts = filePath.split('/');
    const list = [];
    for (let i = 1; i < parts.length; i++) list.push(parts.slice(0, i).join('/'));
    ancestorCache.set(filePath, list);
    return list;
  };

  for (const line of stdout.split('\n')) {
    if (line.startsWith('C') && /^C\d+$/.test(line)) {
      current = Number(line.slice(1));
      commits += 1;
      if (current < minTs) minTs = current;
      if (current > maxTs) maxTs = current;
      continue;
    }
    const filePath = line.trim();
    if (!filePath || !current) continue;
    bump(result.files, filePath, current);
    for (const dir of ancestors(filePath)) bump(result.dirs, dir, current);
  }

  result.window.commits = commits;
  result.window.from = Number.isFinite(minTs) ? new Date(minTs * 1000).toISOString() : null;
  result.window.to = maxTs ? new Date(maxTs * 1000).toISOString() : null;
  return result;
}

/** Resolve git stats for a node path (file or directory, first hit wins on dirs). */
export function statsForPath(history, nodePath) {
  if (!nodePath) return null;
  const file = history.files.get(nodePath);
  if (file) return file;
  return history.dirs.get(String(nodePath).replace(/\/+$/, '')) || null;
}

export function isoFromUnix(ts) {
  return ts ? new Date(ts * 1000).toISOString() : undefined;
}
