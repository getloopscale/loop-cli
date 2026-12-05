// SPDX-License-Identifier: LicenseRef-LoopScale-Proprietary
// Copyright 2025-2026 The LoopScale Authors

import { EventEmitter } from 'events';

const spawn = jest.fn();
jest.mock('child_process', () => ({ spawn: (...args: unknown[]) => spawn(...args) }));

import { openBrowser } from '../../src/auth/open-browser';

function fakeChild(): EventEmitter & { unref: jest.Mock } {
  return Object.assign(new EventEmitter(), { unref: jest.fn() });
}

describe('openBrowser', () => {
  beforeEach(() => spawn.mockReset());

  it('returns without waiting for the opener to exit', async () => {
    // loop-cli#25: a child that never exits must not hold the caller, nor the process.
    const child = fakeChild();
    spawn.mockReturnValue(child);

    await expect(openBrowser('https://example.test/device?user_code=AB')).resolves.toBeUndefined();

    expect(child.unref).toHaveBeenCalled();
    expect(spawn.mock.calls[0][2]).toEqual(expect.objectContaining({ detached: true, stdio: 'ignore' }));
  });

  it('hands the URL over as an argument, never through a shell', async () => {
    spawn.mockReturnValue(fakeChild());
    const url = 'https://example.test/device?user_code=AB"; touch /tmp/x; "';

    await openBrowser(url);

    const [, args, options] = spawn.mock.calls[0];
    expect(args).toContain(url);
    expect(options.shell).toBeFalsy();
  });

  it('stays silent when there is no opener on the machine', async () => {
    const child = fakeChild();
    spawn.mockReturnValue(child);

    await openBrowser('https://example.test/device');

    expect(() => child.emit('error', new Error('spawn xdg-open ENOENT'))).not.toThrow();
  });

  it('stays silent when spawning throws', async () => {
    spawn.mockImplementation(() => {
      throw new Error('EPERM');
    });

    await expect(openBrowser('https://example.test/device')).resolves.toBeUndefined();
  });
});
