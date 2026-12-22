// SPDX-License-Identifier: MIT
// Copyright 2025-2026 The LoopScale Authors
//
// Plan v1.1 T1.1 (loopscale-cli-vercel-like-ux): discovery of `.loopscale/services.json`
// for the deploy upload payload. Replaces the misdirected `findLoopScaleYaml`
// usage at the upload boundary (which was silently shipping YAML bytes inside
// the `services_json` form field per Plan B v3.1 cutover gap).
//
// EC-4 absorbed: --services-json <path> override for users with custom
// `distDir` in `loopscale.config.ts` (e.g. distDir: 'out' → out/services.json).

import * as fs from 'fs';
import * as path from 'path';
import type { LoopScaleYamlApp, LoopScaleYamlResult } from './loopscale-yaml';

/**
 * Where a manifest may be, relative to a directory. `.loopzero/` is what the LoopZero
 * framework writes.
 */
const SERVICES_JSON_RELATIVES: readonly string[] = ['.loopzero'].map((dir) =>
  path.join(dir, 'services.json'),
);

/**
 * The paths under dir where discovery looks for a manifest. A deploy that found
 * none there records them, and refuses an archive that holds one of them.
 */
export function servicesJsonCandidates(dir: string): string[] {
  return SERVICES_JSON_RELATIVES.map((relative) => path.join(dir, relative));
}

/**
 * Thrown when `--services-json <path>` was supplied but the target file does
 * not exist. Distinct from "no services.json discovered" because the user
 * explicitly pointed at a path that must resolve.
 */
export class ServicesJsonOverrideError extends Error {
  public readonly code = 'SERVICES_JSON_OVERRIDE_INVALID';
  constructor(suppliedPath: string) {
    super(
      `--services-json ${suppliedPath}: file not found. ` +
        'Fix the path, or drop the flag to have the manifest built from loopscale.yaml.',
    );
    this.name = 'ServicesJsonOverrideError';
  }
}

/**
 * Walk up from `cwd` to `gitRoot` looking for `.loopscale/services.json`. Returns
 * the path to the first match or `null` when none found before the boundary.
 *
 * EC-4 absorbed: when `overridePath` is supplied, the walk-up is bypassed and
 * the supplied path is validated via `existsSync`. Missing target throws
 * `ServicesJsonOverrideError` (callers convert to exit code 1).
 */
export function findServicesJson(
  cwd: string,
  gitRoot: string,
  overridePath?: string,
): { path: string } | null {
  if (overridePath !== undefined && overridePath !== '') {
    const resolved = path.isAbsolute(overridePath)
      ? overridePath
      : path.join(cwd, overridePath);
    if (!fs.existsSync(resolved)) {
      throw new ServicesJsonOverrideError(overridePath);
    }
    return { path: resolved };
  }

  let dir = cwd;
  while (true) {
    for (const relative of SERVICES_JSON_RELATIVES) {
      const candidate = path.join(dir, relative);
      if (fs.existsSync(candidate)) {
        return { path: candidate };
      }
    }
    if (dir === gitRoot || dir === path.dirname(dir)) {
      return null;
    }
    dir = path.dirname(dir);
  }
}

/**
 * parseServicesRuntimes maps each services.json service `name` → its declared
 * `runtime` (python|node). simplify-deploy-loopzero-runtime-wiring T3.1a (F-dom-2):
 * the build pipeline dispatches the build strategy on `runtime`, so the deploy
 * payload must carry it. A malformed services.json yields an empty map (callers
 * treat enrichment as best-effort; the API re-validates on upload and an empty
 * runtime fails closed at build time per D4).
 */
export function parseServicesRuntimes(jsonContent: string): Record<string, string> {
  const out: Record<string, string> = {};
  try {
    const parsed = JSON.parse(jsonContent) as {
      services?: Array<{ name?: string; runtime?: string }>;
    };
    for (const s of parsed.services ?? []) {
      if (s.name && s.runtime) {
        out[s.name] = s.runtime;
      }
    }
  } catch {
    // malformed JSON → empty map (best-effort; see doc comment)
  }
  return out;
}

/**
 * parseServicesStarts mirrors parseServicesRuntimes but extracts the `start`
 * command per service. The canonical Dockerfile generator on the API side
 * requires it (no heuristic CMD fallback per simplify-deploy-loopzero-only v2.0).
 * Without this the build step `generate-dockerfile` fails with
 * `app "X" has no declared start command`.
 */
export function parseServicesStarts(jsonContent: string): Record<string, string> {
  const out: Record<string, string> = {};
  try {
    const parsed = JSON.parse(jsonContent) as {
      services?: Array<{ name?: string; start?: string }>;
    };
    for (const s of parsed.services ?? []) {
      if (s.name && s.start) {
        out[s.name] = s.start;
      }
    }
  } catch {
    // malformed JSON → empty map
  }
  return out;
}

/**
 * parseServicesHealthchecks extracts the `healthcheck` path per service, the path the
 * API probes for readiness (loop-runtime #404). A value the API would refuse is kept, so
 * the deploy can name it and stop before the upload. Malformed JSON yields an empty map.
 */
export function parseServicesHealthchecks(jsonContent: string): Record<string, string> {
  const out: Record<string, string> = {};
  try {
    const parsed = JSON.parse(jsonContent) as {
      services?: Array<{ name?: string; healthcheck?: unknown }>;
    };
    for (const s of parsed.services ?? []) {
      if (s.name && s.healthcheck != null && s.healthcheck !== '') {
        out[s.name] = String(s.healthcheck);
      }
    }
  } catch {
    // malformed JSON → empty map
  }
  return out;
}

/**
 * loopscaleYamlFromServicesJson — converte um `.loopscale/services.json` v2 no `LoopScaleYamlResult` que os
 * comandos consomem.
 *
 * POR QUE EXISTE (loopscale#165). `loopscale secret` (set/list/delete) resolvia o projeto SO pelo
 * `loopscale.yaml` legado e reprovava com "No loopscale.yaml found. Run: loopscale init" num projeto que tem
 * apenas o manifesto moderno — o formato que o proprio loopzero gera. Como `deploy`, `status` e
 * `logs` ja liam o v2, um projeto v2-puro conseguia DEPLOYAR e nao conseguia gerenciar secrets,
 * e nao havia `--project` para contornar.
 *
 * A conversao vive no adaptador de proposito. Os comandos continuam dependendo de UM
 * `LoopScaleYamlResult` (DIP) e a raiz de composicao escolhe a fonte; ensinar cada comando a ler dois
 * formatos multiplicaria a mesma decisao por comando — que foi como `secret` ficou para tras.
 *
 * Devolve `null` — nunca um resultado meio-vazio — quando o arquivo nao existe, nao e JSON, ou
 * nao declara `project`. Um `project: ''` chegaria a API como `project=` e o erro apareceria uma
 * camada adiante, como 404 sem relacao aparente com o manifesto.
 */
export function loopscaleYamlFromServicesJson(servicesJsonPath: string): LoopScaleYamlResult | null {
  let parsed: {
    project?: string;
    services?: Array<{ name?: string; runtime?: string; type?: string; port?: number | null }>;
  };
  try {
    parsed = JSON.parse(fs.readFileSync(servicesJsonPath, 'utf8')) as typeof parsed;
  } catch {
    return null;
  }
  if (!parsed.project) {
    return null;
  }

  const apps: Record<string, LoopScaleYamlApp> = {};
  for (const service of parsed.services ?? []) {
    if (!service.name) continue;
    apps[service.name] = {
      // O manifesto v2 nao declara um `path` por servico; o nome e o identificador que a API
      // usa, e e o unico dos dois campos que `secret` de fato consome.
      path: service.name,
      framework: service.runtime ?? 'unknown',
      type: service.type,
      // `?? null` e nao `?? 0`: o contrato admite `null` ("sem porta"), e 0 significaria porta
      // zero para quem le — um worker nao expoe porta.
      port: service.port ?? null,
    };
  }

  return { path: servicesJsonPath, fileName: path.basename(servicesJsonPath), content: { project: parsed.project, apps } };
}
