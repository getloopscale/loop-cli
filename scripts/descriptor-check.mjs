// SPDX-License-Identifier: MIT
// Copyright 2025-2026 The LoopScale Authors

// Checks that the descriptor schema and corpus this package carries are the ones
// loop-runtime holds at the commit src/descriptor/upstream.json names: the same files,
// byte for byte, and no file missing on either side. The CLI and the API read
// loopscale.yaml under that one schema (getloopscale/loop-runtime#1375).
//
//   node scripts/descriptor-check.mjs [commit]
//
// A commit given on the command line is compared instead of the pinned one, so
// `npm run descriptor:check -- develop` tells whether loop-runtime moved since the pin.
//
// Without GITHUB_TOKEN the tree is read with git (a shallow fetch without blobs, then
// `git ls-tree -r`), which has no per-address quota like the unauthenticated GitHub API
// (#151). With GITHUB_TOKEN the tree API is used, with the token.
//
// DESCRIPTOR_UPSTREAM_GIT replaces the git remote (default https://github.com/<repository>),
// and GITHUB_API_URL the API (default https://api.github.com); the tests point them at a
// local repository and server.

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const upstream = JSON.parse(readFileSync(join(root, 'src/descriptor/upstream.json'), 'utf8'));
const commit = process.argv[2] ?? upstream.commit;

// Each local file or directory and the path it is a copy of in loop-runtime.
const SCHEMA = ['src/descriptor/loopscale.schema.json', 'api/internal/descriptor/loopscale.schema.json'];
const CORPUS = ['tests/contract/descriptor-corpus', 'api/internal/descriptor/testdata/corpus'];

// The git blob id of bytes, which git ls-tree and the tree API answer for each file.
const blobId = (bytes) => createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');

// Each file of loop-runtime at the commit and its blob id, read with git.
function treeFromGit() {
  const remote = process.env.DESCRIPTOR_UPSTREAM_GIT || `https://github.com/${upstream.repository}`;
  const dir = mkdtempSync(join(tmpdir(), 'descriptor-check-'));
  const git = (...args) =>
    execFileSync('git', ['-C', dir, ...args], {
      encoding: 'utf8',
      maxBuffer: 256 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    });
  try {
    try {
      git('init', '--quiet', '--bare');
      git('fetch', '--quiet', '--depth', '1', '--filter=blob:none', remote, commit);
    } catch (err) {
      const detail = err.code === 'ENOENT' ? 'git is not installed' : String(err.stderr || err.message).trim();
      throw new Error(`could not fetch ${commit} from ${remote}: ${detail}`);
    }
    const blobs = new Map();
    for (const line of git('ls-tree', '-r', '-z', '--full-tree', commit).split('\0')) {
      // <mode> SP <type> SP <id> TAB <path>
      const m = /^\d+ (\w+) ([0-9a-f]+)\t(.*)$/s.exec(line);
      if (m && m[1] === 'blob') blobs.set(m[3], m[2]);
    }
    return blobs;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// The same, read with the GitHub tree API and GITHUB_TOKEN.
async function treeFromApi() {
  const api = (process.env.GITHUB_API_URL || 'https://api.github.com').replace(/\/+$/, '');
  const headers = {
    Accept: 'application/vnd.github+json',
    'User-Agent': 'loopscale-descriptor-check',
    Authorization: `Bearer ${process.env.GITHUB_TOKEN}`,
  };
  const url = `${api}/repos/${upstream.repository}/git/trees/${commit}?recursive=1`;
  const res = await fetch(url, { headers });
  if (res.status === 403 || res.status === 429) {
    const remaining = res.headers.get('x-ratelimit-remaining');
    const reset = Number(res.headers.get('x-ratelimit-reset'));
    const retryAfter = Number(res.headers.get('retry-after'));
    if (res.status === 429 || remaining === '0' || retryAfter > 0) {
      let when = 'at an unknown time';
      if (reset > 0) when = `at ${new Date(reset * 1000).toISOString()}`;
      else if (retryAfter > 0) when = `in ${retryAfter} seconds`;
      throw new Error(
        `GET ${url} answered HTTP ${res.status}: the GitHub API rate limit is spent, not a drift; it resets ${when}`,
      );
    }
  }
  if (!res.ok) throw new Error(`GET ${url} answered HTTP ${res.status}`);
  const tree = await res.json();
  if (tree.truncated) throw new Error(`the tree of ${upstream.repository}@${commit} came back truncated`);
  return new Map(tree.tree.filter((e) => e.type === 'blob').map((e) => [e.path, e.sha]));
}

const blobs = process.env.GITHUB_TOKEN ? await treeFromApi() : treeFromGit();

const pairs = [SCHEMA];
const local = readdirSync(join(root, CORPUS[0]));
const remote = [...blobs.keys()].filter((p) => p.startsWith(`${CORPUS[1]}/`)).map((p) => p.slice(CORPUS[1].length + 1));
for (const name of [...new Set([...local, ...remote])].sort()) pairs.push([`${CORPUS[0]}/${name}`, `${CORPUS[1]}/${name}`]);

const drift = [];
for (const [mine, theirs] of pairs) {
  const want = blobs.get(theirs);
  let have;
  try {
    have = blobId(readFileSync(join(root, mine)));
  } catch {
    have = undefined;
  }
  if (want === undefined) drift.push(`${mine}: not in loop-runtime (${theirs})`);
  else if (have === undefined) drift.push(`${mine}: missing; loop-runtime has ${theirs}`);
  else if (have !== want) drift.push(`${mine}: differs from loop-runtime ${theirs}`);
}

if (drift.length > 0) {
  console.error(`The descriptor contract differs from ${upstream.repository}@${commit}:`);
  for (const d of drift) console.error(`  ${d}`);
  console.error('Copy the files from loop-runtime and update src/descriptor/upstream.json.');
  process.exit(1);
}
console.log(`The descriptor schema and its ${pairs.length - 1} corpus files match ${upstream.repository}@${commit}.`);
