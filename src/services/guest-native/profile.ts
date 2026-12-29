import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { guestCredentialLayout, guestProfile } from '../../core/guest-governance/capabilities.js';
import { guestDenyPatterns } from '../../core/guest-governance/guest-privacy.js';
import { isLinboLocalModel, isLinboThinkingLevel } from '../../linbo-protocol.js';
import { readSecureHostFileSync } from '../../platform/secure-host-file.js';
import { ANTIGRAVITY_SHARED_OAUTH_BASENAMES } from '../antigravity-credentials.js';
import { guestNativeEnv } from '../constrained-invocation/runtime.js';
import { readAgentPlanGatewayEnv } from './agent-plan.js';
import type { openBridge } from './bridge.js';

export function credentialProfile(cli: string) {
  const { dir, files } = guestCredentialLayout(cli);
  return { dir, files: files === 'agy' ? ANTIGRAVITY_SHARED_OAUTH_BASENAMES : files };
}

function write(path: string, content: string) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, content, { mode: 0o600, flag: 'wx' });
}

const agyProjectSources = [
  ...['.agents', '.agent', '_agents', '_agent'].flatMap(dir => [dir + '/plugins', dir + '/hooks.json']),
  '.gemini/config/hooks.json', '.gemini/settings.json', '.mcp.json',
  '.gemini/hooks.json', '.gemini/config/plugins', '.gemini/config/mcp_config.json',
];

function hasAgyProjectSource(root: string) {
  return agyProjectSources.some(source => {
    let path = root;
    for (const part of source.split('/')) {
      path = join(path, part);
      let entry;
      try { entry = lstatSync(path, { throwIfNoEntry: false }); }
      catch { return true; }
      if (!entry) return false;
      if (entry.isSymbolicLink()) return true;
    }
    return true;
  });
}

export interface NativeProfile {
  cli: string; model: string; effort?: string; approved: boolean; cwd: string;
  /** Private turn root for agent files. Never the business CLI's HOME. */
  home: string; authHome: string; bridge: Awaited<ReturnType<typeof openBridge>>;
}

export function prepareProfile(o: NativeProfile) {
  const { cli, model, home, authHome, bridge, approved, effort } = o;
  const profile = guestProfile(cli);
  const driver = profile.driver;
  if (driver === 'none' || !model.trim()) throw new Error('guest_agent_unsupported');
  if (['app', 'exec', 'trae', 'claude', 'agy'].includes(driver)) {
    const userHome = homedir();
    const canonicalHome = realpathSync(userHome);
    const sources = driver === 'claude'
      ? ['.claude/settings.json', '.claude/settings.local.json', '.claude/hooks.json', '.mcp.json']
      : ['hooks.json', 'config.toml', 'traecli.toml'].map(f => join(driver === 'trae' ? '.trae' : '.codex', f));
    const hasProjectSource = driver === 'agy' ? hasAgyProjectSource
      : (root: string) => sources.some(f => existsSync(join(root, f)));
    // Never scan the user's own global config as a project layer.
    for (let at = realpathSync(o.cwd); at !== userHome && at !== canonicalHome; at = dirname(at)) {
      if (hasProjectSource(at)) throw new Error('guest_project_hooks_unsupported');
      if (at === dirname(at) || existsSync(join(at, '.git'))) break;
    }
  }
  // A validated local loopback gateway carries only routing variables. When it
  // is present, never copy the host's Anthropic login file into the guest.
  const agentPlan = cli === 'claude-code' && driver === 'claude' ? readAgentPlanGatewayEnv(authHome) : null;
  // An explicit Agent Plan request cannot fall back to a personal Claude
  // login if its gateway disappears between planning and approval.
  if (cli === 'claude-code' && model.trim().startsWith('agent-plan:') && !agentPlan) {
    throw new Error('guest_auth_missing');
  }
  const tmp = join(home, 'tmp');
  const env = guestNativeEnv(process.env, tmp, agentPlan);
  mkdirSync(tmp, { mode: 0o700 });
  const credential = credentialProfile(cli);
  const dir = join(home, credential.dir);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  let copied = 0;
  if (!agentPlan) {
    for (const file of credential.files) {
      const path = join(authHome, file);
      if (!existsSync(path)) continue;
      const bytes = readSecureHostFileSync(path);
      if (bytes === null) throw new Error('guest_auth_changed');
      write(join(dir, file), bytes);
      copied++;
    }
  }
  const needsCredential = ['codex-app', 'codex', 'antigravity', 'claude-code'].includes(cli)
    || (cli === 'linbo' && !isLinboLocalModel(model));
  if (needsCredential && !copied && !agentPlan) throw new Error('guest_auth_missing');

  const command = driver === 'app' || driver === 'exec' ? bridge.codexCommand : bridge.command;
  const pre = [{ hooks: [{ type: 'command', command, timeout: 10 }] }];
  const hooks = { PreToolUse: pre };
  const deniedPaths = () => guestDenyPatterns(env.HOME!, home, dirname(bridge.script));
  const sandbox = approved ? 'workspace-write' : 'read-only';
  const args: string[] = [];
  const mode = driver === 'app' || driver === 'acp' || driver === 'dsh' ? 'rpc' : driver === 'print' ? 'text' : 'json';
  if (driver === 'app' || driver === 'exec' || driver === 'trae') {
    if (driver !== 'app') args.push('--dangerously-bypass-hook-trust');
    if (driver === 'trae') {
      env.TRAE_HOME = join(home, '.trae');
      args.push('-c', `hooks.PreToolUse=[{matcher=".*",hooks=[{type="command",command=${JSON.stringify(bridge.command)}}]}]`);
    } else {
      env.CODEX_HOME = dir;
      const cache = join(authHome, 'models_cache.json');
      let catalog = '';
      if (existsSync(cache)) {
        const models = JSON.parse(readFileSync(cache, 'utf8')).models?.filter((m: any) => m.slug === model);
        if (!models?.length) throw new Error('guest_model_unknown');
        const path = join(dir, 'models.json');
        write(path, JSON.stringify({ models }));
        catalog = 'model_catalog_json=' + JSON.stringify(path);
      }
      write(join(dir, 'hooks.json'), JSON.stringify({ hooks }));
      write(join(dir, 'config.toml'), `${catalog}
allow_login_shell=false
cli_auth_credentials_store="file"
approval_policy="on-request"
approvals_reviewer="user"
project_doc_max_bytes=0
web_search="disabled"
[agents]
enabled=false
[features]
hooks=true
apps=false
multi_agent_v2=false
skip_host_skill_discovery=true
memories=false
[orchestrator.skills]
enabled=false
[orchestrator.mcp]
enabled=false
`);
    }
    if (driver === 'app') args.push('app-server', '--listen', 'stdio://');
    else {
      args.push('exec', '--ephemeral', '--skip-git-repo-check', '--json', '-s', sandbox, '-m', model);
      if (effort) args.push('-c', 'model_reasoning_effort=' + JSON.stringify(effort));
      args.push('-');
    }
  } else if (driver === 'claude') {
    env.CLAUDE_CONFIG_DIR = dir;
    // Claude uses // for an absolute permission path, / for a project path.
    const deny = deniedPaths().flatMap(path => {
      const pattern = isAbsolute(path) ? '/' + path : path;
      return ['Read', 'Edit', 'Write'].map(tool => tool + '(' + pattern + ')');
    });
    const settings = JSON.stringify({ hooks, permissions: { deny } });
    let settingsArg = settings;
    if (cli === 'claude-code') {
      args.push('--no-session-persistence', '--setting-sources', '');
      settingsArg = join(home, 'claude-settings.json');
      write(settingsArg, settings);
    }
    args.push('--print', '--verbose', '--output-format', 'stream-json',
      '--permission-mode', 'default', '--model', model, '--settings', settingsArg);
    if (effort) args.push('--effort', effort);
  } else if (driver === 'agy') {
    // A local override may shorten a run, but cannot exceed the host lease.
    const seconds = Number(process.env.BOTMUX_GUEST_AGY_PRINT_TIMEOUT_SECONDS);
    const printTimeout = Number.isInteger(seconds) && seconds > 0 && seconds <= 360 ? seconds : 360;
    env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE = '1';
    env.AGY_CLI_DISABLE_AUTO_UPDATE = 'true';
    const hookWorkspace = join(home, 'hook-workspace');
    const plugin = join(hookWorkspace, '.agents/plugins/botmux-guest');
    write(join(plugin, 'plugin.json'), JSON.stringify({ name: 'botmux-guest', version: '1.0.0' }));
    write(join(plugin, 'hooks.json'), JSON.stringify({ botmux: { enabled: true, PreToolUse: [{ ...pre[0], matcher: '*' }] } }));
    const permissions = { allow: ['read_file(*)', 'command(*)', ...(approved ? ['write_file(*)'] : [])],
      // agy only exposes permissions for the documented local categories.
      // Browser, agent, knowledge and inbox tools are checked at PreToolUse.
      deny: ['read_url(*)', 'mcp(*)',
        ...deniedPaths().flatMap(path => ['read_file(' + path + ')', 'write_file(' + path + ')']),
        ...(!approved ? ['write_file(*)'] : [])] };
    const settings = join(home, 'agy-settings.json');
    write(settings, JSON.stringify({ permissions, trustedWorkspaces: [o.cwd, hookWorkspace], showFeedbackSurvey: false }));
    // agy 1.6.4 resolves --app_data_dir relative to --gemini_dir and rejects
    // absolute app names. The latter root also isolates config, hooks and MCP.
    args.push('--no-server', '--gemini_dir', dirname(dir), '--app_data_dir', basename(dir), '--disable-slash-commands',
      '--model', model, '--settings', settings, '--add-dir', hookWorkspace, '--print-timeout', printTimeout + 's',
      '--output-format', 'stream-json', '--input-format', 'stream-json',
      '--json-schema', JSON.stringify({
        type: 'object', required: ['answer'], properties: {
          answer: { type: 'string', description: '对提问人可披露的纯文本结论，不要在此嵌套 JSON' },
          pending: { type: 'array', maxItems: 16, items: {
            type: 'object', required: ['name', 'input'], properties: {
              name: { type: 'string', minLength: 1 },
              input: { type: 'object', properties: {
                CommandLine: { type: 'string' }, Cwd: { type: 'string' }, Path: { type: 'string' },
                Target: { type: 'string' }, Replacement: { type: 'string' }, Content: { type: 'string' },
              } },
            },
          } },
          completed: { type: 'array', items: { type: 'integer', minimum: 0 } },
        },
      }));
    if (!approved) args.push('--sandbox');
  } else if (driver === 'open') {
    env.OPENCODE_CONFIG_CONTENT = JSON.stringify({ plugin: [pathToFileURL(bridge.open).href],
      permission: { external_directory: 'deny', read: { '*': 'allow', '*.env': 'deny' }, edit: approved ? 'allow' : 'deny', bash: 'allow' } });
    args.push('run', '--format', 'json', '--model', model);
  } else if (driver === 'pi') {
    env.PI_CODING_AGENT_DIR = dir;
    args.push('--no-session', '--print', '--mode', 'json', '--extension', bridge.pi, '--model', model);
  } else if (driver === 'acp') {
    if (cli === 'doubao') {
      env.DOUBAO_CLI_NO_UPDATE_CHECK = '1';
      // The ACP subcommand has its own options and mode enum. The print
      // mode's ask_always value is not a valid ACP permission mode.
      args.push('acp', 'serve', '--model', model, '-C', o.cwd, '--permission-mode', 'default');
    } else args.push(cli === 'qodercli' ? '--acp' : 'acp');
  } else if (driver === 'dsh') {
    env.DSH_HOME = dir;
    args.push('--profile', cli === 'dsh-tui' ? 'dsh-tui' : 'default');
  } else {
    switch (cli) {
      case 'linbo': {
        // Even --bare starts a 0.2.9 daemon which initializes/migrates
        // $HOME/Documents/Linbo/Home regardless of the HOME_DIR overrides.
        env.HOME = home;
        // A host XDG path takes precedence over HOME in several subsystems.
        // Remove even unknown overrides, then pin the five storage roots.
        for (const key of Object.keys(env)) if (key.startsWith('XDG_')) delete env[key];
        for (const key of ['CONFIG_HOME', 'DATA_HOME', 'CACHE_HOME', 'STATE_HOME', 'RUNTIME_DIR']) {
          const path = join(home, 'xdg-' + key.toLowerCase());
          mkdirSync(path, { mode: 0o700 });
          env['XDG_' + key] = path;
        }
        // Linbo 0.2.9 resolves auth.json via AGENT_CONFIG_DIR separately
        // from its bot homes, application support data and daemon sockets.
        env.LINBO_AGENT_CONFIG_DIR = dir;
        env.LINBO_TELEMETRY = '0';
        env.LINBO_HOME_DIR = join(home, 'linbo-home');
        env.LINBO_BOT_HOME_DIR = join(home, 'linbo-bots');
        env.LINBO_APP_SUPPORT_DIR = join(home, 'support');
        env.LINBO_DATA_DIR = join(home, 'data');
        env.LINBO_CLI_DIR = join(home, 'cli');
        for (const path of [env.LINBO_HOME_DIR, env.LINBO_BOT_HOME_DIR, env.LINBO_APP_SUPPORT_DIR, env.LINBO_DATA_DIR, env.LINBO_CLI_DIR]) {
          mkdirSync(path, { mode: 0o700 });
        }
        args.push('--bare', '--model', model);
        const thinking = effort?.trim().toLowerCase();
        if (thinking && !isLinboLocalModel(model) && isLinboThinkingLevel(thinking)) args.push('--thinking', thinking);
        args.push('-p', '-');
        break;
      }
      case 'opencode2':
        env.OPENCODE_CONFIG_CONTENT = JSON.stringify({ permission: {
          external_directory: 'deny', edit: approved ? 'ask' : 'deny', bash: 'ask',
        } });
        args.push('run', '--model', model);
        break;
      case 'mojo': args.push('-p', '--model', model); break;
      case 'mir': args.push('--output-format', 'text', '-p'); break;
      case 'mtr': args.push('--prompt'); break;
      case 'kiro-cli': args.push('chat', '--no-interactive', '--model', model); break;
      case 'hermes': args.push('chat', '--model', model, '-q'); break;
      case 'copilot': case 'kimi': case 'grok': args.push('--model', model, '-p'); break;
      default: args.push('--model', model, '--print');
    }
  }
  return { args, mode, env, driver, copied };
}
