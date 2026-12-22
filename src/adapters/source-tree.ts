// SPDX-License-Identifier: MIT
// Copyright 2025-2026 The LoopScale Authors

import { execFileSync } from 'child_process';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import * as tar from 'tar';
import type { CreateFS } from 'tar';
import ignore, { type Ignore } from 'ignore';
import { findLoopScaleYaml, type LoopScaleYamlResult } from './loopscale-yaml';
import { SOURCE_TREE_LIMITS, type SourceTreeLimits } from '../config/constants';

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
const ENV_FILE = /^\.env(?:\.|$)/i;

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

/**
 * root is not in a git repository: git looked up every parent and found none.
 * A .git that points at a repository that is not there is not that, and fails.
 */
const notARepository: ExpectedAbsence = (err) =>
  gitMissing(err) || (err.status === 128
    && /not a git repository \(or any (of the parent directories|parent up to mount point)/.test(String(err.stderr ?? '')));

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

/** git's one-line answer without its line terminator: a name may end in spaces. */
function gitIn(root: string, args: string[]): string {
  return gitRaw(root, args).replace(/\r?\n$/, '');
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
  if (fromTop === '..' || fromTop.startsWith(`..${path.sep}`) || path.isAbsolute(fromTop)) return null;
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
  /**
   * Whether a directory above root, or root itself, is excluded by the rules
   * above it. git does not look inside an excluded directory, so no rule under
   * it takes a file back: nothing under root is uploaded.
   */
  readonly rootExcluded: boolean;
  private readonly ignorecase: boolean;
  private readonly byDir = new Map<string, IgnoreLevel[]>();
  /** Once the selection is made, no ignore file is read again. */
  private frozen = false;

  constructor(private readonly root: string) {
    const repo = repositoryOf(root);
    this.ignorecase = repo?.ignorecase ?? false;
    this.base = [];
    let rootExcluded = false;
    if (repo) {
      const exclude = rulesIn(path.dirname(repo.exclude), [path.basename(repo.exclude)], this.ignorecase);
      // The levels above root, each with the depth (from the top) of the directory that holds it.
      const above: { rules: Ignore; depth: number }[] = exclude ? [{ rules: exclude, depth: 0 }] : [];
      if (exclude) this.base.push({ rules: exclude, pathOf: under(repo.fromTop) });
      // The .gitignore of every directory above root; root's own is read with the project's.
      const parts = repo.fromTop === '' ? [] : repo.fromTop.split('/');
      for (let i = 0; i < parts.length; i++) {
        const rules = rulesIn(path.join(repo.top, ...parts.slice(0, i)), ['.gitignore'], this.ignorecase);
        if (rules) {
          this.base.push({ rules, pathOf: under(parts.slice(i).join('/')) });
          above.push({ rules, depth: i });
        }
        // The directory at depth i + 1 on the way down to root (root itself last),
        // read by every level above it as git reads it before it descends.
        const dir = parts.slice(0, i + 1);
        const levels = above.map((l) => ({ rules: l.rules, pathOf: () => dir.slice(l.depth).join('/') }));
        if (matches(levels, '', true)) rootExcluded = true;
      }
    }
    this.rootExcluded = rootExcluded;
    this.base.push({ rules: ignore({ ignorecase: this.ignorecase }).add(DEFAULT_IGNORE_PATTERNS), pathOf: (rel) => rel });
  }

  /** The levels that apply to the entries of a directory, relative to root ('' for root). */
  levelsOf(dir: string): IgnoreLevel[] {
    const known = this.byDir.get(dir);
    if (known) return known;
    const parent = dir === '' ? this.base : this.levelsOf(path.posix.dirname(dir) === '.' ? '' : path.posix.dirname(dir));
    // A directory the selection did not read had no ignore file then: it did
    // not exist, or a rule above it already left it out.
    const rules = this.frozen ? null : rulesIn(path.join(this.root, ...dir.split('/').filter(Boolean)), IGNORE_FILES, this.ignorecase);
    const levels = rules
      ? [...parent, { rules, pathOf: dir === '' ? (rel: string) => rel : (rel: string) => (rel.startsWith(`${dir}/`) ? rel.slice(dir.length + 1) : null) }]
      : parent;
    this.byDir.set(dir, levels);
    return levels;
  }

  /** Keeps the rules read so far as the only ones: nothing on disk is read again. */
  freeze(): void {
    this.frozen = true;
  }

  /** Whether rel, or a directory above it, is left out of the upload. */
  excluded(rel: string, isDir: boolean): boolean {
    if (this.rootExcluded) return true;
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

/**
 * What a deploy of root uploads: the files, relative to root with forward
 * slashes, sorted, and the decision the rules made, as they were when the
 * files were selected. A rule changed on disk afterwards changes neither.
 */
export interface SourceSelection {
  readonly files: string[];
  /** Whether the rules read for the selection leave rel, a file, out. */
  excludes(rel: string): boolean;
}

/** Selects the files a deploy of root uploads. */
export function selectSource(root: string): SourceSelection {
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
  if (!rules.rootExcluded) walk(root);
  rules.freeze();
  return { files: files.sort(), excludes: (rel) => rules.excluded(rel, false) };
}

/** The selected files whose name suggests a credential. */
export function sensitiveFilesIn(files: string[]): string[] {
  return files.filter((f) => SENSITIVE_PATTERNS.some((p) => p.test(path.posix.basename(f))));
}

/** A file of an archive: git's blob ids of its bytes and whether it is executable. */
export interface PackedFile {
  sha1: string;
  sha256: string;
  executable: boolean;
}

/**
 * A packed source: the tar.gz, in a directory of its own that only this user
 * can read, the files it holds, and the removal of both.
 */
export interface SourceArchive {
  readonly path: string;
  /** The archive's size in bytes, compressed. */
  readonly size: number;
  /** Every entry of the archive, a regular file, by path relative to the deploy root. */
  readonly files: ReadonlyMap<string, PackedFile>;
  /** Removes the archive and its directory; one already gone is not an error, any other failure is thrown. */
  dispose(): void;
}

/** Why a pack was refused, with the code the deploy exits with. */
export class SourceArchiveError extends Error {
  constructor(message: string, readonly code: 'SOURCE_CHANGED' | 'BUNDLE_TOO_LARGE') {
    super(message);
    this.name = 'SourceArchiveError';
  }
}

/** Removes target and what it holds. A target already gone is not an error; any other failure is thrown. */
export function removeIfPresent(target: string): void {
  try {
    fs.rmSync(target, { recursive: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
}

/**
 * Packs the files of a selection (selectSource) as a tar.gz and checks that the
 * archive holds exactly those files, each a regular file. A selected file that
 * is gone, cannot be read, or is no longer a regular file fails the pack (tar's
 * strict mode and the check after it), and a file with other hard links is
 * packed as a regular file, since the platform does not extract links.
 *
 * The archive is written with mode 0600 in a directory made by mkdtemp (0700),
 * and a pack that fails removes what it wrote before the error reaches the
 * caller. tmpRoot is where the directory is made, the system's temporary
 * directory by default.
 *
 * The archive is read back as a stream, entry by entry, and refused with
 * BUNDLE_TOO_LARGE past what the platform extracts (limits, by default
 * SOURCE_TREE_LIMITS), before it leaves the machine.
 */
export async function createSourceArchive(
  root: string, files: string[], tmpRoot: string = os.tmpdir(), limits: SourceTreeLimits = SOURCE_TREE_LIMITS,
): Promise<SourceArchive> {
  const dir = fs.mkdtempSync(path.join(tmpRoot, 'loopscale-source-'));
  const archive = path.join(dir, 'source.tar.gz');
  let packed: Map<string, PackedFile>;
  let size: number;
  try {
    await packInto(archive, root, files);
    // An empty selection is a gzip of one empty block, which holds no entry to read.
    packed = files.length === 0 ? new Map() : await packedFiles(archive, limits);
    requireSelection(packed, files);
    size = fs.statSync(archive).size;
  } catch (err) {
    removeIfPresent(dir);
    throw err;
  }
  return { path: archive, size, files: packed, dispose: () => removeIfPresent(dir) };
}

/**
 * The filesystem tar reads the selection through. lstat reports one link for
 * every file, so tar never turns a second name of the same inode into a Link
 * entry: each selected file is packed with its own bytes.
 */
const packFs = {
  open: fsp.open,
  stat: fsp.stat,
  readdir: fsp.readdir,
  readlink: fsp.readlink,
  lstat: async (target: string, options?: { bigint: true }) => {
    if (options) return fsp.lstat(target, options);
    const stat = await fsp.lstat(target);
    return Object.create(stat, { nlink: { value: 1 } }) as fs.Stats;
  },
} as unknown as CreateFS;

async function packInto(archive: string, root: string, files: string[]): Promise<void> {
  if (files.length === 0) {
    // tar refuses an empty list; the upload refuses an empty project with its own message.
    const { gzipSync } = await import('zlib');
    fs.writeFileSync(archive, gzipSync(Buffer.alloc(1024)), { mode: 0o600, flag: 'wx' });
    return;
  }
  // tar reads a name that starts with @ as an archive to append (npm scopes
  // start with one), so every path is given as ./<path>.
  await tar.create(
    {
      gzip: true, file: archive, mode: 0o600, cwd: root, portable: true, noDirRecurse: true,
      // noMtime: the bytes depend on the files' content and names, not on when they were touched.
      noMtime: true,
      // A file that vanishes or changes while it is read fails the pack instead of being left out.
      strict: true,
      fs: packFs,
    },
    files.map((f) => `./${f}`),
  );
}

/**
 * The entries of an archive, read as a stream: no entry is held in memory, and
 * the limits are checked from each header before its body is read.
 */
async function packedFiles(archive: string, limits: SourceTreeLimits): Promise<Map<string, PackedFile>> {
  const files = new Map<string, PackedFile>();
  // The directories the files sit in: the platform's canonical archive names
  // each one, and counts it against the same entry limit as the files.
  const directories = new Set<string>();
  let total = 0;
  await tar.t({
    file: archive,
    strict: true,
    // tar awaits the promise before it reads the next entry.
    onReadEntry: async (entry) => {
      const name = entry.path.replace(/^\.\//, '');
      if (entry.type !== 'File') {
        throw new SourceArchiveError(`${name} was packed as a ${entry.type}, not a regular file: it changed while the deploy read it. Run the deploy again.`, 'SOURCE_CHANGED');
      }
      if (files.has(name)) {
        throw new SourceArchiveError(`${name} is in the archive twice.`, 'SOURCE_CHANGED');
      }
      const size = entry.size ?? 0;
      total += size;
      for (let dir = path.posix.dirname(name); dir !== '.' && !directories.has(dir); dir = path.posix.dirname(dir)) {
        directories.add(dir);
      }
      if (files.size + 1 + directories.size > limits.entries) {
        throw new SourceArchiveError(`The source has more than ${limits.entries} files and directories, the most the platform accepts.`, 'BUNDLE_TOO_LARGE');
      }
      if (size > limits.fileBytes) {
        throw new SourceArchiveError(`${name} is ${size} bytes, more than the ${limits.fileBytes} the platform accepts for one file.`, 'BUNDLE_TOO_LARGE');
      }
      if (total > limits.totalBytes) {
        throw new SourceArchiveError(`The source holds more than ${limits.totalBytes} bytes, the most the platform accepts.`, 'BUNDLE_TOO_LARGE');
      }
      const header = `blob ${size}\0`;
      const sha1 = crypto.createHash('sha1').update(header);
      const sha256 = crypto.createHash('sha256').update(header);
      const reader = entry.body.getReader();
      for (let read = await reader.read(); !read.done; read = await reader.read()) {
        sha1.update(read.value);
        sha256.update(read.value);
      }
      files.set(name, { sha1: sha1.digest('hex'), sha256: sha256.digest('hex'), executable: ((entry.mode ?? 0) & 0o111) !== 0 });
    },
  });
  return files;
}

/**
 * Whether the archive holds file, a path under root, with bytes other than
 * bytes. A file the archive does not hold differs from nothing. bytes undefined
 * means the caller has no bytes to compare, which differs from any file held.
 */
export function packedDiffers(archive: SourceArchive, root: string, file: string, bytes: Buffer | undefined): boolean {
  const rel = path.relative(root, file).split(path.sep).join('/');
  const packed = archive.files.get(rel);
  if (packed === undefined) return false;
  if (bytes === undefined) return true;
  return crypto.createHash('sha256').update(`blob ${bytes.length}\0`).update(bytes).digest('hex') !== packed.sha256;
}

/** Fails unless the archive holds exactly the selected files. */
function requireSelection(packed: Map<string, PackedFile>, files: string[]): void {
  const missing = files.filter((f) => !packed.has(f));
  const selected = new Set(files);
  const extra = [...packed.keys()].filter((f) => !selected.has(f));
  if (missing.length > 0 || extra.length > 0) {
    throw new SourceArchiveError(
      `The archive does not hold the files selected for the deploy (missing: ${missing.join(', ') || 'none'}; not selected: ${extra.join(', ') || 'none'}). Run the deploy again.`,
      'SOURCE_CHANGED');
  }
}

/** The hash git names its objects with in a repository: sha1, or sha256 for a repository made with --object-format=sha256. */
type ObjectFormat = 'sha1' | 'sha256';

function objectFormatOf(root: string): ObjectFormat {
  const format = gitIn(root, ['rev-parse', '--show-object-format']);
  if (format !== 'sha1' && format !== 'sha256') throw new Error(`git names objects with ${format}, which this CLI does not know`);
  return format;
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
 * (createSourceArchive of the selection's files) differs from it. The commit is
 * resolved once and every comparison reads its tree: a packed file the commit
 * does not have, or has with other bytes or another mode (a regular file of
 * the archive is 100644 or 100755; a link or a submodule in the commit differs), or a file
 * of the commit under root that the rules would upload and the archive lacks
 * (deleted, or not a regular file). The bytes compared are the archive's, so
 * neither git's index flags (assume-unchanged, core.fileMode) nor a change on
 * disk after the pack decide it. What the rules leave out changes nothing, as
 * the selection decided it: no rule is read again after the pack. Blob ids use
 * the repository's object format, SHA-1 or SHA-256. A
 * submodule's files are not in the commit, so a project with one is reported
 * modified. Outside a git repository, or in one with no commit yet, there is no
 * commit and nothing to differ from.
 */
export async function getSourceProvenance(root: string, selection: SourceSelection, archive: SourceArchive): Promise<SourceProvenance> {
  const commit = headCommit(root);
  if (commit === null) return { commit: null, treeModified: false };
  const format = objectFormatOf(root);
  const packed = new Map([...archive.files].map(([name, file]) => [name, { blob: file[format], executable: file.executable }]));
  const committed = committedFiles(root, commit);
  const treeModified = [...packed].some(([name, file]) => {
    const was = committed.get(name);
    return was === undefined || was.object !== file.blob || was.mode !== (file.executable ? '100755' : '100644');
  })
    || packed.size !== new Set(selection.files).size
    || [...committed.keys()].some((f) => !packed.has(f) && !selection.excludes(f));
  return { commit, treeModified };
}

/**
 * The commit HEAD names under root, or null outside a repository and on a
 * branch with no commit yet. A HEAD that names something that is not a commit
 * (a ref to a missing object, a detached HEAD gone bad) fails.
 */
function headCommit(root: string): string | null {
  if (gitUnless(root, ['rev-parse', '--git-dir'], notARepository) === null) return null;
  // --verify -q exits 1, silently, when HEAD does not resolve to a commit.
  const commit = gitUnless(root, ['rev-parse', '--verify', '-q', 'HEAD^{commit}'], (err) => err.status === 1);
  if (commit !== null) return commit;
  // A branch with no commit yet: HEAD names a branch ref that does not exist.
  // for-each-ref lists a ref that exists, even one whose object is missing.
  const branch = gitUnless(root, ['symbolic-ref', '-q', 'HEAD'], (err) => err.status === 1);
  if (branch !== null && gitIn(root, ['for-each-ref', '--format=%(refname)', branch]) === '') return null;
  throw new Error(`HEAD ${branch === null ? '(detached)' : `(${branch})`} does not name a commit git can read. Run: git status`);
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
