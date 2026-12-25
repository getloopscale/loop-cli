// SPDX-License-Identifier: MIT
// Copyright 2025-2026 The LoopScale Authors

import * as fs from 'fs';
import * as path from 'path';
import type { LoopScaleYaml } from './loopscale-yaml';
import { resolveApp } from '../descriptor/descriptor';

export interface ValidationError {
  field: string;
  message: string;
}

export interface ValidateConfigOptions {
  /** Skip filesystem checks (path existence). Useful when the source will be validated
   *  server-side after upload (e.g., during deploy). */
  skipFilesystemChecks?: boolean;
}

/**
 * Checks a descriptor against the local tree it describes. The descriptor itself already
 * passed its schema and rules when it was parsed (src/descriptor), the same ones a push
 * applies; what is left is what only the machine that holds the source can see: each
 * app's path exists, inside the project.
 */
export function validateConfig(
  config: LoopScaleYaml,
  projectRoot: string,
  opts?: ValidateConfigOptions,
): { errors: ValidationError[]; warnings: string[] } {
  const errors: ValidationError[] = [];
  const root = path.resolve(projectRoot);
  for (const [name, raw] of Object.entries(config.apps)) {
    const app = resolveApp(raw);
    const appPath = path.resolve(root, app.path);
    if (appPath !== root && !appPath.startsWith(root + path.sep)) {
      errors.push({ field: `apps.${name}.path`, message: `App '${name}': path '${app.path}' escapes project root. Use a relative path within the project.` });
      continue;
    }
    if (!opts?.skipFilesystemChecks && !fs.existsSync(appPath)) {
      errors.push({ field: `apps.${name}.path`, message: `App '${name}': path '${app.path}' does not exist` });
    }
  }
  return { errors, warnings: [] };
}
