// SPDX-License-Identifier: MIT
// Copyright 2025-2026 The LoopScale Authors

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { validateConfig } from '../../../src/adapters/validate-config';
import { parseLoopScaleYaml } from '../../../src/adapters/loopscale-yaml';

// validateConfig checks a parsed descriptor against the local tree. What the descriptor
// may hold is the schema's, pinned by tests/contract/descriptor-corpus.test.ts.
describe('validateConfig', () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loopscale-test-'));
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  const config = (appPath?: string) =>
    parseLoopScaleYaml(`project: test\napps:\n  api:\n    runtime: node\n    start: node server.js\n${appPath === undefined ? '' : `    path: ${appPath}\n`}`);

  it('accepts an app whose path exists', () => {
    fs.mkdirSync(path.join(dir, 'apps', 'api'), { recursive: true });
    expect(validateConfig(config('apps/api'), dir).errors).toEqual([]);
  });

  it('accepts an app that leaves the path out, which is the project root', () => {
    expect(validateConfig(config(), dir).errors).toEqual([]);
  });

  it('names the path of an app that does not exist', () => {
    const { errors } = validateConfig(config('apps/nonexistent'), dir);
    expect(errors).toEqual([{ field: 'apps.api.path', message: "App 'api': path 'apps/nonexistent' does not exist" }]);
  });

  it('leaves the tree alone when told to', () => {
    expect(validateConfig(config('apps/nonexistent'), dir, { skipFilesystemChecks: true }).errors).toEqual([]);
  });

  it('refuses a path outside the project, a check kept beside the schema', () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'loopscale-outside-'));
    // The schema refuses ".."; this config skips the parse to reach the check behind it.
    const parsed = config('apps');
    const escaped = { ...parsed, apps: { api: { ...parsed.apps.api, path: path.relative(dir, outside) } } };
    const { errors } = validateConfig(escaped, dir);
    expect(errors[0]?.message).toMatch(/escapes project root/);
    fs.rmSync(outside, { recursive: true, force: true });
  });
});
