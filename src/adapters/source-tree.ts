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
 * files included, minus environment files and what the defaults below,
 * .gitignore, .loopscaleignore and the repository's info/exclude exclude
 * (SourceRules). One selection serves every step that looks at the
 * source, so the sensitive-file warning inspects exactly what is uploaded.
 */

/** Patterns no deploy uploads unless a project rule re-includes them. */
const DEFAULT_IGNORE_PATTERNS = [
  'node_modules/', '.git/', '.DS_Store', '*.log', 'dist/', 'build/',
  '.next/', '__pycache__/', '*.pyc',
  'coverage/', '.nyc_output/', '.cache/', 'tmp/', '.turbo/',
];

/**
 * An environment file (.env, .env.production, .ENV): never uploaded, whatever
 * the case of its name, the repository's core.ignorecase or a rule that
 * re-includes it. It holds the secrets a deploy sets through the platform.
 */
const ENV_FILE = /^\.env(\..+)?$/i;

/** File names that suggest a credential, whatever their case. */
const SENSITIVE_PATTERNS = [
  ENV_FILE, /\.key$/i, /\.pem$/i, /credentials/i, /secret/i,
  /\.p12$/i, /\.pfx$/i, /id_rsa/i, /id_ed25519/i, /\.keystore$/i,
];

/** Whether git reported a failure as the absence the caller expects. */
type ExpectedAbsence = (err: GitError) => boolean;

interface GitError extends Error {
  status?: number | null;
  code?: string;
  stderr?: string | Buffer;
}

/** git is not installed: the deploy works without it, as outside a repository. */
function gitMissing(err: GitError): boolean {
  return err.code === 'ENOENT';
}

/** root is not in a git repository. */
const notARepository: ExpectedAbsence = (err) =>
  gitMissing(err) || (err.status === 128 && String(err.stderr ?? '').includes('not a git repository'));

/** A file that does not exist; any other failure to read it is thrown. */
function readIfPresent(file: string): string | null {
  try {
    return fs.readFileSync(file, 'utf-8');
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return null;
    throw err;
  }
}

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

/** The repository root lies in, as far as the selection needs it. */
interface Repository {
  top: string;
  /** root relative to top, with forward slashes; '' when root is the top. */
  fromTop: string;
  /** core.ignorecase: whether patterns match regardless of case. */
  ignorecase: boolean;
  /** The repository's info/exclude file, which may not exist. */
  exclude: string;
}

function gitIn(root: string, args: string[]): string {
  return gitRaw(root, args).trim();
}

/** git's output as is, for -z output whose names may end in spaces. */
function gitRaw(root: string, args: string[]): string {
  return execFileSync('git', ['-C', root, ...args], {
    encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 256 * 1024 * 1024,
    // git's messages in English, so an expected absence is told from a failure.
    env: { ...process.env, LC_ALL: 'C', LANGUAGE: '' },
  });
}

/** git's answer, or null when it failed with the absence the caller expects; any other failure is thrown. */
function gitUnless(root: string, args: string[], absent: ExpectedAbsence): string | null {
  try {
    return gitIn(root, args);
  } catch (err) {
    if (absent(err as GitError)) return null;
    throw err;
  }
}

/** The NUL-separated names of a git -z command. */
function gitNames(root: string, args: string[]): string[] {
  return gitRaw(root, args).split('\0').filter((n) => n !== '');
}

/** A boolean git setting, false when unset as git reads it; any other failure is thrown. */
function gitFlag(root: string, name: string): boolean {
  try {
    return gitIn(root, ['config', '--bool', '--get', name]) === 'true';
  } catch (err) {
    if ((err as { status?: number }).status === 1) return false; // unset
    throw err;
  }
}

/** The repository root is in, or null outside one (or when root is not under its top). */
function repositoryOf(root: string): Repository | null {
  const shown = gitUnless(root, ['rev-parse', '--show-toplevel'], notARepository);
  if (shown === null) return null;
  const top = fs.realpathSync(shown);
  const fromTop = path.relative(top, fs.realpathSync(root));
  if (fromTop.startsWith('..') || path.isAbsolute(fromTop)) return null;
  return {
    top,
    fromTop: fromTop.split(path.sep).join('/'),
    ignorecase: gitFlag(root, 'core.ignorecase'),
    exclude: path.resolve(root, gitIn(root, ['rev-parse', '--git-path', 'info/exclude'])),
  };
}

/** The rules of the named files that exist; a file that exists and cannot be read fails. */
function rulesIn(dir: string, names: string[], ignorecase: boolean): Ignore | null {
  const found = names.map((n) => readIfPresent(path.join(dir, n))).filter((text): text is string => text !== null);
  if (found.length === 0) return null;
  const rules = ignore({ ignorecase });
  for (const text of found) rules.add(text);
  return rules;
}

/** Reads a path relative to the deploy root as relative to a directory prefix away above it. */
function under(prefix: string): (rel: string) => string {
  return prefix === '' ? (rel) => rel : (rel) => `${prefix}/${rel}`;
}

/**
 * The rules a deploy of root applies, the way git applies the repository's own:
 * info/exclude, then each .gitignore from the repository root down to root, then
 * in every directory of the project its .gitignore and .loopscaleignore, and the
 * defaults. The user's global excludes (core.excludesFile) are not read: they are
 * personal and must not decide what a project deploys. A .git entry, file or
 * directory, is never uploaded, whatever a rule says.
 */
class SourceRules {
  private readonly base: IgnoreLevel[];
  private readonly ignorecase: boolean;
  private readonly byDir = new Map<string, IgnoreLevel[]>();

  constructor(private readonly root: string) {
    const repo = repositoryOf(root);
    this.ignorecase = repo?.ignorecase ?? false;
    this.base = [];
    if (repo) {
      const exclude = rulesIn(path.dirname(repo.exclude), [path.basename(repo.exclude)], this.ignorecase);
      if (exclude) this.base.push({ rules: exclude, pathOf: under(repo.fromTop) });
      // The .gitignore of every directory above root; root's own is read with the project's.
      const parts = repo.fromTop === '' ? [] : repo.fromTop.split('/');
      for (let i = 0; i < parts.length; i++) {
        const rules = rulesIn(path.join(repo.top, ...parts.slice(0, i)), ['.gitignore'], this.ignorecase);
        if (rules) this.base.push({ rules, pathOf: under(parts.slice(i).join('/')) });
      }
    }
    this.base.push({ rules: ignore({ ignorecase: this.ignorecase }).add(DEFAULT_IGNORE_PATTERNS), pathOf: (rel) => rel });
  }

  /** The levels that apply to the entries of a directory, relative to root ('' for root). */
  levelsOf(dir: string): IgnoreLevel[] {
    const known = this.byDir.get(dir);
    if (known) return known;
    const parent = dir === '' ? this.base : this.levelsOf(path.posix.dirname(dir) === '.' ? '' : path.posix.dirname(dir));
    const rules = rulesIn(path.join(this.root, ...dir.split('/').filter(Boolean)), IGNORE_FILES, this.ignorecase);
    const levels = rules
      ? [...parent, { rules, pathOf: dir === '' ? (rel: string) => rel : (rel: string) => (rel.startsWith(`${dir}/`) ? rel.slice(dir.length + 1) : null) }]
      : parent;
    this.byDir.set(dir, levels);
    return levels;
  }

  /** Whether rel, or a directory above it, is left out of the upload. */
  excluded(rel: string, isDir: boolean): boolean {
    const parts = rel.split('/');
    for (let i = 0; i < parts.length; i++) {
      if (parts[i] === '.git' || ENV_FILE.test(parts[i])) return true;
      const dir = parts.slice(0, i).join('/');
      const at = parts.slice(0, i + 1).join('/');
      if (matches(this.levelsOf(dir), at, i < parts.length - 1 || isDir)) return true;
    }
    return false;
  }
}

/**
 * Whether rel is ignored, the way git decides it: every level that has a rule
 * for it is read from the shallowest to the deepest, and the last one that
 * matches, ignoring or re-including, wins.
 */
function matches(levels: IgnoreLevel[], rel: string, isDir: boolean): boolean {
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
  const rules = new SourceRules(root);
  const files: string[] = [];
  const walk = (dir: string): void => {
    const here = path.relative(root, dir).split(path.sep).join('/');
    const levels = rules.levelsOf(here);
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      // Repository metadata: a directory, or the file a linked worktree or a submodule has.
      if (entry.name === '.git' || ENV_FILE.test(entry.name)) continue;
      const full = path.join(dir, entry.name);
      const rel = path.relative(root, full).split(path.sep).join('/');
      if (matches(levels, rel, entry.isDirectory())) continue;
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
  // tar reads a name that starts with @ as an archive to append (npm scopes
  // start with one), so every path is given as ./<path>.
  await tar.create(
    // noMtime: the bytes depend on the files' content and names, not on when they were touched.
    { gzip: true, file: archive, cwd: root, portable: true, noMtime: true, noDirRecurse: true },
    files.map((f) => `./${f}`),
  );
  return archive;
}

/** A file of an archive: git's blob id of its bytes and whether it is executable. */
interface PackedFile {
  blob: string;
  executable: boolean;
}

/** The files of an archive from createSourceArchive, by path relative to the deploy root. */
async function packedFiles(archive: string): Promise<Map<string, PackedFile>> {
  const files = new Map<string, PackedFile>();
  await tar.t({
    file: archive,
    // tar awaits the promise before it reads the next entry.
    onReadEntry: async (entry) => {
      const bytes = await entry.bytes();
      const blob = crypto.createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
      files.set(entry.path.replace(/^\.\//, ''), { blob, executable: ((entry.mode ?? 0) & 0o111) !== 0 });
    },
  });
  return files;
}

/** A file of a commit's tree under root: its mode and object id. */
interface CommittedFile {
  mode: string;
  object: string;
}

/** The files of commit under root, by path relative to root. */
function committedFiles(root: string, commit: string): Map<string, CommittedFile> {
  const files = new Map<string, CommittedFile>();
  for (const line of gitNames(root, ['ls-tree', '-r', '-z', commit, '--', '.'])) {
    const tab = line.indexOf('\t');
    const [mode, , object] = line.slice(0, tab).split(' ');
    files.set(line.slice(tab + 1), { mode, object });
  }
  return files;
}

/**
 * The commit checked out under root and whether the archive a deploy uploads
 * (createSourceArchive of files, the selection) differs from it. The commit is
 * resolved once and every comparison reads its tree: a packed file the commit
 * does not have, or has with other bytes or another executable bit, or a file
 * of the commit under root that the rules would upload and the archive lacks
 * (deleted, or not a regular file). The bytes compared are the archive's, so
 * neither git's index flags (assume-unchanged, core.fileMode) nor a change on
 * disk after the pack decide it. What the rules leave out changes nothing. A
 * submodule's files are not in the commit, so a project with one is reported
 * modified. Outside a git repository, or in one with no commit yet, there is no
 * commit and nothing to differ from.
 */
export async function getSourceProvenance(root: string, files: string[], archive: string): Promise<SourceProvenance> {
  // --verify -q exits 1, silently, when HEAD names no commit yet.
  const commit = gitUnless(root, ['rev-parse', '--verify', '-q', 'HEAD^{commit}'],
    (err) => notARepository(err) || err.status === 1);
  if (commit === null) return { commit: null, treeModified: false };
  const packed = await packedFiles(archive);
  const committed = committedFiles(root, commit);
  const selected = new Set(files);
  const rules = new SourceRules(root);
  const treeModified = [...packed].some(([name, file]) => {
    const was = committed.get(name);
    return was === undefined || was.object !== file.blob || (was.mode === '100755') !== file.executable;
  })
    || packed.size !== selected.size
    || [...committed.keys()].some((f) => !packed.has(f) && !rules.excluded(f, false));
  return { commit, treeModified };
}

/**
 * The descriptor of the project cwd belongs to: the nearest loopscale.yaml at
 * or above cwd, up to the repository root when cwd is in one, else up to the
 * filesystem root. The directory that holds it is the root of the deploy.
 */
export function findDeployDescriptor(cwd: string): LoopScaleYamlResult | null {
  const stop = gitUnless(cwd, ['rev-parse', '--show-toplevel'], notARepository)
    ?? path.parse(path.resolve(cwd)).root;
  return findLoopScaleYaml(path.resolve(cwd), stop);
}
