import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

// What the pack is handed, changed by each case: the archive then holds a set
// of regular files other than the selection, which only the comparison of the
// archive with the selection can catch.
let changeList: (files: string[]) => string[] = (files) => files;

jest.mock('tar', () => {
  const actual = jest.requireActual('tar');
  return {
    ...actual,
    create: (options: object, files: string[]) => actual.create(options, changeList(files)),
  };
});

import { createSourceArchive } from '../../../src/adapters/source-tree';

describe('an archive that does not hold exactly the selection', () => {
  let project: string;
  let tmp: string;

  beforeEach(() => {
    project = fs.mkdtempSync(path.join(os.tmpdir(), 'loopscale-selection-'));
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'loopscale-selection-tmp-'));
    for (const name of ['a.js', 'b.js', 'secret.js']) fs.writeFileSync(path.join(project, name), name);
  });

  afterEach(() => {
    changeList = (files) => files;
    fs.rmSync(project, { recursive: true, force: true });
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('is refused when a selected regular file is missing from it', async () => {
    changeList = (files) => files.filter((f) => f !== './b.js');

    await expect(createSourceArchive(project, ['a.js', 'b.js'], tmp)).rejects.toMatchObject({
      code: 'SOURCE_CHANGED',
      message: expect.stringContaining('missing: b.js'),
    });
    expect(fs.readdirSync(tmp)).toEqual([]);
  });

  it('is refused when it holds a regular file that was not selected', async () => {
    changeList = (files) => [...files, './secret.js'];

    await expect(createSourceArchive(project, ['a.js', 'b.js'], tmp)).rejects.toMatchObject({
      code: 'SOURCE_CHANGED',
      message: expect.stringContaining('not selected: secret.js'),
    });
    expect(fs.readdirSync(tmp)).toEqual([]);
  });
});
