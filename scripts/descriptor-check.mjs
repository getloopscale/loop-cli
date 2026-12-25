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
// GITHUB_TOKEN, when set, is sent to the GitHub API.

import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const upstream = JSON.parse(readFileSync(join(root, 'src/descriptor/upstream.json'), 'utf8'));
const commit = process.argv[2] ?? upstream.commit;

// Each local file or directory and the path it is a copy of in loop-runtime.
const SCHEMA = ['src/descriptor/loopscale.schema.json', 'api/internal/descriptor/loopscale.schema.json'];
const CORPUS = ['tests/contract/descriptor-corpus', 'api/internal/descriptor/testdata/corpus'];

const headers = { Accept: 'application/vnd.github+json', 'User-Agent': 'loopscale-descriptor-check' };
if (process.env.GITHUB_TOKEN) headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;

// The git blob id of bytes, which the tree API answers for each file.
const blobId = (bytes) => createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');

const url = `https://api.github.com/repos/${upstream.repository}/git/trees/${commit}?recursive=1`;
const res = await fetch(url, { headers });
if (!res.ok) throw new Error(`GET ${url} answered HTTP ${res.status}`);
const tree = await res.json();
if (tree.truncated) throw new Error(`the tree of ${upstream.repository}@${commit} came back truncated`);
const blobs = new Map(tree.tree.filter((e) => e.type === 'blob').map((e) => [e.path, e.sha]));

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
