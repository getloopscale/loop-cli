// SPDX-License-Identifier: Apache-2.0
// Copyright 2025-2026 The LoopScale Authors

describe('CLI config/constants', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    jest.resetModules();
    process.env = { ...originalEnv };
    // Clear all URL env vars for clean test state
    delete process.env.LOOPSCALE_URL;
    delete process.env.LOOPSCALE_API_URL;
    delete process.env.LOOP_CONSOLE_URL;
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  function loadConstants() {
    // Re-import to pick up changed env vars
    return jest.requireActual('../../../src/config/constants');
  }

  describe('envInt (via API_REQUEST_TIMEOUT_MS)', () => {
    it('should return default when env var is missing', () => {
      delete process.env.LOOPSCALE_API_TIMEOUT;
      const constants = loadConstants();
      expect(constants.API_REQUEST_TIMEOUT_MS).toBe(30000);
    });

    it('should return default when env var is NaN', () => {
      process.env.LOOPSCALE_API_TIMEOUT = 'not-a-number';
      const constants = loadConstants();
      expect(constants.API_REQUEST_TIMEOUT_MS).toBe(30000);
    });

    it('should return parsed value for valid env var', () => {
      process.env.LOOPSCALE_API_TIMEOUT = '5000';
      const constants = loadConstants();
      expect(constants.API_REQUEST_TIMEOUT_MS).toBe(5000);
    });
  });

  describe('getDefaultApiUrl (MEET-040: unified LOOPSCALE_URL)', () => {
    it('should return LOOPSCALE_URL when set', () => {
      process.env.LOOPSCALE_URL = 'https://api.getloopscale.com';
      const constants = loadConstants();
      expect(constants.getDefaultApiUrl()).toBe('https://api.getloopscale.com');
    });

    it('should return LOOPSCALE_API_URL as legacy fallback', () => {
      process.env.LOOPSCALE_API_URL = 'https://api.getloopscale.com';
      const constants = loadConstants();
      expect(constants.getDefaultApiUrl()).toBe('https://api.getloopscale.com');
    });

    it('should prefer LOOPSCALE_URL over LOOPSCALE_API_URL', () => {
      process.env.LOOPSCALE_URL = 'https://new.getloopscale.com';
      process.env.LOOPSCALE_API_URL = 'https://old.getloopscale.com';
      const constants = loadConstants();
      expect(constants.getDefaultApiUrl()).toBe('https://new.getloopscale.com');
    });

    it('should return fallback when no URL env vars set', () => {
      const constants = loadConstants();
      expect(constants.getDefaultApiUrl()).toBe('http://localhost:8080');
    });

    it('should return fallback when LOOPSCALE_URL is empty string', () => {
      process.env.LOOPSCALE_URL = '';
      const constants = loadConstants();
      expect(constants.getDefaultApiUrl()).toBe('http://localhost:8080');
    });
  });

  describe('getCloudUrl (MEET-040: defaults to same as API URL)', () => {
    it('should return LOOP_CONSOLE_URL when set (legacy)', () => {
      process.env.LOOP_CONSOLE_URL = 'https://cloud.getloopscale.com';
      const constants = loadConstants();
      expect(constants.getCloudUrl()).toBe('https://cloud.getloopscale.com');
    });

    it('should return same as getDefaultApiUrl when LOOP_CONSOLE_URL not set', () => {
      process.env.LOOPSCALE_URL = 'https://api.getloopscale.com';
      const constants = loadConstants();
      expect(constants.getCloudUrl()).toBe('https://api.getloopscale.com');
    });

    it('should return fallback when no URL env vars set', () => {
      const constants = loadConstants();
      expect(constants.getCloudUrl()).toBe('http://localhost:8080');
    });
  });

  describe('isUsingDefaultApiUrl', () => {
    it('should return true when no URL env vars set', () => {
      const constants = loadConstants();
      expect(constants.isUsingDefaultApiUrl()).toBe(true);
    });

    it('should return false when LOOPSCALE_URL is set', () => {
      process.env.LOOPSCALE_URL = 'https://api.getloopscale.com';
      const constants = loadConstants();
      expect(constants.isUsingDefaultApiUrl()).toBe(false);
    });

    it('should return false when LOOPSCALE_API_URL is set (legacy)', () => {
      process.env.LOOPSCALE_API_URL = 'https://api.getloopscale.com';
      const constants = loadConstants();
      expect(constants.isUsingDefaultApiUrl()).toBe(false);
    });
  });

  describe('DEFAULT_API_URL_FALLBACK', () => {
    it('should be localhost:8080', () => {
      const constants = loadConstants();
      expect(constants.DEFAULT_API_URL_FALLBACK).toBe('http://localhost:8080');
    });
  });

  describe('envInt edge cases (via DEPLOY_TIMEOUT_MS)', () => {
    it('should return default for empty env var', () => {
      delete process.env.LOOPSCALE_DEPLOY_TIMEOUT;
      const constants = loadConstants();
      expect(constants.DEPLOY_TIMEOUT_MS).toBe(10 * 60 * 1000);
    });

    it('should parse valid integer override', () => {
      process.env.LOOPSCALE_DEPLOY_TIMEOUT = '120000';
      const constants = loadConstants();
      expect(constants.DEPLOY_TIMEOUT_MS).toBe(120000);
    });
  });
});
