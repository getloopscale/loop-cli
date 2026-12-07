// SPDX-License-Identifier: LicenseRef-LoopScale-Proprietary
// Copyright 2025-2026 The LoopScale Authors

import * as fs from 'fs';
import * as path from 'path';
import * as semver from 'semver';

const root = path.resolve(__dirname, '../..');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf-8'));
const lock = JSON.parse(fs.readFileSync(path.join(root, 'package-lock.json'), 'utf-8'));

// Packages npm marks deprecated. Each one printed a warning on every `npm install -g loopscale`
// (#67): the OpenTelemetry 1.x and 2.x trace SDKs moved to @opentelemetry/sdk-trace.
const DEPRECATED = [
  '@opentelemetry/sdk-trace-node',
  '@opentelemetry/sdk-trace-base',
  '@opentelemetry/propagator-jaeger',
];

/** The production packages the lockfile installs, keyed by their node_modules path. */
function productionPackages(): Array<[string, { version: string; engines?: { node?: string } }]> {
  return Object.entries(lock.packages as Record<string, { dev?: boolean; version: string; engines?: { node?: string } }>)
    .filter(([key, entry]) => key !== '' && !entry.dev);
}

// The lowest version of a production dependency that carries the fix for a HIGH or CRITICAL
// advisory. tar 7.5.13 had one CRITICAL and 17 HIGH, js-yaml 4.1.1 three HIGH (#74).
const ADVISORY_FLOORS: Record<string, string> = {
  tar: '8.0.2',
  'js-yaml': '4.3.2',
};

describe('dependency health', () => {
  it('installs no production dependency below its advisory floor', () => {
    const below = productionPackages()
      .map(([key, entry]) => [key.slice(key.lastIndexOf('node_modules/') + 'node_modules/'.length), entry.version] as const)
      .filter(([name, version]) => ADVISORY_FLOORS[name] && semver.lt(version, ADVISORY_FLOORS[name]))
      .map(([name, version]) => `${name}@${version} < ${ADVISORY_FLOORS[name]}`);
    expect(below).toEqual([]);
  });

  it('installs no package npm marks deprecated', () => {
    const installed = productionPackages()
      .map(([key, entry]) => `${key.slice(key.lastIndexOf('node_modules/') + 'node_modules/'.length)}@${entry.version}`)
      .filter((name) => DEPRECATED.some((d) => name.startsWith(`${d}@`)));
    expect(installed).toEqual([]);
  });

  it('declares a Node floor that every production dependency accepts', () => {
    const floor = semver.minVersion(pkg.engines.node);
    expect(floor).not.toBeNull();
    const refused = productionPackages()
      .filter(([, entry]) => entry.engines?.node && !semver.satisfies(floor!, entry.engines.node))
      .map(([key, entry]) => `${key} needs node ${entry.engines!.node}`);
    expect(refused).toEqual([]);
  });

  it('runs CI on the Node floor it declares', () => {
    const ci = fs.readFileSync(path.join(root, '.github/workflows/ci.yml'), 'utf-8');
    const versions = [...ci.matchAll(/node-version:\s*'?([\d.]+)'?/g)].map((m) => m[1]);
    expect(versions.length).toBeGreaterThan(0);
    for (const v of versions) {
      expect(semver.major(semver.coerce(v)!)).toBe(semver.major(semver.minVersion(pkg.engines.node)!));
    }
  });
});
