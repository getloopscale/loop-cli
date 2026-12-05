// SPDX-License-Identifier: LicenseRef-LoopScale-Proprietary
// Copyright 2025-2026 The LoopScale Authors

import { spawn } from 'child_process';
import { platform } from 'os';

/** The opener of each platform, with the URL as an argument so no shell reads it. */
function openerFor(url: string): [string, string[]] {
  if (platform() === 'darwin') return ['open', [url]];
  if (platform() === 'win32') return ['rundll32', ['url.dll,FileProtocolHandler', url]];
  return ['xdg-open', [url]];
}

/**
 * Opens a URL in the user's default browser.
 * Cross-platform: macOS (open), Linux (xdg-open), Windows (the URL protocol handler).
 *
 * Resolves as soon as the opener is started. It does not wait for the opener to exit, because
 * some never do, and the child is detached so it cannot keep this process alive either.
 * Never throws: on a machine with no browser the caller has already printed the URL.
 */
export async function openBrowser(url: string): Promise<void> {
  const [command, args] = openerFor(url);
  try {
    const child = spawn(command, args, { detached: true, stdio: 'ignore' });
    // A missing opener (ENOENT) arrives as an event; unhandled, it would crash the CLI.
    child.on('error', () => {});
    child.unref();
  } catch {
    // Headless or locked-down machine: the URL in the terminal is the fallback.
  }
}
