// SPDX-License-Identifier: MIT
// Copyright 2025-2026 The LoopScale Authors
//
// Runs the installed entry point, bin/loopscale, with tracing on against a local OTLP/HTTP
// receiver. The bin never started tracing (#69), and the root span exported the whole command
// line, a --token value included (#70). Needs `npm run build` first, like the other bin tests.

import { spawn } from 'child_process';
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import type { AddressInfo } from 'net';

const binPath = path.resolve(__dirname, '../../../bin/loopscale');
const MARKER = 'marker-value-that-must-not-leave-the-machine';

interface Received { bodies: string[] }

function receiver(): Promise<{ url: string; received: Received; close: () => Promise<void> }> {
  const received: Received = { bodies: [] };
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      received.bodies.push(Buffer.concat(chunks).toString('utf-8'));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{}');
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      resolve({
        url: `http://127.0.0.1:${port}/v1/traces`,
        received,
        close: () => new Promise((done) => server.close(() => done())),
      });
    });
  });
}

function runBin(args: string[], cwd: string, endpoint: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [binPath, ...args], {
      cwd,
      env: {
        PATH: process.env.PATH,
        HOME: cwd,
        LOOPSCALE_TRACING_ENABLED: 'true',
        LOOPSCALE_OTEL_ENDPOINT: endpoint,
      },
      stdio: 'ignore',
    });
    child.on('error', reject);
    child.on('exit', (code) => resolve(code ?? -1));
  });
}

/** The value of a string attribute in an OTLP/JSON payload, or undefined. */
function attribute(body: string, key: string): string | undefined {
  const match = body.match(new RegExp(`"key":"${key.replace(/\./g, '\\.')}","value":\\{"stringValue":"([^"]*)"`));
  return match?.[1];
}

describe('tracing through bin/loopscale', () => {
  let dir: string;
  let otlp: Awaited<ReturnType<typeof receiver>>;

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loopscale-bin-tracing-'));
    fs.writeFileSync(path.join(dir, 'loopscale.yaml'), 'project: demo\napps:\n  web:\n    runtime: node\n    start: node server.js\n');
    otlp = await receiver();
  });

  afterEach(async () => {
    await otlp.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('exports the command span of a command that succeeds', async () => {
    expect(await runBin(['validate'], dir, otlp.url)).toBe(0);
    const body = otlp.received.bodies.join('\n');
    expect(body).toContain('"name":"loopscale.cli.command"');
    expect(attribute(body, 'loopscale.cli.command_name')).toBe('validate');
  }, 30000);

  it('exports the command span of a command that fails, marked as an error', async () => {
    expect(await runBin(['validate', '--no-such-flag'], dir, otlp.url)).not.toBe(0);
    const body = otlp.received.bodies.join('\n');
    expect(body).toContain('"name":"loopscale.cli.command"');
    expect(body).toMatch(/"status":\{[^}]*"code":2/);
  }, 30000);

  it('sends no argument value to the collector', async () => {
    await runBin(['validate', '--token', MARKER], dir, otlp.url);
    await runBin([MARKER], dir, otlp.url);
    const body = otlp.received.bodies.join('\n');
    expect(body).toContain('"name":"loopscale.cli.command"');
    expect(body).not.toContain(MARKER);
    expect(attribute(body, 'loopscale.cli.args')).toBeUndefined();
  }, 60000);
});
