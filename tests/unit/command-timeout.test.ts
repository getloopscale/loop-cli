// SPDX-License-Identifier: MIT
// Copyright 2025-2026 The LoopScale Authors

import type * as IndexModule from '../../src/index';
import type * as ClientModule from '../../src/api/client';

// The abort and the output are process-wide, as a CLI process runs one command: each test
// loads its own copy.
function fresh(): { index: typeof IndexModule; client: typeof ClientModule } {
  let index: typeof IndexModule | undefined;
  let client: typeof ClientModule | undefined;
  jest.isolateModules(() => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    index = require('../../src/index');
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    client = require('../../src/api/client');
  });
  return { index: index as typeof IndexModule, client: client as typeof ClientModule };
}

// A command that timed out reports one result (getloopscale/loop-runtime#1441). The timeout
// aborts the command's request, and the command used to report that abort as an unexpected
// error after the timeout's own result, so `--json` printed two documents.
describe('a command that times out', () => {
  let written: string[];
  let stdout: jest.SpyInstance;
  let stderr: jest.SpyInstance;

  beforeEach(() => {
    written = [];
    const keep = (chunk: string | Uint8Array): boolean => { written.push(String(chunk)); return true; };
    stdout = jest.spyOn(process.stdout, 'write').mockImplementation(keep);
    stderr = jest.spyOn(process.stderr, 'write').mockImplementation(keep);
  });
  afterEach(() => {
    stdout.mockRestore();
    stderr.mockRestore();
  });

  it('writes its timeout and nothing the aborted command writes after it', async () => {
    const { index, client } = fresh();
    const { ApiClient } = client;
    const fetchFn = (_url: string, init?: RequestInit): Promise<Response> =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
      });
    const api = new ApiClient({ baseURL: 'http://localhost:3001', token: null, fetchFn });
    const command = async (): Promise<number> => {
      try {
        await api.post('/api/v1/projects/app/promote', {});
        index.writeOutput('promoted');
        return 0;
      } catch (err) {
        index.writeOutput(JSON.stringify({ code: 'UNEXPECTED_ERROR', error: (err as Error).message }));
        return 3;
      }
    };

    const exitCode = await index.withTimeout(command(), 20, 'Promotion timed out.').catch((err: Error) => {
      index.writeOutput(JSON.stringify({ code: 'PROMOTE_TIMEOUT', error: err.message }));
      return 3;
    });
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(exitCode).toBe(3);
    expect(written).toEqual([`${JSON.stringify({ code: 'PROMOTE_TIMEOUT', error: 'Promotion timed out.' })}\n`]);
  });

  it('writes the timeout of a caller that awaits it in a try', async () => {
    const { index } = fresh();
    const late = new Promise<number>((resolve) => setTimeout(() => { index.writeOutput('late'); resolve(0); }, 40));
    try {
      await index.withTimeout(late, 10, 'Sync timed out.');
    } catch (err) {
      index.writeErrorOutput((err as Error).message);
    }
    await late;

    expect(written).toEqual(['Sync timed out.\n']);
  });

  it('leaves the output of a command that finished in time', async () => {
    const { index } = fresh();
    const exitCode = await index.withTimeout(Promise.resolve(0), 1_000, 'timed out');
    index.writeOutput('done');

    expect(exitCode).toBe(0);
    expect(written).toEqual(['done\n']);
  });
});
