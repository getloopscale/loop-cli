// SPDX-License-Identifier: MIT
// Copyright 2025-2026 The LoopScale Authors

import { execFileSync } from 'child_process';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as tar from 'tar';
import ignore from 'ignore';
import { findLoopScaleYaml, type LoopScaleYamlResult } from './loopscale-yaml';

/**
 * The source of a deploy is the working tree of the directory that holds the
 * descriptor (loopscale.yaml), as it is on disk: local changes and untracked
 * files included, minus what the defaults below, .gitignore and
 * .loopscaleignore exclude. One selection serves every step that looks at the
 * source, so the sensitive-file warning inspects exactly what is uploaded.
 */

/** Patterns no deploy uploads. */
const DEFAULT_IGNORE_PATTERNS = [
  'node_modules/', '.git/', '.DS_Store', '*.log', 'dist/', 'build/',
  '.next/', '__pycache__/', '*.pyc', '.env', '.env.*', '.env.local',
  'coverage/', '.nyc_output/', '.cache/', 'tmp/', '.turbo/',
];

/** File names that suggest a credential. */
const SENSITIVE_PATTERNS = [
  /\.env$/, /\.env\..+$/, /\.key$/, /\.pem$/, /credentials/i, /secret/i,
  /\.p12$/, /\.pfx$/, /id_rsa/, /id_ed25519/, /\.keystore$/,
];

/** Where the source came from: the commit checked out under it and whether the tree differs from that commit. */
export interface SourceProvenance {
  commit: string | null;
  treeModified: boolean;
}

function ignoreRules(root: string): ReturnType<typeof ignore> {
  const ig = ignore().add(DEFAULT_IGNORE_PATTERNS);
  for (const name of ['.gitignore', '.loopscaleignore']) {
    const file = path.join(root, name);
    if (fs.existsSync(file)) {
      ig.add(fs.readFileSync(file, 'utf-8'));
    }
  }
  return ig;
}

/** The files a deploy of root uploads, relative to root with forward slashes, sorted. */
export function selectSourceFiles(root: string): string[] {
  const ig = ignoreRules(root);
  const files: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      const rel = path.relative(root, full).split(path.sep).join('/');
      if (ig.ignores(entry.isDirectory() ? `${rel}/` : rel)) continue;
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) files.push(rel);
    }
  };
  walk(root);
  return files.sort();
}

/** The selected files whose name suggests a credential. */
export function sensitiveFilesIn(files: string[]): string[] {
  return files.filter((f) => SENSITIVE_PATTERNS.some((p) => p.test(path.posix.basename(f))));
}

/** Packs files (from selectSourceFiles) as a tar.gz in a temporary file and returns its path. */
export async function createSourceArchive(root: string, files: string[]): Promise<string> {
  const archive = path.join(os.tmpdir(), `loopscale-source-${crypto.randomUUID()}.tar.gz`);
  if (files.length === 0) {
    // tar refuses an empty list; the upload refuses an empty project with its own message.
    const { gzipSync } = await import('zlib');
    fs.writeFileSync(archive, gzipSync(Buffer.alloc(1024)), { mode: 0o600 });
    return archive;
  }
  await tar.create({ gzip: true, file: archive, cwd: root, portable: true, noDirRecurse: true }, files);
  return archive;
}

function gitIn(root: string, args: string[]): string {
  return execFileSync('git', ['-C', root, ...args], { encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

/**
 * The commit checked out under root and whether the files under root differ
 * from it. Outside a git repository, or in one with no commit yet, there is no
 * commit and nothing to differ from.
 */
export function getSourceProvenance(root: string): SourceProvenance {
  let commit: string;
  try {
    commit = gitIn(root, ['rev-parse', '--verify', '-q', 'HEAD']);
  } catch {
    return { commit: null, treeModified: false };
  }
  const status = gitIn(root, ['status', '--porcelain', '--untracked-files=normal', '--', '.']);
  return { commit, treeModified: status.length > 0 };
}

/**
 * The descriptor of the project cwd belongs to: the nearest loopscale.yaml at
 * or above cwd, up to the repository root when cwd is in one, else up to the
 * filesystem root. The directory that holds it is the root of the deploy.
 */
export function findDeployDescriptor(cwd: string): LoopScaleYamlResult | null {
  let stop: string;
  try {
    stop = gitIn(cwd, ['rev-parse', '--show-toplevel']);
  } catch {
    stop = path.parse(path.resolve(cwd)).root;
  }
  return findLoopScaleYaml(path.resolve(cwd), stop);
}
