// SPDX-License-Identifier: MIT
// Copyright 2025-2026 The LoopScale Authors

import { promises as fsPromises } from 'fs';
import * as path from 'path';
import { ApiError } from '../api/client';
import { UPLOAD_TIMEOUT_MS } from '../config/constants';
import type { UploadResult } from '../commands/deploy-types';
import type { SourceProvenance } from './source-tree';

export type { UploadResult } from '../commands/deploy-types';

/**
 * Create a Blob from a file by reading it into memory.
 *
 * Plan v1.2 T5.2 (M5) — uses await fs.promises.readFile so the event loop
 * is not blocked while large bundles (up to MAX_BUNDLE_SIZE_BYTES, 500MB)
 * are loaded. openAsBlob (Node 20.8+ streaming) is intentionally still
 * avoided because its lazy file handle can cause intermittent multipart
 * upload failures (422) when the file handle becomes unavailable during
 * fetch. Plan v1.2 T5.3 audited this on Node 22 and the upstream issue is
 * still open as of 2026-06-06 — keep the buffered approach until the
 * Node bug is fixed.
 */
async function fileBlob(filePath: string, contentType: string): Promise<Blob> {
  const data = await fsPromises.readFile(filePath);
  return new Blob([data], { type: contentType });
}

/**
 * Uploads a source archive with its services.json. The caller passes the
 * manifest's bytes, read once by the deploy, so the manifest sent is the one
 * the deploy derived its apps from; the form field is `services_json`. The
 * API refuses the legacy `loopscale_yaml` field with an actionable E-009 error.
 */
export async function uploadSource(
  baseURL: string,
  token: string | null,
  bundlePath: string,
  servicesJson: Buffer,
  provenance: SourceProvenance,
): Promise<UploadResult> {
  // Plan v1.2 EC-5 (multipart field order): services_json MUST be appended
  // BEFORE bundle. Node's fetch + FormData preserves insertion order; the
  // API parses via ParseMultipartForm which is technically order-agnostic
  // but downstream debuggers + ADR D9 wire spec rely on this convention.
  // The bytes the deploy read once and derived its apps from.
  const jsonBlob = new Blob([new Uint8Array(servicesJson)], { type: 'application/json' });
  const bundleBlob = await fileBlob(bundlePath, 'application/octet-stream');

  const formData = new FormData();
  formData.append('services_json', jsonBlob, 'services.json');
  // Provenance only: the platform names the source by the archive's content.
  if (provenance.commit !== null) {
    formData.append('source_commit', provenance.commit);
    formData.append('source_tree_modified', String(provenance.treeModified));
  }
  formData.append('bundle', bundleBlob, path.basename(bundlePath));

  const headers: Record<string, string> = {};
  if (token) {
    headers['Authorization'] = `Bearer ${token}`;
  }

  let resp: Response;
  try {
    resp = await fetch(`${baseURL}/api/v1/source/upload`, {
      method: 'POST',
      headers,
      body: formData,
      signal: AbortSignal.timeout(UPLOAD_TIMEOUT_MS),
    });
  } catch (err) {
    const isTimeout =
      (err instanceof DOMException && err.name === 'TimeoutError') ||
      (err instanceof Error && err.name === 'TimeoutError');

    if (isTimeout) {
      // Plan v1.2 T5.1 — preserve cause chain so LOOPSCALE_DEBUG can surface it.
      throw new ApiError(
        `Upload to the LoopScale API at ${baseURL} timed out. Check your connection and try again.`,
        3,
        0,
        'UPLOAD_TIMEOUT',
        err,
      );
    }

    const message = err instanceof Error ? err.message : String(err);
    const cause = err instanceof Error && 'cause' in err
      ? String((err as Error & { cause?: unknown }).cause)
      : '';

    if (
      message.includes('fetch failed') ||
      message.includes('ECONNREFUSED') ||
      cause.includes('ECONNREFUSED')
    ) {
      throw new ApiError(
        `Cannot reach the LoopScale API at ${baseURL}: ${message}${cause && !message.includes(cause) ? ` (${cause.replace(/^Error: /, '')})` : ''}. Check LOOPSCALE_URL and your connection.`,
        3,
        0,
        'CONNECTION_REFUSED',
        err,
      );
    }

    throw new ApiError(
      `Upload to the LoopScale API at ${baseURL} failed: ${message}. Check your connection and try again.`,
      3,
      0,
      'UPLOAD_FAILED',
      err,
    );
  }

  if (!resp.ok) {
    let serverMessage: string | null = null;
    let serverCode: string | undefined;
    let upgradeUrl: string | undefined;
    try {
      const body = (await resp.json()) as { code?: string; message?: string; upgrade_url?: string };
      upgradeUrl = body.upgrade_url;
      if (body.message) {
        serverMessage = body.message;
      }
      if (body.code) {
        serverCode = body.code;
      }
    } catch {
      // Non-JSON response body — use fallback message
    }

    // Reuse the same exit code mapping as ApiClient.mapError to avoid
    // divergence (previously had a duplicate mapStatusToExitCode here).
    throw ApiError.fromHttpStatus(resp.status, serverMessage, serverCode, upgradeUrl);
  }

  const answer: unknown = await resp.json();
  // Anything but an object describes no archive: read as one with no fields,
  // it is refused below as an incompatible API.
  const result: Partial<UploadResult> =
    typeof answer === 'object' && answer !== null && !Array.isArray(answer) ? answer : {};
  // An API from before source archives answers without the digest and size of
  // the archive it stored: it caps uploads at 64 MiB and rebuilds them as a git
  // commit, which can drop files a .loopscaleignore re-included. Stop before a
  // build starts from a tree other than the one packed here.
  if (typeof result.source_digest !== 'string' || !/^[0-9a-f]{64}$/.test(result.source_digest) ||
      result.source_size === undefined) {
    throw new ApiError(
      `The LoopScale API at ${baseURL} does not take source archives yet: it did not confirm the archive it stored, ` +
        'so no build was started. Update the platform, or deploy with a CLI older than this one.',
      1,
      resp.status,
      'API_INCOMPATIBLE',
    );
  }
  // The reference a deploy names is ch-<digest> of the stored archive, and the
  // size a count of its bytes. The digest is not compared with the archive
  // packed here: the platform stores the archive it rewrites in canonical form.
  if (result.commit_sha !== `ch-${result.source_digest}` ||
      typeof result.source_size !== 'number' || !Number.isSafeInteger(result.source_size) || result.source_size <= 0 ||
      !Array.isArray(result.apps) || !result.apps.every((app: unknown) => typeof app === 'string')) {
    throw new ApiError(
      `The LoopScale API at ${baseURL} answered the upload with a reference (${String(result.commit_sha)}), ` +
        `size (${String(result.source_size)}) or app list that does not describe the archive it stored ` +
        `(sha256 ${result.source_digest}), so no build was started. Report it to the platform's operators.`,
      1,
      resp.status,
      'API_INCOMPATIBLE',
    );
  }
  return { ...result, commit_sha: result.commit_sha, apps: result.apps, source_digest: result.source_digest, source_size: result.source_size };
}
