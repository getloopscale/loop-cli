// SPDX-License-Identifier: Apache-2.0
// Copyright 2025-2026 The LoopScale Authors

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { ConfigStore } from '../../../src/config/store';

/**
 * The CLI keeps its login only under the `loopscale` name. A file left at
 * `~/.loopscale/config.json` or `$XDG_CONFIG_HOME/loopscale/config.json` by another
 * tool, and the `LOOPSCALE_TOKEN` variable, must have no effect.
 */
describe('ConfigStore ignores loopscale config and env', () => {
  let tmpDir: string;
  let stderrSpy: jest.SpyInstance;
  const originalEnv = { ...process.env };

  function writeLoopScaleConfig(dir: string): string {
    fs.mkdirSync(dir, { recursive: true });
    const loopScaleConfigPath = path.join(dir, 'config.json');
    fs.writeFileSync(
      loopScaleConfigPath,
      JSON.stringify({ token: 'tok-loopscale', email: 'loopscale@example.com', team: 'loopscale-team', refresh_token: 'rt-loopscale' }),
    );
    return loopScaleConfigPath;
  }

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'loopscale-loopscale-config-test-'));
    delete process.env.LOOPSCALE_TOKEN;
    delete process.env.LOOPSCALE_TOKEN;
    stderrSpy = jest.spyOn(process.stderr, 'write').mockReturnValue(true);
  });

  afterEach(() => {
    stderrSpy.mockRestore();
    process.env = { ...originalEnv };
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('does not read a login from ~/.loopscale/config.json', () => {
    writeLoopScaleConfig(path.join(tmpDir, '.loopscale'));
    const store = new ConfigStore(tmpDir);

    expect(store.getToken()).toBeNull();
    expect(store.getEmail()).toBeNull();
    expect(store.getTeam()).toBeNull();
    expect(store.getRefreshToken()).toBeNull();
    expect(stderrSpy).not.toHaveBeenCalled();
  });

  it('does not read a login from $XDG_CONFIG_HOME/loopscale/config.json in XDG mode', () => {
    writeLoopScaleConfig(path.join(tmpDir, 'loopscale'));
    const store = new ConfigStore(tmpDir, true);

    expect(store.getToken()).toBeNull();
  });

  it('ignores LOOPSCALE_TOKEN', () => {
    process.env.LOOPSCALE_TOKEN = 'tok-env-loopscale';
    const store = new ConfigStore(tmpDir);

    expect(store.getToken()).toBeNull();
    expect(stderrSpy).not.toHaveBeenCalled();
  });

  it('logout leaves ~/.loopscale/config.json untouched', () => {
    const loopScaleConfigPath = writeLoopScaleConfig(path.join(tmpDir, '.loopscale'));
    const store = new ConfigStore(tmpDir);
    store.saveToken('tok-new', 'new@example.com', 'new-team');

    store.clearToken();

    expect(fs.existsSync(path.join(tmpDir, '.loopscale', 'config.json'))).toBe(false);
    expect(fs.existsSync(loopScaleConfigPath)).toBe(true);
  });
});
