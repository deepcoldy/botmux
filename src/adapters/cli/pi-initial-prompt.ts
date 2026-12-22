import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  PI_INITIAL_PROMPT_COMMAND,
  PI_INITIAL_PROMPT_FILE_ENV,
} from './pi-initial-prompt-extension.js';
import { PI_INITIAL_PROMPT_EXTENSION_SOURCE } from './pi-initial-prompt-extension-data.js';

export const PI_INITIAL_PROMPT_ARG_BYTE_LIMIT = 4096;

/** Basename of the daemon-generated deferred first-prompt extension. Shared by
 *  the argv guard in pi.ts so the daemon-owned second `--extension` is recognized
 *  without duplicating the literal. */
export const PI_INITIAL_PROMPT_EXTENSION_BASENAME = 'pi-initial-prompt-extension.mjs';

const SAFE_SESSION_ID = /^[A-Za-z0-9._-]+$/;

function safeSessionFileStem(sessionId: string): string {
  if (SAFE_SESSION_ID.test(sessionId) && !/^\.+$/.test(sessionId)) return sessionId;
  return sessionId.replace(/[^A-Za-z0-9._-]/g, '_').replace(/^\.+$/, '_');
}

export function piInitialPromptNeedsFile(prompt: string | undefined): boolean {
  return !!prompt && (
    Buffer.byteLength(prompt, 'utf8') > PI_INITIAL_PROMPT_ARG_BYTE_LIMIT
    // Herdr 0.7.5 rejects control characters in managed-agent argv. Its macOS
    // integration can also bypass the PATH launcher, so even short routed
    // Botmux prompts must use Pi's safe @file positional form.
    || /[\x00-\x1f\x7f]/.test(prompt)
    // Pi parses `pi [options] [--] [@files...] [messages...]`. A positional
    // that starts with `@` is an at-file reference and one that starts with
    // `-` is parsed as an option, so either prefix exits in ~1s with no turn
    // ever running: `pi "@{Bot} do X"` -> `Error: File not found: …`,
    // `pi "- do X"` -> `Error: Unknown option: - do X`; the retry spawn then
    // dropped the prompt entirely. A `--` separator would only dodge option
    // parsing, it does not neutralize the at-file case, so both prefixes take
    // the real @file path. trimStart also covers leading whitespace, which was
    // the only manual workaround for the @ case.
    || prompt.trimStart().startsWith('@')
    || prompt.trimStart().startsWith('-')
  );
}

export function piInitialPromptRootDir(sessionDataDir: string): string {
  return join(sessionDataDir, 'pi-initial-prompts');
}

/**
 * The deferred Pi first-prompt channel is the bundled extension reading
 * BOTMUX_PI_INITIAL_PROMPT_FILE at runtime. A runtime plugin's allowlist may
 * withhold that host-path key from the final env; the extension then only logs
 * an error and sends zero user messages, silently losing the task. The worker
 * must refuse the launch in that case rather than emit a prompt that never
 * reaches Pi. Plain (non-plugin) launches always retain the host-composed key.
 */
export function deferredPiPromptChannelWithheld(input: {
  runtimePluginActive: boolean;
  hostEnvHasFile: boolean;
  finalEnvHasFile: boolean;
}): boolean {
  return input.runtimePluginActive && input.hostEnvHasFile && !input.finalEnvHasFile;
}

export function piInitialPromptDir(sessionDataDir: string, sessionId: string): string {
  return join(piInitialPromptRootDir(sessionDataDir), safeSessionFileStem(sessionId));
}

export function piInitialPromptFilePath(sessionDataDir: string, sessionId: string): string {
  return join(piInitialPromptDir(sessionDataDir, sessionId), 'initial.prompt.md');
}

export function preparePiInitialPromptArg(opts: {
  prompt: string;
  sessionId: string;
  sessionDataDir?: string;
}): {
  initialPromptArg: string;
  filePath?: string;
  extensionPath?: string;
  readonlyRoot?: string;
  cleanupDir?: string;
  deferredInput?: {
    content: string;
    additionalArgs: string[];
    env: Record<string, string>;
  };
} {
  if (!piInitialPromptNeedsFile(opts.prompt)) {
    return { initialPromptArg: opts.prompt };
  }

  const rawSessionDataDir = opts.sessionDataDir?.trim();
  if (!rawSessionDataDir) {
    throw new Error('Pi initial prompt @file delivery requires SESSION_DATA_DIR; refusing TUI paste fallback');
  }
  // Resolve to an ABSOLUTE path at the prepare entry. The resulting filePath /
  // extensionPath / readonlyRoot are handed to the Pi child as an argv @file and
  // `--extension` value (and the file path via env), while the child may run with
  // a different cwd (the session working dir or the macOS scratch clone). A
  // relative SESSION_DATA_DIR would be written relative to the worker cwd but
  // resolved by Pi relative to its own cwd, so the file/extension would not be
  // found and the daemon-owned guard would also reject the relative extension.
  const sessionDataDir = resolve(rawSessionDataDir);

  const dir = piInitialPromptDir(sessionDataDir, opts.sessionId);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const filePath = piInitialPromptFilePath(sessionDataDir, opts.sessionId);
  writeFileSync(filePath, opts.prompt, { encoding: 'utf8', mode: 0o600 });
  // Pi 是独立进程，必须使用真实磁盘文件，不能传 Bun 内部的 /$bunfs 路径。
  const extensionPath = join(dir, PI_INITIAL_PROMPT_EXTENSION_BASENAME);
  writeFileSync(extensionPath, PI_INITIAL_PROMPT_EXTENSION_SOURCE, {
    encoding: 'utf8', mode: 0o600,
  });
  return {
    initialPromptArg: `@${filePath}`,
    filePath,
    extensionPath,
    readonlyRoot: dir,
    cleanupDir: dir,
    deferredInput: {
      content: PI_INITIAL_PROMPT_COMMAND,
      additionalArgs: ['--extension', extensionPath],
      env: { [PI_INITIAL_PROMPT_FILE_ENV]: filePath },
    },
  };
}
