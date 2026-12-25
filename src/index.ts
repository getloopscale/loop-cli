// SPDX-License-Identifier: MIT
// Copyright 2025-2026 The LoopScale Authors

// Suppress Node.js ExperimentalWarning (buffer.File in Node 20 multipart uploads).
// In Node 22+ this warning is gone. Filter instead of monkey-patching process.emit.
process.removeAllListeners('warning');
process.on('warning', (warning) => {
  if (warning.name !== 'ExperimentalWarning') {
    console.warn(warning);
  }
});

import { Command, CommanderError } from 'commander';
import { initTracing, shutdownTracing, getTracer, SpanStatusCode } from './tracing';

import { ConfigStore } from './config/store';
import { getDefaultApiUrl, getCloudUrl, isApiUrlSet, ApiUrlNotSetError } from './config/constants';
import { ApiClient, abortPendingRequests, beginCommandRequests } from './api/client';
import { Formatter } from './output/formatter';
import { ensureFreshToken } from './auth/token-refresh';

import { registerAuthCommands } from './register/auth';
import { registerInitCommand } from './register/init';
import { registerDeployCommands } from './register/deploy';
import { registerProjectCommands } from './register/project';
import { registerStorageCommands } from './register/storage';
import { registerTeamCommands } from './register/team';
import { registerEnvCommands } from './register/env';
import { registerDomainCommands } from './register/domain';
import { registerSandboxCommands } from './register/sandbox';
import { registerInfraCommands } from './register/infra';
import { registerPreviewCommands } from './register/preview';
import { registerScaleCommands } from './register/scale';
import { registerDiagnosticsCommands } from './register/diagnostics';
import type { CommandDeps } from './register/types';

// --- Cleanup registry for graceful signal handling (B-09) ---
const cleanupFns: Array<() => void> = [];

export function registerCleanup(fn: () => void): void {
  cleanupFns.push(fn);
}

export function deregisterCleanup(fn: () => void): void {
  const idx = cleanupFns.indexOf(fn);
  if (idx !== -1) cleanupFns.splice(idx, 1);
}

function runCleanup(): void {
  for (const fn of cleanupFns) {
    try { fn(); } catch { /* ignore cleanup errors */ }
  }
  cleanupFns.length = 0;
}

process.on('SIGINT', () => { runCleanup(); process.exit(130); });
process.on('SIGTERM', () => { runCleanup(); process.exit(143); });

// Whether the running command already reported its result because it timed out.
let outputClosed = false;

/** Writes a line of the running command's output, unless the command already timed out. */
export function writeOutput(msg: string): void {
  if (!outputClosed) process.stdout.write(msg + '\n');
}

/** Writes a line of the running command's errors, unless the command already timed out. */
export function writeErrorOutput(msg: string): void {
  if (!outputClosed) process.stderr.write(msg + '\n');
}

/**
 * Rejects with `message` when the command takes longer than `ms`. The caller's handler for the
 * rejection reports the timeout; after it ran, nothing the command started may act or write
 * (getloopscale/loop-runtime#1441): its requests are aborted and its output is dropped, so the
 * abort it sees is not reported as a second result. The handler runs before that only when it
 * is attached to the returned promise itself (`.catch` on it, or `await` it in a `try`): a
 * `.then` between them, or an `async` wrapper here, would run it a tick too late.
 */
export function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(message));
      // Queued after the handlers the rejection runs, which write the timeout.
      queueMicrotask(() => {
        outputClosed = true;
        abortPendingRequests();
      });
    }, ms);
    promise
      .then((value) => {
        clearTimeout(timer);
        resolve(value);
      })
      .catch((err) => {
        clearTimeout(timer);
        reject(err);
      });
  });
}

export function createProgram(): Command {
  const program = new Command();

  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { version: cliVersion } = require('../package.json');

  program
    .name('loopscale')
    .version(cliVersion)
    .description('CLI-first deploys for LoopScale: one command from monorepo to running service')
    .option('--json', 'Output in JSON format');

  // F-05: Configure Commander to output JSON errors when --json is present.
  // F-03 (CHG-2026-04-29-DOGFOOD T1.2): Commander's outputError fires for
  // parse errors (unknown option/command, missing arg). We seta
  // `process.exitCode = 1` here como guarantee — em algumas versões do
  // Commander, exitOverride é silenciosamente engolido quando configureOutput
  // está presente, então este é o mais confiável "ponto de set" para exit
  // code 1 em parse errors.
  program.configureOutput({
    writeOut: (str: string) => process.stdout.write(str),
    writeErr: (str: string) => {
      if (process.argv.includes('--json')) {
        const cleaned = str.replace(/^error:\s*/i, '').trim();
        process.stdout.write(JSON.stringify({
          error: cleaned,
          exit_code: 1,
          code: 'COMMAND_VALIDATION_ERROR',
        }) + '\n');
      } else {
        process.stderr.write(str);
      }
      // F-03: Rule 4 mandates exit 1 for usage errors. Set exitCode here.
      process.exitCode = 1;
    },
    outputError: (str: string, write: (s: string) => void) => write(str),
  });

  const configStore = ConfigStore.default();
  const isCI = Formatter.detectCI();
  const writeTo = writeOutput;
  const writeError = writeErrorOutput;

  // Token refresh callback — used by ApiClient when a 401 is received.
  // CHG-2026-04-23-AUDIT-16: ensureFreshToken no longer writes to stderr;
  // caller handles error presentation (json/human) after receiving null.
  const handleUnauthorized = async (): Promise<string | null> => {
    return ensureFreshToken({
      getToken: () => configStore.getToken(),
      getRefreshToken: () => configStore.getRefreshToken(),
      isTokenExpired: () => true, // Already got 401 — treat as expired
      saveToken: (t, e, tm, rt, ei) => configStore.saveToken(t, e, tm, rt, ei),
      getEmail: () => configStore.getEmail(),
      getTeam: () => configStore.getTeam(),
      fetchFn: fetch,
    });
  };

  // Shared dependencies for all register functions
  const deps: CommandDeps = {
    program,
    configStore,
    isCI,
    writeTo,
    writeError,
    mkApiClient: (baseURL?: string) => new ApiClient({
      baseURL: baseURL ?? getDefaultApiUrl(),
      token: configStore.getToken() ?? undefined,
      onUnauthorized: handleUnauthorized,
    }),
    getToken: () => configStore.getToken(),
    getGlobalOpts: () => program.opts(),
    handleUnauthorized,
    // Read when an action needs them, never here: LOOPSCALE_URL has no default (#92).
    get apiUrl() { return getDefaultApiUrl(); },
    get cloudUrl() { return getCloudUrl(); },
    withTimeout,
  };

  // Commands that need the API refuse before they start when LOOPSCALE_URL is not set (#92).
  // The root action is skipped: it re-parses as `deploy`, which is checked then.
  program.hook('preAction', (_root, actionCommand) => {
    if (actionCommand === program || !needsApi(actionCommand) || isApiUrlSet()) return;
    const err = new ApiUrlNotSetError();
    if (program.opts().json) {
      writeTo(JSON.stringify({ error: err.message, code: err.code, exit_code: 1 }));
    } else {
      writeError(err.message);
    }
    process.exitCode = 1;
    throw new CommanderError(1, 'loopscale.apiUrlNotSet', err.message);
  });

  // Register all command groups
  registerAuthCommands(deps);
  // Plan B v3.1 T-B.2 — `loopscale init` removed (LoopZero-only cutover).
  registerInitCommand(deps);
  registerDeployCommands(deps);
  registerProjectCommands(deps);
  registerStorageCommands(deps);
  registerTeamCommands(deps);
  registerEnvCommands(deps);
  registerDomainCommands(deps);
  registerSandboxCommands(deps);
  registerInfraCommands(deps);
  registerPreviewCommands(deps);
  registerScaleCommands(deps);
  registerDiagnosticsCommands(deps);

  // Plan v1.1 T4.1 (loopscale-cli-vercel-like-ux) — zero-config delegation.
  // `loopscale` with no positional subcommand and no --help/--version routes to
  // `loopscale deploy` (Vercel-parity ergonomic). EC-8 absorbed: help/version
  // flags ALWAYS win, regardless of argv position; Commander handles them
  // via exitOverride before this action fires, but we also guard
  // defensively in case the action is reached.
  program.argument('[args...]');
  program.action(async (args: string[]) => {
    const globalOpts = program.opts();
    const unknownCommand = args.length > 0 ? args[0] : null;

    // EC-8 — explicit guard: never delegate when --help/-h/--version/-V is
    // anywhere in argv. Commander typically handles these earlier; this is a
    // belt-and-suspenders check.
    const argv = process.argv.slice(2);
    if (
      argv.includes('--help') ||
      argv.includes('-h') ||
      argv.includes('--version') ||
      argv.includes('-V')
    ) {
      program.help();
      return;
    }

    if (unknownCommand) {
      if (globalOpts.json) {
        writeTo(JSON.stringify({
          error: `Unknown command: ${unknownCommand}. Run: loopscale --help`,
          exit_code: 1,
        }));
      } else {
        writeError(`Unknown command: ${unknownCommand}. Run: loopscale --help`);
      }
      process.exitCode = 1;
      return;
    }

    // No positional subcommand → delegate to `loopscale deploy` per Plan v1.1 D3.
    const deployCmd = program.commands.find((cmd) => cmd.name() === 'deploy');
    if (deployCmd === undefined) {
      // Defensive: deploy registration somehow missing. Fall back to help.
      program.help();
      return;
    }
    // Reconstruct argv with `deploy` injected as the subcommand so commander
    // re-parses with the right action wired.
    const newArgv = [process.argv[0], process.argv[1], 'deploy', ...argv];
    try {
      await program.parseAsync(newArgv);
    } catch {
      // parseAsync errors already surface via Commander's exitOverride hook.
    }
  });

  // F-03 (CHG-2026-04-29-DOGFOOD T1.2) — exitOverride para parse errors
  // (unknown option/command, missing required arg). Sem isso, Commander.js
  // imprime "error: unknown option" no stderr mas o processo termina com
  // exit 0, mascarando typos em scripts CI/CD com `set -e`. Rule 4 exige
  // exit 1 para usage errors. Para help/version (também throw via
  // exitOverride) precisamos exit 0 — não são erros, são modos legítimos.
  // Para ambos os caminhos: silenciar a re-throw (parseAsync resolve
  // limpo); para usage errors o exitCode=1 já foi setado via writeErr.
  program.exitOverride((err) => {
    // Help / version são exit 0 success cases. Não throw, deixa o caller
    // resolver sem ruído de "Error: (outputHelp)" no stderr.
    if (err.code === 'commander.helpDisplayed' || err.code === 'commander.version' || err.code === 'commander.help') {
      return;
    }
    // Parse errors: exitCode=1 já foi setado por writeErr; re-throw para
    // que parseAsync rejeite e o bin/loopscale .catch handle propagation.
    const usageCodes = new Set([
      'commander.unknownCommand',
      'commander.unknownOption',
      'commander.missingArgument',
      'commander.missingMandatoryOptionValue',
      'commander.optionMissingArgument',
      'commander.invalidOptionArgument',
      'commander.invalidArgument',
      'commander.excessArguments',
    ]);
    if (usageCodes.has(err.code)) {
      process.exitCode = 1;
    }
    throw err;
  });

  return program;
}

export const program = createProgram();

/**
 * Runs the CLI with tracing around it. Both entry points call this: bin/loopscale, which npm
 * installs as the `loopscale` command, and `node dist/index.js`. The bin used to call
 * program.parseAsync itself, so the installed command never traced (#69).
 *
 * The root span names the command and nothing else: the command line can hold credentials
 * (`login --token`), and it used to go out whole as `loopscale.cli.args` (#70).
 *
 * Resolves or rejects as program.parseAsync does, after the spans are flushed, so the caller
 * keeps its own error handling.
 */
export async function run(cli: Command, argv: string[]): Promise<void> {
  // A command that timed out before in this process does not silence or stop this one.
  outputClosed = false;
  beginCommandRequests();
  throwInsteadOfExiting(cli);
  initTracing();
  try {
    await getTracer().startActiveSpan('loopscale.cli.command', async (rootSpan) => {
      rootSpan.setAttribute('loopscale.cli.command_name', commandNameOf(cli, argv));
      try {
        await cli.parseAsync(argv);
      } catch (err: unknown) {
        // Help, version and usage errors: Commander has already written its output, and the
        // error carries the exit code it would have passed to process.exit.
        if (err instanceof CommanderError) {
          process.exitCode = err.exitCode;
          if (err.exitCode !== 0) rootSpan.setStatus({ code: SpanStatusCode.ERROR, message: err.code });
          return;
        }
        rootSpan.setStatus({ code: SpanStatusCode.ERROR, message: err instanceof Error ? err.name : 'Error' });
        throw err;
      } finally {
        rootSpan.end();
      }
    });
  } finally {
    await shutdownTracing();
  }
}

/**
 * Commander leaves through process.exit on help, version and usage errors, which skips the
 * flush in run(). Subcommands do not inherit createProgram's override, which is set after they
 * are registered. Here every command throws a CommanderError instead, and run() turns it back
 * into the same exit code.
 */
function throwInsteadOfExiting(cmd: Command): void {
  cmd.exitOverride();
  cmd.commands.forEach(throwInsteadOfExiting);
}

/** Commands that work without the API: they only touch local files. */
const LOCAL_COMMANDS = new Set(['init', 'validate', 'logout', 'doctor']);

/** Whether the command, or the group it belongs to, talks to the API. */
function needsApi(cmd: Command): boolean {
  for (let c: Command | null = cmd; c !== null && c.parent !== null; c = c.parent) {
    if (LOCAL_COMMANDS.has(c.name())) return false;
  }
  return true;
}

/** The first argument when it names a known command, else "unknown". Never a free value. */
function commandNameOf(cli: Command, argv: string[]): string {
  const first = argv.slice(2).find((a) => !a.startsWith('-'));
  const known = cli.commands.some((c) => c.name() === first || c.aliases().includes(first ?? ''));
  return first !== undefined && known ? first : 'unknown';
}

if (require.main === module) {
  run(program, process.argv).catch((err: unknown) => {
    process.stderr.write(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  });
}
