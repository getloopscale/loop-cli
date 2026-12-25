// SPDX-License-Identifier: MIT
// Copyright 2025-2026 The LoopScale Authors

import { descriptorsAbove, parseLoopScaleYaml } from '../../../src/adapters/loopscale-yaml';
import { DescriptorError } from '../../../src/descriptor/descriptor';

// The schema and its rules are pinned field by field by the corpus shared with the API
// (tests/contract/descriptor-corpus.test.ts); these cases pin what parseLoopScaleYaml
// adds on top of it.
describe('parseLoopScaleYaml', () => {
  const app = 'apps:\n  web:\n    runtime: node\n    start: node server.js\n';

  it('returns the descriptor as written, with the project', () => {
    expect(parseLoopScaleYaml(`project: my-app\n${app}    port: 3000\n    secrets: [API_KEY]\n`)).toEqual({
      project: 'my-app',
      apps: { web: { runtime: 'node', start: 'node server.js', port: 3000, secrets: ['API_KEY'] } },
    });
  });

  it('gives a descriptor with no project an empty one', () => {
    expect(parseLoopScaleYaml(app).project).toBe('');
  });

  it('refuses malformed YAML', () => {
    expect(() => parseLoopScaleYaml('apps:\n  web: [unclosed\n')).toThrow(/^is not valid YAML: /);
  });

  it('refuses every field the platform does not read, and names each', () => {
    let refusal: unknown;
    try {
      parseLoopScaleYaml(`${app}    framework: express\n    build: dockerfile\n`);
    } catch (err) {
      refusal = err;
    }
    expect(refusal).toBeInstanceOf(DescriptorError);
    expect((refusal as DescriptorError).problems).toEqual([
      { field: 'apps.web.build', message: 'unknown field' },
      { field: 'apps.web.framework', message: 'unknown field' },
    ]);
  });
});

describe('descriptorsAbove', () => {
  it('names the descriptors read before loopzero.yaml in its directory', () => {
    expect(descriptorsAbove('/project/loopzero.yaml')).toEqual(['/project/loopscale.yaml']);
  });

  it('names none above loopscale.yaml', () => {
    expect(descriptorsAbove('/project/loopscale.yaml')).toEqual([]);
  });

  it('refuses a path that is not a descriptor', () => {
    expect(() => descriptorsAbove('/project/app.yaml')).toThrow('app.yaml');
  });
});
