// SPDX-License-Identifier: MIT
// Copyright 2025-2026 The LoopScale Authors

import { parseLoopScaleYaml } from '../../../src/adapters/loopscale-yaml';

// A descriptor that names a field the platform does not read, or gives a field a value
// of the wrong type, deployed something other than what the file says (loop-runtime
// #1375). `loopscale validate` and `loopscale deploy` now refuse it with the words a
// push from GitHub uses.
describe('a descriptor the platform would deploy differently', () => {
  const app = 'project: my-app\napps:\n  web:\n    runtime: node\n    start: node server.js\n';
  const cases: Array<[string, string, string]> = [
    ['a quoted port', `${app}    port: "8080"\n`, 'apps.web.port: expected integer, got string "8080"'],
    ['a misspelled app field', `${app}    replica: 3\n`, 'apps.web.replica: unknown field, did you mean "replicas"?'],
    ['a field in the wrong case', `${app}    healthCheck: /ready\n`, 'apps.web.healthCheck: unknown field, did you mean "healthcheck"?'],
    ['a misspelled top-level key', 'project: my-app\naps:\n  web:\n    runtime: node\n    start: node server.js\n', 'aps: unknown field, did you mean "apps"?'],
  ];
  it.each(cases)('refuses %s by name', (_name, content, problem) => {
    expect(() => parseLoopScaleYaml(content)).toThrow(problem);
  });
});
