// SPDX-License-Identifier: MIT
// Copyright 2025-2026 The LoopScale Authors

import { ValidateCommand, ValidateDeps } from '../../../src/commands/validate';
import { findLoopScaleYaml } from '../../../src/adapters/loopscale-yaml';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';

function tmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'loopscale-validate-'));
}

function createDeps(yamlResult: ReturnType<ValidateDeps['findLoopScaleYaml']>): ValidateDeps & { output: string[]; errors: string[] } {
  const output: string[] = [];
  const errors: string[] = [];
  return {
    findLoopScaleYaml: () => yamlResult,
    writeTo: (msg: string) => output.push(msg),
    writeError: (msg: string) => errors.push(msg),
    output,
    errors,
  };
}

describe('ValidateCommand', () => {
  it('should return 0 for valid config', async () => {
    const dir = tmpDir();
    const apiDir = path.join(dir, 'apps', 'api');
    fs.mkdirSync(apiDir, { recursive: true });
    const yamlPath = path.join(dir, 'loopscale.yaml');

    const deps = createDeps({
      path: yamlPath,
      fileName: 'loopscale.yaml',
      content: {
        version: 1,
        project: 'test',
        apps: {
          api: { path: 'apps/api', runtime: 'node', start: 'node server.js', type: 'server', port: 3000 },
        },
      },
    });

    const cmd = new ValidateCommand(deps);
    const code = await cmd.execute({});
    expect(code).toBe(0);
    expect(deps.output.some(o => o.includes('valid'))).toBe(true);
    expect(deps.output.some(o => o.includes('1 app'))).toBe(true);
  });

  it('should return 1 when no loopscale.yaml found', async () => {
    const deps = createDeps(null);
    const cmd = new ValidateCommand(deps);
    const code = await cmd.execute({});
    expect(code).toBe(1);
    expect(deps.errors.some(e => e.includes('loopscale init'))).toBe(true);
  });

  it('should return 1 for invalid config', async () => {
    const dir = tmpDir();
    const yamlPath = path.join(dir, 'loopscale.yaml');

    const deps = createDeps({
      path: yamlPath,
      fileName: 'loopscale.yaml',
      content: {
        project: 'test',
        apps: {
          api: { path: 'nonexistent', runtime: 'node', start: 'node server.js', type: 'server', port: 3000 },
        },
      },
    });

    const cmd = new ValidateCommand(deps);
    const code = await cmd.execute({});
    expect(code).toBe(1);
  });

  it('should output JSON format', async () => {
    const dir = tmpDir();
    const apiDir = path.join(dir, 'apps', 'api');
    fs.mkdirSync(apiDir, { recursive: true });
    const yamlPath = path.join(dir, 'loopscale.yaml');

    const deps = createDeps({
      path: yamlPath,
      fileName: 'loopscale.yaml',
      content: {
        version: 1,
        project: 'test',
        apps: {
          api: { path: 'apps/api', runtime: 'node', start: 'node server.js', type: 'server', port: 3000 },
        },
      },
    });

    const cmd = new ValidateCommand(deps);
    const code = await cmd.execute({ json: true });
    expect(code).toBe(0);

    const parsed = JSON.parse(deps.output[0]);
    expect(parsed.valid).toBe(true);
    expect(parsed.apps).toBe(1);
    expect(parsed.errors).toEqual([]);
  });

  it('should output JSON with errors for invalid config', async () => {
    const dir = tmpDir();
    const yamlPath = path.join(dir, 'loopscale.yaml');

    const deps = createDeps({
      path: yamlPath,
      fileName: 'loopscale.yaml',
      content: {
        project: 'test',
        apps: {
          api: { path: 'nonexistent', runtime: 'node', start: 'node server.js', type: 'server' },
        },
      },
    });

    const cmd = new ValidateCommand(deps);
    const code = await cmd.execute({ json: true });
    expect(code).toBe(1);

    const parsed = JSON.parse(deps.output[0]);
    expect(parsed.valid).toBe(false);
    expect(parsed.errors.length).toBeGreaterThan(0);
  });

  it('should report parse errors', async () => {
    const deps = createDeps({
      path: '/tmp/loopscale.yaml',
      fileName: 'loopscale.yaml',
      content: { project: '', apps: {} },
      parseError: 'invalid syntax on line 3',
    });

    const cmd = new ValidateCommand(deps);
    const code = await cmd.execute({});
    expect(code).toBe(1);
    expect(deps.errors.some(e => e.includes('invalid syntax'))).toBe(true);
  });

  // loop-runtime #1375: validate refuses what a push refuses, field by field, with the
  // words of the API, and as errors, never as warnings.
  it('names each field a push would refuse', async () => {
    const dir = tmpDir();
    fs.writeFileSync(path.join(dir, 'loopscale.yaml'),
      'project: my-app\napps:\n  web:\n    runtime: node\n    start: node server.js\n    port: "8080"\n    replica: 3\n    healthCheck: /ready\n');
    const deps = createDeps(findLoopScaleYaml(dir, dir));

    const code = await new ValidateCommand(deps).execute({ json: true });

    expect(code).toBe(1);
    expect(JSON.parse(deps.output[0])).toEqual({
      valid: false,
      warnings: [],
      apps: 1,
      errors: [
        { field: 'apps.web.healthCheck', message: 'apps.web.healthCheck: unknown field, did you mean "healthcheck"?' },
        { field: 'apps.web.port', message: 'apps.web.port: expected integer, got string "8080"' },
        { field: 'apps.web.replica', message: 'apps.web.replica: unknown field, did you mean "replicas"?' },
      ],
    });
  });

  it('prints each refused field on a line of its own', async () => {
    const dir = tmpDir();
    fs.writeFileSync(path.join(dir, 'loopzero.yaml'), 'aps:\n  web:\n    runtime: node\n    start: node server.js\n');
    const deps = createDeps(findLoopScaleYaml(dir, dir));

    expect(await new ValidateCommand(deps).execute({})).toBe(1);
    expect(deps.errors).toEqual([
      'Error: apps: missing required field',
      'Error: aps: unknown field, did you mean "apps"?',
      '\nloopzero.yaml has 2 error(s). Fix them and try again.',
    ]);
  });
});
