// SPDX-License-Identifier: MIT
// Copyright 2025-2026 The LoopScale Authors

import { execFileSync } from 'child_process';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as tar from 'tar';
import ignore, { type Ignore } from 'ignore';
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

/** The ignore files read in each directory, in the order git gives them precedence. */
const IGNORE_FILES = ['.gitignore', '.loopscaleignore'];

/**
 * The rules of one directory's ignore files. `pathOf` turns a path relative to
 * the deploy root into one relative to that directory, or null when the path is
 * not under it, since a pattern is read relative to the file that holds it.
 */
interface IgnoreLevel {
  rules: Ignore;
  pathOf: (rel: string) => string | null;
}

function rulesIn(dir: string, names: string[]): Ignore | null {
  const found = names.map((n) => path.join(dir, n)).filter((f) => fs.existsSync(f));
  if (found.length === 0) return null;
  const rules = ignore();
  for (const file of found) rules.add(fs.readFileSync(file, 'utf-8'));
  return rules;
}

/**
 * The .gitignore files between the repository root and root, and the
 * repository's info/exclude, shallowest first. Outside a repository there are
 * none: no directory above root says what belongs to the project.
 */
function ancestorLevels(root: string): IgnoreLevel[] {
  let top: string;
  try {
    top = fs.realpathSync(gitIn(root, ['rev-parse', '--show-toplevel']));
  } catch {
    return [];
  }
  const real = fs.realpathSync(root);
  const fromTop = path.relative(top, real);
  if (fromTop === '' || fromTop.startsWith('..')) return [];
  const levels: IgnoreLevel[] = [];
  const at = (dir: string, rules: Ignore | null): void => {
    if (!rules) return;
    const prefix = path.relative(dir, real).split(path.sep).join('/');
    levels.push({ rules, pathOf: (rel) => `${prefix}/${rel}` });
  };
  try {
    const exclude = gitIn(root, ['rev-parse', '--git-path', 'info/exclude']);
    at(top, rulesIn(path.dirname(path.resolve(root, exclude)), [path.basename(exclude)]));
  } catch {
    // A repository without info/exclude has nothing to add.
  }
  const parts = fromTop.split(path.sep);
  for (let i = 0; i < parts.length; i++) {
    const dir = path.join(top, ...parts.slice(0, i));
    at(dir, rulesIn(dir, ['.gitignore']));
  }
  return levels;
}

/**
 * Whether rel is ignored, the way git decides it: every level that has a rule
 * for it is read from the shallowest to the deepest, and the last one that
 * matches, ignoring or re-including, wins.
 */
function ignored(levels: IgnoreLevel[], rel: string, isDir: boolean): boolean {
  let out = false;
  for (const level of levels) {
    const p = level.pathOf(rel);
    if (p === null) continue;
    const verdict = level.rules.test(isDir ? `${p}/` : p);
    if (verdict.ignored) out = true;
    else if (verdict.unignored) out = false;
  }
  return out;
}

/** The files a deploy of root uploads, relative to root with forward slashes, sorted. */
export function selectSourceFiles(root: string): string[] {
  const base: IgnoreLevel[] = [
    ...ancestorLevels(root),
    { rules: ignore().add(DEFAULT_IGNORE_PATTERNS), pathOf: (rel) => rel },
  ];
  const files: string[] = [];
  const walk = (dir: string, levels: IgnoreLevel[]): void => {
    const here = path.relative(root, dir).split(path.sep).join('/');
    const rules = rulesIn(dir, IGNORE_FILES);
    if (rules) {
      const pathOf = here === ''
        ? (rel: string) => rel
        : (rel: string) => (rel.startsWith(`${here}/`) ? rel.slice(here.length + 1) : null);
      levels = [...levels, { rules, pathOf }];
    }
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      const rel = path.relative(root, full).split(path.sep).join('/');
      if (ignored(levels, rel, entry.isDirectory())) continue;
      if (entry.isDirectory()) walk(full, levels);
      else if (entry.isFile()) files.push(rel);
    }
  };
  walk(root, base);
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
  // tar reads a name that starts with @ as an archive to append (npm scopes
  // start with one), so every path is given as ./<path>.
  await tar.create(
    { gzip: true, file: archive, cwd: root, portable: true, noDirRecurse: true },
    files.map((f) => `./${f}`),
  );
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
