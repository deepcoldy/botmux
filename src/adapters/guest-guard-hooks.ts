import { mkdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { GUEST_GUARD_HOOK_TIMEOUT_SECONDS } from '../services/guest-guard-command.js';
import { grokHome } from '../services/grok-paths.js';
import { atomicWriteFileSync } from '../utils/atomic-write.js';
import { withFileLockSync } from '../utils/file-lock.js';
import { ANTIGRAVITY_HOOK_INSTALL } from './hook-installer.js';
import { guestGuardHookCommand } from './hook-command.js';

const HOOK_NAME = 'botmux-guest-guard';

/** Each of these, when on, starts the CLI without its hooks or plugins. A
 * guarded session keeps them off no matter where the owner turned them on. */
export const GUEST_GUARD_SWITCHES_OFF: Readonly<Record<string, string>> = {
  CLAUDE_CODE_SIMPLE: '0',
  CLAUDE_CODE_SAFE_MODE: '0',
  OPENCODE_PURE: '0',
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function readOptional(path: string): string | undefined {
  try { return readFileSync(path, 'utf8'); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

function writeWhenDifferent(path: string, render: (current: string | undefined) => string): void {
  mkdirSync(dirname(path), { recursive: true });
  withFileLockSync(path, () => {
    const current = readOptional(path);
    const next = render(current);
    if (next !== current) atomicWriteFileSync(path, next);
  });
}

/** Throwing is how an OpenCode plugin refuses a call. */
export const OPENCODE_GUEST_GUARD_PLUGIN = `// Botmux guest guard: asks Botmux before each tool call of a guarded session.
import { spawn } from "node:child_process";
const check = (payload) => new Promise((resolve, reject) => {
  const refuse = (reason) => reject(new Error(reason || "Botmux guest guard could not check this call, so it was not run."));
  try {
    const { hook } = JSON.parse(process.env.BOTMUX_GUEST_GUARD);
    const child = spawn(hook.cmd, hook.args, { stdio: ["pipe", "pipe", "ignore"] });
    let output = "";
    child.stdout.on("data", (chunk) => { output += chunk; });
    child.on("error", () => refuse());
    child.on("close", (code) => {
      if (code !== 0) return refuse();
      if (!output.trim()) return resolve();
      try { refuse(JSON.parse(output).reason); } catch { refuse(); }
    });
    child.stdin.on("error", () => {});
    child.stdin.end(JSON.stringify(payload));
  } catch { refuse(); }
});
export const BotmuxGuestGuard = async ({ directory }) => process.env.BOTMUX_GUEST_GUARD === undefined ? {} : {
  "tool.execute.before": async (input, output) => check({ tool_name: input.tool, tool_input: output.args, cwd: directory, session_id: input.sessionID }),
};
`;

/**
 * Puts the guard where the CLI looks for hooks when no launch argument can carry
 * it, and returns the variables its process must start with. `env` is what that
 * process would otherwise get: a Bot may give it a home of its own. Throws when
 * the guard cannot be put in place: the CLI must not start then.
 *
 * Grok and Antigravity read hooks only from a file shared by all sessions of the
 * user, so there the guard stays idle outside guarded sessions.
 */
export function prepareGuestGuardHooks(cliId: string, env: NodeJS.ProcessEnv): Record<string, string> {
  const home = env.HOME || homedir();
  if (cliId === 'grok') {
    if (readOptional(join(grokHome(env), 'disabled-hooks'))?.includes(HOOK_NAME)) {
      throw new Error(`the ${HOOK_NAME} hook is turned off in Grok's /hooks menu`);
    }
    const hooks = [{ type: 'command', command: guestGuardHookCommand('pre-tool-use', 'user-file'), timeout: GUEST_GUARD_HOOK_TIMEOUT_SECONDS, failClosed: true }];
    writeWhenDifferent(join(grokHome(env), 'hooks', `${HOOK_NAME}.json`), () => `${JSON.stringify({ hooks: { PreToolUse: [{ hooks }] } }, null, 2)}\n`);
  } else if (cliId === 'antigravity') {
    const hooks = [{ type: 'command', command: guestGuardHookCommand('antigravity', 'user-file'), timeout: GUEST_GUARD_HOOK_TIMEOUT_SECONDS }];
    const path = ANTIGRAVITY_HOOK_INSTALL.configPath.replace(/^~/, () => home);
    writeWhenDifferent(path, current => {
      const existing: unknown = current === undefined ? {} : JSON.parse(current.replace(/^\uFEFF/, ''));
      if (!isPlainObject(existing)) throw new Error(`${path} is not a JSON object`);
      return `${JSON.stringify({ ...existing, [HOOK_NAME]: { PreToolUse: [{ matcher: '*', hooks }] } }, null, 2)}\n`;
    });
  } else if (cliId === 'opencode') {
    // Beside the user's own config, which a sandboxed OpenCode can read too, but
    // not in its plugin directory: only this process is told to load it.
    const plugin = join(homedir(), '.config', 'opencode', `${HOOK_NAME}.js`);
    writeWhenDifferent(plugin, () => OPENCODE_GUEST_GUARD_PLUGIN);
    const config: unknown = JSON.parse(env.OPENCODE_CONFIG_CONTENT || '{}');
    if (!isPlainObject(config)) throw new Error('OPENCODE_CONFIG_CONTENT is not a JSON object');
    const plugins = Array.isArray(config.plugin) ? config.plugin : [];
    return { ...GUEST_GUARD_SWITCHES_OFF, OPENCODE_CONFIG_CONTENT: JSON.stringify({ ...config, plugin: [...plugins, plugin] }) };
  }
  return { ...GUEST_GUARD_SWITCHES_OFF };
}
