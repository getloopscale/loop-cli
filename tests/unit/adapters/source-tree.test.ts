// SPDX-License-Identifier: MIT
// Copyright 2025-2026 The LoopScale Authors

import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  createSourceArchive,
  findDeployDescriptor,
  getSourceProvenance,
  selectSourceFiles,
  sensitiveFilesIn,
} from '../../../src/adapters/source-tree';

function git(dir: string, ...args: string[]): string {
  return execFileSync('git', ['-C', dir, ...args], { encoding: 'utf-8', stdio: ['pipe', 'pipe', 'pipe'] }).trim();
}

function archiveEntries(archive: string): Map<string, string> {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'loopscale-unpacked-'));
  try {
    execFileSync('tar', ['-xzf', archive, '-C', out]);
    const entries = new Map<string, string>();
    const walk = (dir: string): void => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, e.name);
        if (e.isDirectory()) walk(full);
        else entries.set(path.relative(out, full).split(path.sep).join('/'), fs.readFileSync(full, 'utf-8'));
      }
    };
    walk(out);
    return entries;
  } finally {
    fs.rmSync(out, { recursive: true, force: true });
  }
}

function provenanceOf(root: string): ReturnType<typeof getSourceProvenance> {
  return getSourceProvenance(root, selectSourceFiles(root));
}

async function packed(root: string, files: string[]): Promise<string[]> {
  const archive = await createSourceArchive(root, files);
  try {
    return [...archiveEntries(archive).keys()].sort();
  } finally {
    fs.unlinkSync(archive);
  }
}

describe('the source a deploy uploads', () => {
  let repo: string;
  let root: string;

  beforeEach(() => {
    repo = fs.mkdtempSync(path.join(os.tmpdir(), 'loopscale-source-tree-'));
    root = path.join(repo, 'services', 'shop');
    fs.mkdirSync(path.join(root, 'src'), { recursive: true });
    git(repo, 'init', '-q');
    git(repo, 'config', 'user.email', 'test@test.com');
    git(repo, 'config', 'user.name', 'Test');
    fs.writeFileSync(path.join(repo, 'README.md'), 'outside the project');
    fs.writeFileSync(path.join(root, 'loopscale.yaml'), 'project: shop\napps: {}\n');
    fs.writeFileSync(path.join(root, 'server.js'), 'committed');
    fs.writeFileSync(path.join(root, '.gitignore'), 'ignored.txt\n');
    fs.writeFileSync(path.join(root, 'src', 'kept.js'), 'kept');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'initial');
  });

  afterEach(() => {
    fs.rmSync(repo, { recursive: true, force: true });
  });

  // What is uploaded is the working tree under the descriptor, local changes and
  // untracked files included, minus what an ignore file excludes. The warning about
  // sensitive files inspects that same selection.
  it('packs the working tree under the descriptor, with local changes and untracked files', async () => {
    fs.writeFileSync(path.join(root, 'server.js'), 'changed locally');
    fs.writeFileSync(path.join(root, 'untracked.js'), 'never committed');
    fs.writeFileSync(path.join(root, 'ignored.txt'), 'ignored');
    fs.writeFileSync(path.join(root, 'secret.pem'), 'untracked key');
    fs.mkdirSync(path.join(root, 'node_modules', 'x'), { recursive: true });
    fs.writeFileSync(path.join(root, 'node_modules', 'x', 'index.js'), 'dependency');

    const files = selectSourceFiles(root);
    const archive = await createSourceArchive(root, files);
    try {
      const entries = archiveEntries(archive);
      expect([...entries.keys()].sort()).toEqual(['.gitignore', 'loopscale.yaml', 'secret.pem', 'server.js', 'src/kept.js', 'untracked.js']);
      expect(entries.get('server.js')).toBe('changed locally');
      expect(entries.get('untracked.js')).toBe('never committed');
      expect(sensitiveFilesIn(files)).toEqual(['secret.pem']);
    } finally {
      fs.unlinkSync(archive);
    }
  });

  it('does not depend on the directory the command runs from', () => {
    const cwd = process.cwd();
    try {
      process.chdir(path.join(root, 'src'));
      const fromSub = selectSourceFiles(root);
      process.chdir(repo);
      expect(selectSourceFiles(root)).toEqual(fromSub);
      expect(fromSub).toContain('server.js');
      expect(fromSub).not.toContain('kept.js');
    } finally {
      process.chdir(cwd);
    }
  });

  it('names the commit it was taken from and whether the tree differs from it', () => {
    const head = git(repo, 'rev-parse', 'HEAD');
    expect(provenanceOf(root)).toEqual({ commit: head, treeModified: false });

    fs.writeFileSync(path.join(root, 'untracked.js'), 'never committed');
    expect(provenanceOf(root)).toEqual({ commit: head, treeModified: true });

    // A change outside the project does not modify the project's tree.
    fs.rmSync(path.join(root, 'untracked.js'));
    fs.writeFileSync(path.join(repo, 'README.md'), 'changed outside');
    expect(provenanceOf(root)).toEqual({ commit: head, treeModified: false });
  });

  // An ignore file applies to the directory it sits in and below, with its
  // patterns relative to that directory, as git reads it: the ones between the
  // repository root and the project, and the ones inside the project.
  it('honours the ignore files above the project, each relative to its own directory', async () => {
    fs.writeFileSync(path.join(repo, '.gitignore'), '*.secret\nservices/shop/local-only.txt\n/server.js\n');
    fs.writeFileSync(path.join(repo, 'services', '.gitignore'), '/shop/cache/\n');
    fs.writeFileSync(path.join(root, 'app.secret'), 'token');
    fs.writeFileSync(path.join(root, 'local-only.txt'), 'mine');
    fs.mkdirSync(path.join(root, 'cache'));
    fs.writeFileSync(path.join(root, 'cache', 'x.js'), 'cached');
    git(repo, 'add', '.gitignore', 'services/.gitignore');
    git(repo, 'commit', '-q', '-m', 'ignores');

    const files = selectSourceFiles(root);
    expect(files).toEqual(['.gitignore', 'loopscale.yaml', 'server.js', 'src/kept.js']);
    const archive = await createSourceArchive(root, files);
    try {
      expect([...archiveEntries(archive).keys()].sort()).toEqual(files);
    } finally {
      fs.unlinkSync(archive);
    }
    // What git ignores is neither uploaded nor a local change.
    expect(provenanceOf(root)).toEqual({ commit: git(repo, 'rev-parse', 'HEAD'), treeModified: false });
  });

  it('honours the ignore files inside the project, each relative to its own directory', async () => {
    fs.writeFileSync(path.join(root, '.gitignore'), 'ignored.txt\n*.gen.js\n');
    fs.writeFileSync(path.join(root, 'src', '.gitignore'), '/local.js\n*.tmp\n!keep.gen.js\n');
    fs.writeFileSync(path.join(root, 'src', '.loopscaleignore'), 'fixtures/\n');
    fs.writeFileSync(path.join(root, 'src', 'local.js'), 'excluded');
    fs.writeFileSync(path.join(root, 'local.js'), 'kept');
    fs.mkdirSync(path.join(root, 'src', 'deep', 'fixtures'), { recursive: true });
    fs.writeFileSync(path.join(root, 'src', 'deep', 'x.tmp'), 'excluded');
    fs.writeFileSync(path.join(root, 'src', 'deep', 'fixtures', 'big.json'), 'excluded');
    fs.writeFileSync(path.join(root, 'x.tmp'), 'kept');
    fs.writeFileSync(path.join(root, 'other.gen.js'), 'excluded');
    fs.writeFileSync(path.join(root, 'src', 'keep.gen.js'), 'kept again');

    const files = selectSourceFiles(root);
    expect(files).toEqual([
      '.gitignore', 'local.js', 'loopscale.yaml', 'server.js',
      'src/.gitignore', 'src/.loopscaleignore', 'src/keep.gen.js', 'src/kept.js', 'x.tmp',
    ]);
    const archive = await createSourceArchive(root, files);
    try {
      const entries = archiveEntries(archive);
      expect([...entries.keys()].sort()).toEqual(files);
      expect(entries.get('src/keep.gen.js')).toBe('kept again');
    } finally {
      fs.unlinkSync(archive);
    }
  });

  // tar reads a name that starts with @ as another archive to append; npm scopes
  // start with one.
  it('packs files whose path starts with @ as files', async () => {
    fs.mkdirSync(path.join(root, '@scope', 'pkg'), { recursive: true });
    fs.writeFileSync(path.join(root, '@scope', 'pkg', 'index.js'), 'scoped');
    fs.writeFileSync(path.join(root, '@notes'), 'a file');

    const files = selectSourceFiles(root);
    expect(files).toEqual(expect.arrayContaining(['@notes', '@scope/pkg/index.js']));
    const archive = await createSourceArchive(root, files);
    try {
      const entries = archiveEntries(archive);
      expect([...entries.keys()].sort()).toEqual(files);
      expect(entries.get('@scope/pkg/index.js')).toBe('scoped');
      expect(entries.get('@notes')).toBe('a file');
    } finally {
      fs.unlinkSync(archive);
    }
  });

  it('has no commit outside a git repository', () => {
    const plain = fs.mkdtempSync(path.join(os.tmpdir(), 'loopscale-plain-'));
    try {
      expect(provenanceOf(plain)).toEqual({ commit: null, treeModified: false });
    } finally {
      fs.rmSync(plain, { recursive: true, force: true });
    }
  });
});

describe('findDeployDescriptor', () => {
  let dir: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loopscale-descriptor-'));
    fs.writeFileSync(path.join(dir, 'loopscale.yaml'), 'project: shop\napps:\n  web:\n    path: .\n');
    fs.mkdirSync(path.join(dir, 'src', 'deep'), { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // Without git there is no repository root to stop at: the search walks up to the
  // filesystem root, so a deploy from a subdirectory finds the project's descriptor.
  it('finds the descriptor from a subdirectory of a project with no git', () => {
    expect(findDeployDescriptor(path.join(dir, 'src', 'deep'))?.path).toBe(path.join(dir, 'loopscale.yaml'));
    expect(findDeployDescriptor(dir)?.path).toBe(path.join(dir, 'loopscale.yaml'));
  });
});

describe('selectSourceFiles and sensitiveFilesIn', () => {
  let dir: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loopscale-select-'));
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('leaves out .env files and what .loopscaleignore names', () => {
    fs.writeFileSync(path.join(dir, 'index.js'), 'app');
    fs.writeFileSync(path.join(dir, '.env'), 'TOKEN=x');
    fs.writeFileSync(path.join(dir, '.env.production'), 'TOKEN=y');
    fs.writeFileSync(path.join(dir, 'big.bin'), 'large');
    fs.writeFileSync(path.join(dir, '.loopscaleignore'), 'big.bin\n');
    expect(selectSourceFiles(dir)).toEqual(['.loopscaleignore', 'index.js']);
  });

  it('names the files whose name suggests a credential', () => {
    expect(sensitiveFilesIn(['src/app.js', 'deploy.key', 'certs/server.pem', 'aws-credentials.json', 'README.md'])).toEqual([
      'deploy.key', 'certs/server.pem', 'aws-credentials.json',
    ]);
  });

  it('packs an empty selection as a valid gzip', async () => {
    const archive = await createSourceArchive(dir, []);
    try {
      expect([...fs.readFileSync(archive).subarray(0, 2)]).toEqual([0x1f, 0x8b]);
      expect(archiveEntries(archive).size).toBe(0);
    } finally {
      fs.unlinkSync(archive);
    }
  });
});

// The selection is the one git makes from the repository's own rules, and the
// provenance describes that selection, not whatever git status reports.
describe('the selection and its provenance follow the repository', () => {
  let repo: string;

  beforeEach(() => {
    repo = fs.mkdtempSync(path.join(os.tmpdir(), 'loopscale-selection-'));
    git(repo, 'init', '-q');
    git(repo, 'config', 'user.email', 'test@test.com');
    git(repo, 'config', 'user.name', 'Test');
    git(repo, 'config', 'core.ignorecase', 'false');
    fs.writeFileSync(path.join(repo, 'loopscale.yaml'), 'project: shop\napps: {}\n');
    fs.writeFileSync(path.join(repo, 'server.js'), 'committed');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'initial');
  });

  afterEach(() => {
    fs.rmSync(repo, { recursive: true, force: true });
  });

  function commit(dir: string, message: string): void {
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', message);
  }

  it('reads info/exclude when the project is the repository root, and in a subproject', async () => {
    fs.appendFileSync(path.join(repo, '.git', 'info', 'exclude'), 'local-only.txt\n');
    fs.writeFileSync(path.join(repo, 'local-only.txt'), 'mine');
    const sub = path.join(repo, 'services', 'shop');
    fs.mkdirSync(sub, { recursive: true });
    fs.writeFileSync(path.join(sub, 'loopscale.yaml'), 'project: shop\napps: {}\n');
    commit(repo, 'subproject');
    fs.writeFileSync(path.join(sub, 'local-only.txt'), 'mine too');

    expect(selectSourceFiles(repo)).not.toContain('local-only.txt');
    expect(await packed(repo, selectSourceFiles(repo))).not.toContain('local-only.txt');
    expect(provenanceOf(repo).treeModified).toBe(false);
    expect(selectSourceFiles(sub)).toEqual(['loopscale.yaml']);
    expect(provenanceOf(sub).treeModified).toBe(false);
  });

  it('never uploads a .git entry, file or directory, at any level', async () => {
    const lib = fs.mkdtempSync(path.join(os.tmpdir(), 'loopscale-submodule-'));
    try {
      git(lib, 'init', '-q');
      git(lib, 'config', 'user.email', 'test@test.com');
      git(lib, 'config', 'user.name', 'Test');
      fs.writeFileSync(path.join(lib, 'lib.js'), 'library');
      commit(lib, 'lib');
      git(repo, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', lib, 'vendor/lib');
      fs.writeFileSync(path.join(repo, '.loopscaleignore'), '!.git\n!.git/\n');
      commit(repo, 'submodule');
      const worktree = path.join(repo, '..', path.basename(repo) + '-wt');
      git(repo, 'worktree', 'add', '-q', worktree);
      try {
        for (const root of [repo, worktree]) {
          const files = selectSourceFiles(root);
          expect(files.filter((f) => f === '.git' || f.startsWith('.git/') || f.endsWith('/.git') || f.includes('/.git/'))).toEqual([]);
          if (root === repo) expect(files).toContain('vendor/lib/lib.js');
          expect((await packed(root, files)).filter((f) => f.split('/').includes('.git'))).toEqual([]);
        }
      } finally {
        git(repo, 'worktree', 'remove', '--force', worktree);
      }
    } finally {
      fs.rmSync(lib, { recursive: true, force: true });
    }
  });

  it('marks the tree modified when a file it uploads is not in the commit, even one the user ignores globally', () => {
    const globalExcludes = path.join(repo, '..', path.basename(repo) + '-excludes');
    fs.writeFileSync(globalExcludes, 'notes.txt\n');
    try {
      git(repo, 'config', 'core.excludesFile', globalExcludes);
      fs.writeFileSync(path.join(repo, 'notes.txt'), 'uploaded, never committed');
      expect(selectSourceFiles(repo)).toContain('notes.txt');
      expect(provenanceOf(repo).treeModified).toBe(true);
    } finally {
      fs.rmSync(globalExcludes, { force: true });
    }
  });

  it('keeps the tree clean when what differs is left out of the upload', () => {
    fs.writeFileSync(path.join(repo, '.loopscaleignore'), 'scratch/\n');
    commit(repo, 'ignore scratch');
    fs.mkdirSync(path.join(repo, 'scratch'));
    fs.writeFileSync(path.join(repo, 'scratch', 'draft.js'), 'not uploaded');
    expect(provenanceOf(repo).treeModified).toBe(false);
  });

  it('marks the tree modified when a committed file it would upload is gone', () => {
    fs.rmSync(path.join(repo, 'server.js'));
    expect(provenanceOf(repo).treeModified).toBe(true);
  });

  it('matches patterns with the case sensitivity of the repository', () => {
    fs.writeFileSync(path.join(repo, '.gitignore'), 'Config/\n');
    const nested = path.join(repo, 'src');
    fs.mkdirSync(nested);
    fs.writeFileSync(path.join(nested, '.gitignore'), 'Fixtures.json\n');
    fs.writeFileSync(path.join(nested, 'fixtures.json'), 'needed');
    fs.writeFileSync(path.join(nested, 'Fixtures.json'), 'excluded');
    for (const dir of ['config', 'Config']) {
      fs.mkdirSync(path.join(repo, dir));
      fs.writeFileSync(path.join(repo, dir, 'app.json'), dir);
    }
    const sub = path.join(repo, 'svc');
    fs.mkdirSync(sub);
    fs.writeFileSync(path.join(sub, 'loopscale.yaml'), 'project: svc\n');
    fs.mkdirSync(path.join(sub, 'config'));
    fs.writeFileSync(path.join(sub, 'config', 'app.json'), 'svc');
    fs.writeFileSync(path.join(repo, '.gitignore'), 'Config/\nsvc/Config/\n');

    expect(selectSourceFiles(repo)).toEqual(expect.arrayContaining(['config/app.json', 'src/fixtures.json']));
    expect(selectSourceFiles(repo)).not.toContain('Config/app.json');
    expect(selectSourceFiles(repo)).not.toContain('src/Fixtures.json');
    expect(selectSourceFiles(sub)).toContain('config/app.json');

    git(repo, 'config', 'core.ignorecase', 'true');
    expect(selectSourceFiles(repo)).not.toContain('config/app.json');
    expect(selectSourceFiles(repo)).not.toContain('src/fixtures.json');
    expect(selectSourceFiles(sub)).not.toContain('config/app.json');
  });
});

describe('the archive of a selection', () => {
  it('has the same bytes whatever the modification times of its files', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'loopscale-mtime-'));
    try {
      fs.writeFileSync(path.join(root, 'a.js'), 'same');
      const first = await createSourceArchive(root, ['a.js']);
      fs.utimesSync(path.join(root, 'a.js'), new Date(2001, 1, 1), new Date(2001, 1, 1));
      const second = await createSourceArchive(root, ['a.js']);
      try {
        expect(fs.readFileSync(second).equals(fs.readFileSync(first))).toBe(true);
      } finally {
        fs.unlinkSync(first);
        fs.unlinkSync(second);
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
