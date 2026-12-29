import type { BotConfig } from '../../bot-registry.js';
import type { CliId } from '../../adapters/cli/types.js';

type Tier = 'native_hook_enforced' | 'native_approval_enforced' | 'native_hook_partial' | 'prompt_and_core_only' | 'unsupported';
type Driver = 'app' | 'exec' | 'claude' | 'agy' | 'trae' | 'pi' | 'open' | 'acp' | 'dsh' | 'print' | 'none';
function profile(label: string, strategy: Tier, driver: Driver, reason: string) {
  return { label, strategy, driver, reason };
}
const prompt = (label: string, reason = 'prompt') => profile(label, 'prompt_and_core_only', 'print', reason);
const partial = (label: string, driver: Driver, reason: string = driver) => profile(label, 'native_hook_partial', driver, reason);
const external = (label: string) => profile(label, 'unsupported', 'none', 'unsupported');

// Browser-safe, exhaustive. Tier describes the interception point, never an
// assertion that a provider's remote tools or user hooks are a security boundary.
export const guestProfiles = {
  'codex-app': profile('Codex App', 'native_approval_enforced', 'app', 'app'),
  codex: profile('Codex CLI', 'native_hook_enforced', 'exec', 'codex'),
  'claude-code': profile('Claude Code', 'native_hook_enforced', 'claude', 'claude'),
  antigravity: partial('Antigravity (agy)', 'agy'),
  traex: partial('TRAE CLI', 'trae'), coco: partial('Coco', 'trae'),
  opencode: partial('OpenCode', 'open'), opencode2: prompt('OpenCode 2', 'open2'),
  pi: partial('Pi', 'pi'), 'oh-my-pi': partial('Oh My Pi', 'pi'),
  dsh: profile('DeepSeek Harness', 'prompt_and_core_only', 'dsh', 'prompt'),
  'dsh-tui': profile('DSH TUI', 'prompt_and_core_only', 'dsh', 'prompt'),
  linbo: prompt('Linbo', 'linbo'), doubao: partial('Doubao', 'acp', 'doubao'),
  atomcode: partial('AtomCode', 'acp'), qodercli: partial('Qoder CLI', 'acp'),
  onlyloops: partial('OnlyLoops', 'acp'), minimax: partial('MiniMax Code', 'acp'),
  'kiro-cli': prompt('Kiro CLI'), kimi: prompt('Kimi'), copilot: prompt('Copilot'),
  cursor: prompt('Cursor'), seed: partial('Seed', 'claude', 'family'), relay: partial('Relay', 'claude', 'family'), aiden: prompt('Aiden'),
  genius: partial('Genius', 'claude', 'family'), mimocode: partial('MiMo Code', 'open'), mtr: prompt('MTR Agent'),
  hermes: prompt('Hermes'), mir: prompt('Mir'), ebsd: prompt('EBSD'), grok: prompt('Grok'),
  reasonix: prompt('Reasonix'), mojo: prompt('Mojo'), codem: prompt('Codem'),
  zcode: prompt('ZCode'), nca: prompt('NCA'), codebuddy: partial('CodeBuddy', 'claude', 'family'),
  'dsh-web': external('DSH Web'), riff: external('Riff'), mira: external('Mira'),
  'remote-runner': external('Remote Runner'), gemini: profile('Gemini CLI', 'unsupported', 'none', 'retired'),
} satisfies Record<CliId | 'gemini', ReturnType<typeof profile>>;

export function guestProfile(cliId: string) {
  return Object.hasOwn(guestProfiles, cliId) ? guestProfiles[cliId as keyof typeof guestProfiles] : external(cliId);
}

// Shared by profile preparation and the dashboard. A file layout is
// only a mapping, never proof that a login exists or can be isolated.
export function guestCredentialLayout(cli: string): { dir: string; files: readonly string[] | 'agy' } {
  switch (cli) {
    case 'codex': case 'codex-app': return { dir: '.codex', files: ['auth.json'] };
    case 'genius': return { dir: '.genius', files: ['.credentials.json', 'auth.json'] };
    case 'relay': case 'seed': return { dir: '.' + cli, files: ['byted-cloud-auth.json'] };
    case 'claude-code': return { dir: '.claude', files: ['.credentials.json'] };
    case 'antigravity': return { dir: '.gemini/antigravity-cli', files: 'agy' };
    case 'traex': case 'coco': return { dir: '.trae/cli', files: ['auth.json'] };
    case 'opencode': case 'opencode2': return { dir: '.local/share/opencode', files: ['auth.json'] };
    case 'pi': return { dir: '.pi/agent', files: ['auth.json'] };
    case 'oh-my-pi': return { dir: '.omp/agent', files: ['auth.json'] };
    case 'dsh': case 'dsh-tui': return { dir: '.dsh', files: ['.credentials.yaml'] };
    case 'linbo': return { dir: '.linbo', files: ['auth.json'] };
    default: return { dir: '.' + cli, files: [] };
  }
}

export function guestCredentialNotice(cli: string) {
  if (guestProfile(cli).driver === 'none' || cli === 'codex' || cli === 'codex-app') return;
  return guestCredentialLayout(cli).files.length ? 'loginCheck' : 'loginMissing';
}

type Switches = {
  enabled?: boolean;
  tieredAccessEnabled?: boolean;
  readOnlyTools?: boolean;
  effectiveGuestToolPolicy?: 'off' | 'readonly' | 'tiered';
  targetBotAppId?: string | null;
  dmScope?: 'inherit' | 'owner_self_only' | 'allowlist' | 'all_internal_human';
  enableDm?: boolean;
};

/** Audience expansion is independent of the selected tool mode. Opening every
 * internal human DM needs consent even when those guests remain read-only. */
export function widensPersonalSubstituteAudience(before: Switches, after: Switches): boolean {
  if (after.enabled !== true || after.enableDm === false || after.dmScope !== 'all_internal_human') return false;
  return before.enabled !== true || before.enableDm === false
    || before.dmScope !== 'all_internal_human' || before.targetBotAppId !== after.targetBotAppId;
}

export function loosensGuestAccess(before: Switches, after: Switches): boolean {
  if (after.enabled !== true) return false;
  const beforeTiered = before.effectiveGuestToolPolicy !== undefined
    ? before.effectiveGuestToolPolicy === 'tiered'
    : before.tieredAccessEnabled || (before.enableDm !== false && before.dmScope === 'all_internal_human');
  const beforeGroupTiered = before.effectiveGuestToolPolicy !== undefined
    ? before.effectiveGuestToolPolicy === 'tiered'
    : before.tieredAccessEnabled === true;
  const afterTiered = after.effectiveGuestToolPolicy !== undefined
    ? after.effectiveGuestToolPolicy === 'tiered'
    : after.tieredAccessEnabled || (after.enableDm !== false && after.dmScope === 'all_internal_human');
  const afterGroupTiered = after.effectiveGuestToolPolicy !== undefined
    ? after.effectiveGuestToolPolicy === 'tiered'
    : after.tieredAccessEnabled === true;
  // Changing the Bot that runs an enabled approval/unrestricted policy grants a
  // fresh audience access to that Bot's tools. Read-only target moves stay gated
  // by their existing audience checks instead.
  if (before.targetBotAppId !== after.targetBotAppId
      && (afterTiered || after.readOnlyTools === false)) return true;
  if (afterTiered) {
    if (afterGroupTiered && !beforeGroupTiered) return true;
    return !before.enabled || !beforeTiered;
  }
  return after.readOnlyTools === false && (!before.enabled || beforeTiered || before.readOnlyTools !== false);
}

export function supportsGuestLaunch(bot: BotConfig) {
  return !(guestProfile(bot.cliId).strategy === 'unsupported' || !bot.model?.trim() || bot.apiOnly || bot.codexInstancePool || bot.existingAppServer
      || bot.remoteRunner || bot.wrapperCli || bot.cliLaunchMode || bot.credentialsSourceDir
      || bot.codexProfile || bot.triggerUserAuth?.enabled || bot.sandboxNetwork === false || bot.sandboxNetworkPolicy
      || bot.sandbox === 'scratch' || bot.sandbox === 'oncall' || bot.sandbox === true || bot.readIsolation || bot.startupCommands?.length || Object.keys(bot.env ?? {}).length
      || (bot.backendType && !['hc', 'tmux', 'herdr', 'zellij', 'zmx'].includes(bot.backendType))
      || !['linux', 'darwin'].includes(process.platform));
}
