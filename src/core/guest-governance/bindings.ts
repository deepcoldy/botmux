import { createHash } from 'node:crypto';
import { mkdirSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { BotConfig } from '../../bot-registry.js';
import { rawCliExecutable } from '../../adapters/cli/registry.js';
import { botHomePath } from '../../adapters/cli/read-isolation.js';
import { envSandboxMode } from '../../adapters/cli/sandbox-mode.js';
import { locateExecutable } from '../../utils/executable.js';
import type { Sentinel, TaskOrigin, ToolHost } from './policy.js';
import { publishedWorkspace } from '../plugins/mcp/guest-workspace.js';
import { credentialProfile } from '../../services/guest-native/profile.js';
import { supportsGuestLaunch } from './capabilities.js';
import { guestPrivatePath } from './guest-privacy.js';

export interface GuestBindings {
  revision: string;
  tools?: (origin: Readonly<TaskOrigin>) => ToolHost;
  guard?: Sentinel;
  workspace?: ReturnType<typeof publishedWorkspace>;
}

// These are trusted host modules, selected at process start by the operator.
// Neither bot settings nor the model can supply a path, code, or an MCP URL.
export async function loadGuestBindings(env: NodeJS.ProcessEnv): Promise<GuestBindings> {
  const hash = createHash('sha256');
  async function load(path: string | undefined, name: string) {
    if (!path) return;
    const stat = lstatSync(path);
    if (!isAbsolute(path) || !stat.isFile() || stat.size > 2_000_000 || (stat.mode & 0o022)
        || (stat.uid !== process.getuid?.() && stat.uid !== 0)) throw new Error('guest_binding_denied');
    const real = realpathSync(path);
    hash.update(name).update(real).update(readFileSync(real));
    const fn = (await import(pathToFileURL(real).href))[name];
    if (typeof fn !== 'function') throw new Error('guest_binding_invalid');
    return fn;
  }
  const guard = await load(env.BOTMUX_GUEST_SENTINEL_MODULE, 'guard');
  const tools = await load(env.BOTMUX_GUEST_TOOLS_MODULE, 'createGuestTools');
  const workspace = env.BOTMUX_GUEST_PUBLIC_WORKSPACE ? publishedWorkspace(env.BOTMUX_GUEST_PUBLIC_WORKSPACE) : undefined;
  if (workspace) hash.update(workspace.revision);
  return { guard, tools, workspace, revision: hash.digest('hex') };
}

/** Keep a stable per-store, per-bot workspace outside the provider-wide
 * .botmux deny rule. Check each component before creating anything below it. */
function defaultWorkspace(dataDir: string, appId: string) {
  const userHome = process.env.HOME || homedir();
  if (!isAbsolute(userHome)) throw new Error('guest_workspace_unsupported');
  const home = realpathSync(userHome);
  const base = join(home, '.botmux-workspaces');
  const key = createHash('sha256').update(JSON.stringify([dataDir, appId])).digest('hex');
  const work = join(base, key);
  if (home === '/' || guestPrivatePath(work)) throw new Error('guest_workspace_unsupported');
  for (const path of [base, work]) {
    let st = lstatSync(path, { throwIfNoEntry: false });
    if (!st) {
      try { mkdirSync(path, { mode: 0o700 }); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }
      st = lstatSync(path);
    }
    if (!st.isDirectory() || st.uid !== process.getuid?.() || (st.mode & 0o077) || realpathSync(path) !== path) {
      throw new Error('guest_workspace_unsupported');
    }
  }
  return work;
}

export function guestRuntime(bot: BotConfig, dataDir: string) {
  if (!supportsGuestLaunch(bot) || envSandboxMode(process.env.BOTMUX_SANDBOX) !== 'off') throw new Error('guest_agent_unsupported');
  const cli = bot.cliId;
  const command = rawCliExecutable(cli === 'dsh-tui' ? 'dsh' : cli, bot.cliPathOverride);
  const executable = command && locateExecutable(command);
  if (!executable) throw new Error('guest_agent_unavailable');
  const codex = cli === 'codex-app' || cli === 'codex';
  const profile = credentialProfile(cli);
  const isolated = codex && bot.codexAuthSync === 'isolated';
  const authHome = isolated ? join(botHomePath(dirname(dataDir), bot.larkAppId), profile.dir.replace(/^\./, ''))
    : (codex ? process.env.CODEX_HOME : cli === 'claude-code' ? process.env.CLAUDE_CONFIG_DIR : undefined)
      || join(homedir(), profile.dir);
  if (!isAbsolute(authHome)) throw new Error('guest_profile_unsupported');
  const work = bot.workingDirs?.[0] || bot.workingDir || defaultWorkspace(dataDir, bot.larkAppId);
  // A configured login directory must never become the workspace itself,
  // where an otherwise safe relative operand would hide its private prefix.
  if (!isAbsolute(work) || guestPrivatePath(work)) throw new Error('guest_workspace_unsupported');
  const cwd = realpathSync(work);
  if (cwd === '/' || cwd === homedir() || cwd === realpathSync(homedir()) || guestPrivatePath(cwd)) {
    throw new Error('guest_workspace_unsupported');
  }
  const revision = [executable, cwd, ...profile.files.map(f => join(authHome, f))].map(path => {
    const st = lstatSync(path, { throwIfNoEntry: false });
    if (!st) return null;
    if (path !== cwd && path !== executable && (!st.isFile() || st.nlink !== 1)) throw new Error('guest_profile_unsupported');
    return [st.dev, st.ino, path === cwd ? 0 : st.ctimeMs];
  });
  return { executable, cwd, authHome, revision };
}
