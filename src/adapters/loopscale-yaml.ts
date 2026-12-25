// SPDX-License-Identifier: MIT
// Copyright 2025-2026 The LoopScale Authors

import * as path from 'path';
import * as fs from 'fs';
import YAML from 'js-yaml';

import {
  DescriptorError,
  parseDescriptor,
  problemText,
  type Descriptor,
  type DescriptorApp,
  type DescriptorProblem,
} from '../descriptor/descriptor';

/**
 * An app of loopscale.yaml as written. The fields are the schema's
 * (src/descriptor/loopscale.schema.json), shared with the API.
 */
export type LoopScaleYamlApp = DescriptorApp;

/** loopscale.yaml as written, after it passed the schema. */
export type LoopScaleYaml = Descriptor & { project: string };

/** The descriptor's name. `loopscale init`-style hints and error messages use it. */
export const DESCRIPTOR_FILE_NAME = 'loopscale.yaml';

/**
 * The names the descriptor is looked up under, in order. The push deploy reads the same list in the
 * same order (loop-runtime `api/internal/github/deploy_descriptor.go`); the two must change together.
 */
export const DESCRIPTOR_FILE_NAMES: readonly string[] = [DESCRIPTOR_FILE_NAME, 'loopzero.yaml'];

/**
 * The paths, beside the descriptor at descriptorPath, of the names read before it. The
 * platform reads the first name the archive holds, so a deploy that read a lower one
 * refuses an archive holding any of these.
 */
export function descriptorsAbove(descriptorPath: string): string[] {
  const index = DESCRIPTOR_FILE_NAMES.indexOf(path.basename(descriptorPath));
  if (index < 0) {
    throw new Error(`${descriptorPath} is not a descriptor: the names are ${DESCRIPTOR_FILE_NAMES.join(', ')}`);
  }
  return DESCRIPTOR_FILE_NAMES.slice(0, index).map((name) => path.join(path.dirname(descriptorPath), name));
}

export interface LoopScaleYamlResult {
  path: string;
  /** Base name of `path`: which of DESCRIPTOR_FILE_NAMES was read. */
  fileName: string;
  content: LoopScaleYaml;
  /** The bytes content was parsed from, when it was read from a file. */
  bytes?: Buffer;
  parseError?: string;
  /** Each field the schema or its rules refused, when parseError comes from them. */
  problems?: DescriptorProblem[];
  /**
   * When the descriptor is refused but is readable YAML, the names under `apps`. The
   * content then holds the project it names, so a command that only needs the project
   * (secret, logs) still reaches it.
   */
  declaredApps?: string[];
}

/** What a refused descriptor still says plainly: its project and the names of its apps. */
function readableParts(bytes: Buffer): { project: string; apps: string[] } {
  let doc: unknown;
  try {
    doc = YAML.load(bytes.toString(), { schema: YAML.CORE_SCHEMA });
  } catch {
    return { project: '', apps: [] };
  }
  if (doc === null || typeof doc !== 'object' || Array.isArray(doc)) return { project: '', apps: [] };
  const { project, apps } = doc as Record<string, unknown>;
  return {
    project: typeof project === 'string' ? project : '',
    apps: apps !== null && typeof apps === 'object' && !Array.isArray(apps) ? Object.keys(apps) : [],
  };
}

/**
 * Parses loopscale.yaml under the schema a deploy from GitHub reads it with. Throws a
 * DescriptorError naming every field it refuses; there is no lenient mode.
 */
export function parseLoopScaleYaml(raw: string | Buffer): LoopScaleYaml {
  const descriptor = parseDescriptor(raw);
  return { ...descriptor, project: descriptor.project ?? '' };
}

/**
 * Walk up from cwd to gitRoot looking for the descriptor, parse it, and return the result.
 * In each directory the names are tried in the order of DESCRIPTOR_FILE_NAMES.
 */
export function findLoopScaleYaml(cwd: string, gitRoot: string): LoopScaleYamlResult | null {
  let dir = cwd;
  while (true) {
    const fileName = DESCRIPTOR_FILE_NAMES.find((name) => fs.existsSync(path.join(dir, name)));
    if (fileName) {
      const candidate = path.join(dir, fileName);
      // Read once: what is parsed is what a deploy checks against its archive.
      const bytes = fs.readFileSync(candidate);
      try {
        const content = parseLoopScaleYaml(bytes);
        return { path: candidate, fileName, content, bytes };
      } catch (e) {
        if (!(e instanceof DescriptorError)) throw e;
        const problems = [...e.problems];
        const parseError = problems.length > 0 ? problems.map(problemText).join('; ') : e.reason;
        const readable = readableParts(bytes);
        return {
          path: candidate, fileName, content: { project: readable.project, apps: {} }, bytes, parseError, problems,
          declaredApps: readable.apps,
        };
      }
    }
    if (dir === gitRoot || dir === path.dirname(dir)) {
      return null;
    }
    dir = path.dirname(dir);
  }
}
