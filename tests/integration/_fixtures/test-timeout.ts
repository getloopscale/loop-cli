// SPDX-License-Identifier: MIT
// Copyright 2025-2026 The LoopScale Authors
//
// Every integration test may take as long as the child process it starts: the spawn
// helper caps one CLI run at 30 seconds (SPAWN_TIMEOUT_MS), so a test that runs the CLI
// twice gets twice that, and a hung CLI is still caught by the helper's own cap.

import { jest } from '@jest/globals';
import { SPAWN_TIMEOUT_MS } from './spawn-helper';

jest.setTimeout(2 * SPAWN_TIMEOUT_MS);
