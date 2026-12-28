// SPDX-License-Identifier: MIT
// Copyright 2025-2026 The LoopScale Authors

/**
 * Reads loopscale.yaml under the schema a deploy from GitHub reads it with.
 *
 * loopscale.schema.json is a byte for byte copy of loop-runtime
 * `api/internal/descriptor/loopscale.schema.json`, and tests/contract/descriptor-corpus a
 * copy of its `testdata/corpus`: for every case of the corpus this module and the API
 * answer the same descriptor or the same problems, with the same words. A change here is a
 * change of that contract, made in loop-runtime first (`npm run descriptor:check` compares
 * the copies).
 *
 * A descriptor is refused, never repaired: a field the schema does not declare, a value
 * of the wrong type or out of its bounds, and a broken rule between fields each come back
 * as a DescriptorProblem that names the field.
 */

import YAML from 'js-yaml';
import Ajv2020, { type ErrorObject } from 'ajv/dist/2020';
import schema from './loopscale.schema.json';

/** The largest descriptor read, in bytes. A real one is a few hundred. */
export const MAX_DESCRIPTOR_BYTES = 1 << 20;

/** How deep a document may nest. The schema needs four levels. */
const MAX_DEPTH = 64;

/**
 * How many values a document may expand to, aliases followed. A descriptor has a few
 * hundred; an alias of an alias of a list repeats a value exponentially within the size
 * bound.
 */
const MAX_VALUES = 10000;

/** Defaults the schema documents and both readers apply. */
export const DESCRIPTOR_DEFAULTS = {
  type: 'server',
  path: '.',
  port: 8080,
  healthcheck: '/health',
  autoscalingMin: 1,
  autoscalingMax: 3,
  targetCPU: 80,
} as const;

export type AppType = 'server' | 'worker' | 'run';

/** The autoscaling block as written: a field left out is undefined. */
export interface DescriptorAutoscaling {
  min?: number;
  max?: number;
  targetCPU?: number;
}

/** One app as written. */
export interface DescriptorApp {
  runtime: 'node' | 'python';
  start: string;
  type?: AppType;
  path?: string;
  port?: number;
  healthcheck?: string;
  timeout?: number;
  replicas?: number;
  autoscaling?: DescriptorAutoscaling;
  secrets?: string[];
}

/** A descriptor that passed the schema and the rules, as written. */
export interface Descriptor {
  version?: 1;
  project?: string;
  apps: Record<string, DescriptorApp>;
}

/**
 * An app with the defaults applied. port is 0 for a worker and a run; healthcheck is empty for
 * a run; timeout is 0 for a server and a worker; replicas is 0 beside autoscaling.
 */
export interface ResolvedApp {
  runtime: string;
  start: string;
  type: AppType;
  path: string;
  port: number;
  healthcheck: string;
  timeout: number;
  replicas: number;
  autoscaling: { min: number; max: number; targetCPU: number } | null;
  secrets: string[];
}

export interface ResolvedDescriptor {
  version: number;
  project: string;
  apps: Record<string, ResolvedApp>;
}

/** One reason a descriptor is refused. field is the path, as apps.web.port; empty for the document. */
export interface DescriptorProblem {
  field: string;
  message: string;
}

export function problemText(p: DescriptorProblem): string {
  return `${p.field === '' ? 'document' : p.field}: ${p.message}`;
}

/**
 * Why a descriptor is refused: `reason` when it could not be read as YAML at all,
 * `problems` otherwise, sorted by field.
 */
export class DescriptorError extends Error {
  public readonly code = 'INVALID_DESCRIPTOR';
  constructor(
    public readonly reason: string,
    public readonly problems: readonly DescriptorProblem[],
  ) {
    super(reason !== '' ? reason : `is invalid: ${problems.map(problemText).join('; ')}`);
    this.name = 'DescriptorError';
  }
}

/** The names of the fields the schema declares at each level, for the type checks of the tests. */
export const DESCRIPTOR_FIELDS: readonly (keyof Descriptor)[] = ['apps', 'project', 'version'];
export const APP_FIELDS: readonly (keyof DescriptorApp)[] = [
  'autoscaling', 'healthcheck', 'path', 'port', 'replicas', 'runtime', 'secrets', 'start', 'timeout', 'type',
];
export const AUTOSCALING_FIELDS: readonly (keyof DescriptorAutoscaling)[] = ['max', 'min', 'targetCPU'];

type SchemaObject = Record<string, unknown>;

const ajv = new Ajv2020({ allErrors: true, strict: true });
ajv.addKeyword({ keyword: 'x-pattern-hint', schemaType: 'string' });
ajv.addKeyword({ keyword: 'x-not-hint', schemaType: 'string' });
const validateSchema = ajv.compile(schema);

/**
 * Refuses the non-specific tag `!`. js-yaml keeps `! 123` as the text "123" while the
 * API's YAML reader resolves it as the integer 123, so the two would read different
 * values; the API refuses it, and so does this (#1375).
 */
function refuseNonSpecificTag(event: YAML.EventType, state: YAML.State): void {
  // The typings leave out the tag and line js-yaml sets on its state.
  const node = state as unknown as { tag: string | null; line: number };
  if (event === 'close' && node.tag === '!') {
    throw new Error(`line ${node.line + 1}: the non-specific tag ! is not supported`);
  }
}

/**
 * The text of a descriptor, refusing what the two readers decode differently. The API
 * reads UTF-16 when the file starts with its byte order mark, so only UTF-8 is read. Its
 * YAML 1.1 reader ends a line at U+0085, U+2028 and U+2029, which YAML 1.2 keeps as
 * text, so a comment or a value would end at different places (loop-runtime #1375).
 */
function unambiguousText(content: string | Buffer): string {
  let text: string;
  if (typeof content === 'string') {
    text = content;
  } else {
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(content);
    } catch {
      throw new Error('is not UTF-8 text');
    }
  }
  let line = 1;
  for (const ch of text) {
    if (ch === '\n') {
      line++;
    } else if (ch === '\u0085' || ch === '\u2028' || ch === '\u2029') {
      const code = ch.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0');
      throw new Error(`line ${line}: holds U+${code}, which YAML 1.1 reads as a line break and YAML 1.2 as text`);
    }
  }
  return text;
}

/** Parses a descriptor. Throws a DescriptorError when it is refused. */
export function parseDescriptor(content: string | Buffer): Descriptor {
  const size = typeof content === 'string' ? Buffer.byteLength(content, 'utf8') : content.length;
  if (size > MAX_DESCRIPTOR_BYTES) {
    throw new DescriptorError(`is larger than ${MAX_DESCRIPTOR_BYTES} bytes`, []);
  }
  let instance: unknown;
  try {
    // CORE_SCHEMA is YAML 1.2's: null, booleans, integers, floats and strings. The API
    // resolves scalars the same way (no dates, no `<<` merges, `yes` is a string).
    instance = YAML.load(unambiguousText(content), { schema: YAML.CORE_SCHEMA, listener: refuseNonSpecificTag }) ?? null;
  } catch (err) {
    throw new DescriptorError(`is not valid YAML: ${(err as Error).message}`, []);
  }
  const shape = shapeProblem(instance);
  if (shape !== undefined) {
    throw new DescriptorError(`is not valid YAML: ${shape}`, []);
  }
  const nonFinite = nonFiniteNumbers(instance, []);
  if (nonFinite.length > 0) {
    throw new DescriptorError('', sortProblems(nonFinite));
  }
  if (!validateSchema(instance)) {
    const errors = validateSchema.errors ?? [];
    // A value of the wrong type is named once, by its type: the other keywords of its
    // schema say nothing more about it.
    const wrongType = new Set(errors.filter((e) => e.keyword === 'type').map((e) => e.instancePath));
    const problems = errors
      .filter((e) => e.keyword === 'type' || e.propertyName !== undefined || !wrongType.has(e.instancePath))
      .flatMap((e) => render(instance, e));
    throw new DescriptorError('', sortProblems(problems));
  }
  const descriptor = instance as unknown as Descriptor;
  const broken = checkRules(descriptor);
  if (broken.length > 0) {
    throw new DescriptorError('', sortProblems(broken));
  }
  return descriptor;
}

/** Applies the defaults the schema documents. */
export function resolveApp(app: DescriptorApp): ResolvedApp {
  const type = app.type ?? DESCRIPTOR_DEFAULTS.type;
  return {
    runtime: app.runtime,
    start: app.start,
    type,
    path: app.path ?? DESCRIPTOR_DEFAULTS.path,
    port: type === 'server' ? (app.port ?? DESCRIPTOR_DEFAULTS.port) : 0,
    // A run is not probed: it takes no healthcheck and stops after its timeout instead.
    healthcheck: type === 'run' ? '' : (app.healthcheck ?? DESCRIPTOR_DEFAULTS.healthcheck),
    timeout: type === 'run' ? (app.timeout as number) : 0,
    // 0 when the app declares no count: the platform picks it.
    replicas: app.autoscaling ? 0 : (app.replicas ?? 0),
    autoscaling: app.autoscaling
      ? {
          min: app.autoscaling.min ?? DESCRIPTOR_DEFAULTS.autoscalingMin,
          max: app.autoscaling.max ?? DESCRIPTOR_DEFAULTS.autoscalingMax,
          targetCPU: app.autoscaling.targetCPU ?? DESCRIPTOR_DEFAULTS.targetCPU,
        }
      : null,
    secrets: [...(app.secrets ?? [])],
  };
}

export function resolveDescriptor(d: Descriptor): ResolvedDescriptor {
  const apps: Record<string, ResolvedApp> = {};
  for (const [name, app] of Object.entries(d.apps)) {
    apps[name] = resolveApp(app);
  }
  return { version: d.version ?? 1, project: d.project ?? '', apps };
}

/** The rules between fields the schema does not express. The API applies the same, with the same words. */
function checkRules(d: Descriptor): DescriptorProblem[] {
  const problems: DescriptorProblem[] = [];
  for (const name of Object.keys(d.apps).sort(byCodePoint)) {
    const app = d.apps[name];
    const at = fieldPath(['apps', name]);
    const worker = app.type === 'worker';
    if (app.type === 'run') {
      problems.push(...runRules(at, app));
    } else if (app.timeout !== undefined) {
      problems.push({ field: `${at}.timeout`, message: 'only a run takes a timeout; remove timeout or set type: run' });
    }
    if (worker && app.port !== undefined) {
      problems.push({ field: `${at}.port`, message: 'a worker receives no traffic and takes no port; remove port or set type: server' });
    }
    const dup = repeated(app.secrets ?? []);
    if (dup !== undefined) {
      problems.push({ field: `${at}.secrets`, message: `must not repeat an entry, got ${quote(dup)} twice` });
    }
    if (app.replicas !== undefined && app.autoscaling !== undefined) {
      problems.push({ field: at, message: 'replicas and autoscaling exclude each other; keep replicas for a fixed count or autoscaling for a range' });
    }
    if (app.autoscaling === undefined) {
      continue;
    }
    const min = app.autoscaling.min ?? DESCRIPTOR_DEFAULTS.autoscalingMin;
    const max = app.autoscaling.max ?? DESCRIPTOR_DEFAULTS.autoscalingMax;
    if (max < min) {
      problems.push({
        field: `${at}.autoscaling`,
        message: `max (${declared(max, app.autoscaling.max)}) must be at least min (${declared(min, app.autoscaling.min)})`,
      });
    }
    if (worker && min === 0) {
      problems.push({ field: `${at}.autoscaling.min`, message: 'a worker cannot scale to zero, because no request wakes it; set min to 1 or more' });
    }
  }
  return problems;
}

/**
 * The rules of a run: it stops after its timeout, and it is one program a workflow starts, so it
 * takes no traffic, no probe and no replica count.
 */
function runRules(at: string, app: DescriptorApp): DescriptorProblem[] {
  const problems: DescriptorProblem[] = [];
  if (app.timeout === undefined) {
    problems.push({ field: `${at}.timeout`, message: 'a run stops after timeout seconds, so it needs one; set timeout from 1 to 86400' });
  }
  if (app.port !== undefined) {
    problems.push({ field: `${at}.port`, message: 'a run receives no traffic and takes no port; remove port' });
  }
  if (app.healthcheck !== undefined) {
    problems.push({ field: `${at}.healthcheck`, message: 'a run is not probed for readiness; remove healthcheck' });
  }
  if (app.replicas !== undefined) {
    problems.push({ field: `${at}.replicas`, message: 'a run starts one pod each time a workflow asks for it, not a count of replicas; remove replicas' });
  }
  if (app.autoscaling !== undefined) {
    problems.push({ field: `${at}.autoscaling`, message: 'a run starts one pod each time a workflow asks for it and does not scale; remove autoscaling' });
  }
  return problems;
}

/** The first entry of list that an earlier one repeats. */
function repeated(list: readonly string[]): string | undefined {
  const seen = new Set<string>();
  for (const v of list) {
    if (seen.has(v)) return v;
    seen.add(v);
  }
  return undefined;
}

function declared(value: number, field: number | undefined): string {
  return field === undefined ? `${value}, the default` : String(value);
}

/** Orders strings by code point, as Go compares them, not by UTF-16 unit. */
function byCodePoint(a: string, b: string): number {
  const x = [...a];
  const y = [...b];
  for (let i = 0; i < Math.min(x.length, y.length); i++) {
    const d = (x[i].codePointAt(0) as number) - (y[i].codePointAt(0) as number);
    if (d !== 0) return d;
  }
  return x.length - y.length;
}

function sortProblems(problems: DescriptorProblem[]): DescriptorProblem[] {
  return problems.sort((a, b) => byCodePoint(a.field, b.field) || byCodePoint(a.message, b.message));
}

/**
 * Walks the document as the API walks it: the root at level 0, each value one level
 * below its container, an alias where it is written. Says why a document is refused
 * before any field is read, or undefined. A cycle of aliases nests without end.
 */
function shapeProblem(instance: unknown): string | undefined {
  let values = 0;
  const walk = (v: unknown, depth: number): string | undefined => {
    if (depth > MAX_DEPTH) return `nests deeper than ${MAX_DEPTH} levels`;
    if (++values > MAX_VALUES) return `expands to more than ${MAX_VALUES} values`;
    if (v === null || typeof v !== 'object') return undefined;
    for (const child of Array.isArray(v) ? v : Object.values(v)) {
      const problem = walk(child, depth + 1);
      if (problem !== undefined) return problem;
    }
    return undefined;
  };
  return walk(instance, 0);
}

function nonFiniteNumbers(v: unknown, at: string[]): DescriptorProblem[] {
  if (typeof v === 'number') {
    if (Number.isFinite(v)) return [];
    const spelled = Number.isNaN(v) ? '.nan' : v > 0 ? '.inf' : '-.inf';
    return [{ field: fieldPath(at), message: `must be a finite number, got ${spelled}` }];
  }
  if (Array.isArray(v)) {
    return v.flatMap((item, i) => nonFiniteNumbers(item, [...at, String(i)]));
  }
  if (v !== null && typeof v === 'object') {
    const object = v as Record<string, unknown>;
    return Object.keys(object).sort(byCodePoint).flatMap((k) => nonFiniteNumbers(object[k], [...at, k]));
  }
  return [];
}

function render(instance: unknown, e: ErrorObject): DescriptorProblem[] {
  if (e.keyword === 'propertyNames') {
    // The failed keyword of the name is reported on its own, with the name.
    return [];
  }
  const at = pointerTokens(e.instancePath);
  const s = schemaObjectAt(e.schemaPath);
  const name = e.propertyName;
  const field = name === undefined ? at : [...at, name];
  const value = name === undefined ? valueAt(instance, at) : name;
  let message: string;
  switch (e.keyword) {
    case 'required':
      return [{ field: fieldPath([...at, (e.params as { missingProperty: string }).missingProperty]), message: 'missing required field' }];
    case 'additionalProperties': {
      const unknown = (e.params as { additionalProperty: string }).additionalProperty;
      const suggestion = suggest(unknown, Object.keys((s.properties as SchemaObject | undefined) ?? {}).sort());
      return [{
        field: fieldPath([...at, unknown]),
        message: suggestion === '' ? 'unknown field' : `unknown field, did you mean ${quote(suggestion)}?`,
      }];
    }
    case 'type':
      message = `expected ${typeName(s.type)}, got ${describe(value)}`;
      break;
    case 'enum':
      message = `expected one of ${(s.enum as unknown[]).map(literal).join(', ')}, got ${describe(value)}`;
      break;
    case 'minimum':
      message = `must be at least ${literal(s.minimum)}, got ${literal(value)}`;
      break;
    case 'maximum':
      message = `must be at most ${literal(s.maximum)}, got ${literal(value)}`;
      break;
    case 'minLength':
      message = s.minLength === 1
        ? 'must not be empty'
        : `must be at least ${String(s.minLength)} characters long, got ${[...(value as string)].length}`;
      break;
    case 'maxLength':
      message = `must be at most ${String(s.maxLength)} characters long, got ${[...(value as string)].length}`;
      break;
    case 'pattern':
      message = name === undefined ? `${String(s['x-pattern-hint'])}, got ${describe(value)}` : String(s['x-pattern-hint']);
      break;
    case 'minProperties':
      message = s.minProperties === 1 ? 'must not be empty' : `must have at least ${String(s.minProperties)} entries`;
      break;
    case 'maxItems':
      message = `must have at most ${String(s.maxItems)} entries, got ${(value as unknown[]).length}`;
      break;
    case 'not':
      message = `${String(s['x-not-hint'])}, got ${describe(value)}`;
      break;
    case 'maxProperties':
      message = `must have at most ${String(s.maxProperties)} entries, got ${Object.keys(value as object).length}`;
      break;
    default:
      message = `is refused by the schema keyword ${e.keyword}`;
  }
  if (name !== undefined) {
    message = `invalid name, ${message}`;
  }
  return [{ field: fieldPathIn(instance, field), message }];
}

function pointerTokens(pointer: string): string[] {
  if (pointer === '') return [];
  return pointer.slice(1).split('/').map((t) => t.replace(/~1/g, '/').replace(/~0/g, '~'));
}

/** The schema object that holds the keyword a schemaPath ends with. */
function schemaObjectAt(schemaPath: string): SchemaObject {
  const tokens = pointerTokens(schemaPath.replace(/^#/, ''));
  tokens.pop();
  let node: unknown = schema;
  for (const t of tokens) {
    node = (node as SchemaObject)[t];
  }
  return node as SchemaObject;
}

function valueAt(instance: unknown, at: string[]): unknown {
  let v = instance;
  for (const t of at) {
    if (v === null || typeof v !== 'object') return undefined;
    v = (v as Record<string, unknown>)[t];
  }
  return v;
}

function typeName(t: unknown): string {
  if (t === 'object') return 'mapping';
  if (t === 'array') return 'list';
  return String(t);
}

/** Names a value's YAML kind and, for a scalar, the value itself. */
function describe(v: unknown): string {
  if (v === null || v === undefined) return 'null';
  if (typeof v === 'boolean') return `boolean ${String(v)}`;
  if (typeof v === 'string') return `string ${quote(v)}`;
  if (typeof v === 'number') return `${Number.isInteger(v) ? 'integer' : 'number'} ${String(v)}`;
  if (Array.isArray(v)) return 'list';
  return 'mapping';
}

function literal(v: unknown): string {
  return typeof v === 'string' ? quote(v) : String(v);
}

/** How much of a value a message repeats. */
const MAX_QUOTED = 64;

/** Writes s between double quotes, escaping what the API escapes. A longer value is cut. */
export function quote(s: string): string {
  let chars = [...s];
  const cut = chars.length > MAX_QUOTED;
  if (cut) chars = chars.slice(0, MAX_QUOTED);
  let out = '"';
  for (const c of chars) {
    const code = c.codePointAt(0) as number;
    if (c === '"') out += '\\"';
    else if (c === '\\') out += '\\\\';
    else if (c === '\n') out += '\\n';
    else if (c === '\r') out += '\\r';
    else if (c === '\t') out += '\\t';
    else if (code < 0x20 || code === 0x7f) out += `\\u${code.toString(16).padStart(4, '0')}`;
    else out += c;
  }
  return `${out}${cut ? '...' : ''}"`;
}

const IDENTIFIER = /^[A-Za-z0-9_-]+$/;

/** Writes a location of instance as fieldPath does, with an index of a list as [1]. */
function fieldPathIn(instance: unknown, at: readonly string[]): string {
  let out = '';
  let node = instance;
  at.forEach((token, i) => {
    if (Array.isArray(node)) {
      out += `[${token}]`;
      node = node[Number(token)];
      return;
    }
    if (IDENTIFIER.test(token)) out += i === 0 ? token : `.${token}`;
    else out += `[${quote(token)}]`;
    node = node !== null && typeof node === 'object' ? (node as Record<string, unknown>)[token] : undefined;
  });
  return out;
}

/** Writes a location as apps.web.port, and a key that is not a plain name as apps["my app"]. */
export function fieldPath(at: readonly string[]): string {
  let out = '';
  at.forEach((token, i) => {
    if (IDENTIFIER.test(token)) out += i === 0 ? token : `.${token}`;
    else out += `[${quote(token)}]`;
  });
  return out;
}

/**
 * The known name closest to an unknown one, compared without case, when it is close
 * enough to be a typo: at most a third of the unknown name's length in edits, and at
 * least one. Empty when none is.
 */
export function suggest(unknown: string, known: readonly string[]): string {
  const limit = Math.max(1, Math.floor([...unknown].length / 3));
  let best = '';
  let bestDistance = limit + 1;
  for (const k of known) {
    const d = editDistance(unknown.toLowerCase(), k.toLowerCase());
    if (d < bestDistance) {
      best = k;
      bestDistance = d;
    }
  }
  return best;
}

/** Optimal string alignment distance: insertions, deletions, substitutions and swaps of neighbours. */
function editDistance(a: string, b: string): number {
  const ra = [...a];
  const rb = [...b];
  const d: number[][] = Array.from({ length: ra.length + 1 }, (_, i) => [i, ...new Array<number>(rb.length).fill(0)]);
  for (let j = 0; j <= rb.length; j++) d[0][j] = j;
  for (let i = 1; i <= ra.length; i++) {
    for (let j = 1; j <= rb.length; j++) {
      const cost = ra[i - 1] === rb[j - 1] ? 0 : 1;
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + cost);
      if (i > 1 && j > 1 && ra[i - 1] === rb[j - 2] && ra[i - 2] === rb[j - 1]) {
        d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
      }
    }
  }
  return d[ra.length][rb.length];
}
