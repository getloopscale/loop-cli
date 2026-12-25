// SPDX-License-Identifier: MIT
// Copyright 2025-2026 The LoopScale Authors

// The descriptor contract (loop-runtime #1375): the CLI reads loopscale.yaml under the
// schema a deploy from GitHub reads it with, and for every case of the shared corpus it
// answers what the API answers. descriptor-corpus/ is a copy of loop-runtime
// api/internal/descriptor/testdata/corpus, and expected.json is the API's outcome for each
// case (TestCorpusOutcomes there runs the same files).

import * as fs from 'fs';
import * as path from 'path';
import {
  APP_FIELDS,
  AUTOSCALING_FIELDS,
  DESCRIPTOR_FIELDS,
  DescriptorError,
  parseDescriptor,
  problemText,
  resolveDescriptor,
  type ResolvedDescriptor,
} from '../../src/descriptor/descriptor';
import schema from '../../src/descriptor/loopscale.schema.json';

const CORPUS = path.join(__dirname, 'descriptor-corpus');

interface Outcome {
  valid?: ResolvedDescriptor;
  problems?: string[];
  unreadable?: boolean;
}

function outcomeOf(content: Buffer): Outcome {
  try {
    return { valid: resolveDescriptor(parseDescriptor(content)) };
  } catch (err) {
    if (!(err instanceof DescriptorError)) throw err;
    if (err.reason !== '') {
      expect(err.reason).toMatch(/^is not valid YAML: /);
      return { unreadable: true };
    }
    return { problems: err.problems.map(problemText) };
  }
}

const expected = JSON.parse(fs.readFileSync(path.join(CORPUS, 'expected.json'), 'utf8')) as Record<string, Outcome>;
const files = fs.readdirSync(CORPUS).filter((f) => f.endsWith('.yaml')).sort();

describe('the descriptor corpus shared with loop-runtime', () => {
  it('records an outcome for every case and a case for every outcome', () => {
    expect(Object.keys(expected).sort()).toEqual(files);
  });

  it.each(files)('%s gets the outcome the API gets', (file) => {
    expect(outcomeOf(fs.readFileSync(path.join(CORPUS, file)))).toEqual(expected[file]);
  });
});

describe('the descriptor types', () => {
  const props = (o: unknown): string[] => Object.keys((o as { properties: object }).properties).sort();

  it('declare the fields of the schema at every level', () => {
    const app = (schema.$defs as { app: { properties: { autoscaling: unknown } } }).app;
    expect([...DESCRIPTOR_FIELDS].sort()).toEqual(props(schema));
    expect([...APP_FIELDS].sort()).toEqual(props(app));
    expect([...AUTOSCALING_FIELDS].sort()).toEqual(props(app.properties.autoscaling));
  });
});
