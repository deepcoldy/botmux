/**
 * Dependency bootstrap. Called from `botmux start` and `botmux restart` so
 * a fresh machine that just `npm i -g botmux`'d gets tmux + screenshot fonts
 * provisioned without manual setup.
 *
 * - tmux is preferred. When tmux is missing or its functional probe fails,
 *   ensureHc() prepares the integrated herdr-core backend automatically;
 *   startup aborts only when tmux and hc are both unavailable. A present-but-
 *   broken tmux may still hold live sessions, so reattach wins before fallback.
 * - fonts are nice-to-have: failures only print a warning.
 * - herdr is on-demand: only runs when at least one bot in bots.json has
 *   `backendType: 'herdr'`. Avoids dragging an extra binary onto every host.
 * - hc (herdr-core) is also prepared on demand for explicit hc bots and legacy
 *   pty rows; BOTMUX_HC_BIN remains an exclusive override and never downloads.
 */
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { detectPlatform } from './detect-platform.js';
import { ensureTmux, type TmuxResult } from './ensure-tmux.js';
import { tmuxRecommendationWarning } from './tmux-recommended.js';
import { getDefaultLocale } from '../i18n/index.js';
import { ensureFonts, type FontResult } from './ensure-fonts.js';
import { ensureHerdr, type HerdrResult } from './ensure-herdr.js';
import { ensureHerdrIntegrations, type HerdrIntegrationResult } from './ensure-herdr-integrations.js';
import { HC_MIN_VERSION, ensureHc, hcBinaryCandidates, hcBotmuxRoot, probeHcAvailability, type HcAvailability } from './ensure-hc.js';
import { isBotEntryDisabled } from '../core/bot-entry-disabled.js';
import { normalizeBackendType } from '../core/backend-type.js';
import type { CliId } from '../adapters/cli/types.js';

export interface HcDependencyResult {
  availability: HcAvailability;
  /** Some discovery candidate exists on disk, even if its probe rejected it. */
  binaryPresent: boolean;
}

export interface DependenciesReport {
  tmux: TmuxResult;
  fonts: FontResult;
  herdr?: HerdrResult;
  herdrIntegrations?: HerdrIntegrationResult;
  hc?: HcDependencyResult;
}

export { botmuxFontDir } from './ensure-fonts.js';

/**
 * Decide whether `botmux start`/`restart` should HARD-FAIL (refuse to spawn the
 * daemon) because tmux is missing. PR#289 Option A.
 *
 * Hard-fail ONLY when ALL of:
 *   - the tmux binary is GENUINELY ABSENT (`tmuxBinaryPresent === false`). This
 *     is deterministic and implies there is no tmux server — hence no surviving
 *     session to protect — so refusing to start loses nothing.
 *   - at least one bot actually wants the tmux backend (`anyBotWantsTmux`). A
 *     box whose bots all run pty/herdr/zellij/zmx doesn't need tmux at all.
 *   - integrated hc can be prepared (`hcAvailable`).
 *
 * Crucially we do NOT hard-fail when the binary IS present but its functional
 * probe failed: that probe is the same disposable `tmux new-session` check the
 * per-session gate retries, and a transient flake there must not block the
 * daemon from coming up and reattaching live sessions — that would re-introduce
 * the PR#249 false-negative at startup granularity. Present-but-broken tmux
 * degrades gracefully via the per-session worker gate (an actionable card).
 */
export function shouldHardFailStartupForMissingTmux(opts: {
  tmuxInstalled: boolean;
  tmuxBinaryPresent: boolean;
  anyBotWantsTmux: boolean;
  hcAvailable: boolean;
}): boolean {
  if (opts.hcAvailable) return false;
  if (opts.tmuxInstalled) return false;
  // A present-but-broken tmux may still hold live sessions. Let the daemon
  // reattach them; the worker applies the joint tmux/hc gate per launch.
  if (opts.tmuxBinaryPresent) return false;
  return opts.anyBotWantsTmux;
}

/**
 * Whether the startup dependency bootstrap must probe (and possibly install)
 * tmux. Demand comes from two independent sources:
 *  1. the current bots.json resolution (`botBackends`, same mapping the hard-fail
 *     gate uses);
 *  2. active persisted sessions stamped `backendType: 'tmux'`. Restart recovery
 *     honors the stamp written at spawn (`getSessionPersistentBackendType`
 *     precedence: `session.backendType` survives restart even when the bot's
 *     current config moved to pty/hc), so a fleet with no tmux-configured bot
 *     can still have tmux sessions that cold-resume on the next message.
 * `activeSessionBackends === null` means the session store could not be read;
 * keep the historical always-probe posture in that case (the probe itself is
 * non-fatal when tmux is present and the hard-fail gate still decides).
 */
export function resolveTmuxRequired(
  botBackends: readonly (string | undefined)[],
  activeSessionBackends: readonly (string | undefined)[] | null,
): boolean {
  if (botBackends.some(backend => backend === 'tmux')) return true;
  if (activeSessionBackends === null) return true;
  return activeSessionBackends.some(backend => backend === 'tmux');
}

/**
 * Resolve the backend demanded by ENABLED bot rows for startup dependency
 * probes. Disabled slots keep their array position but own no daemon, so a
 * stale `backendType: 'tmux'/'hc'` on one must not force installation or
 * hard-fail a host that lacks the binary while every real bot uses another
 * backend. Active-session recovery demand is computed separately.
 */
export function selectStartupBotBackends(
  entries: readonly unknown[] | null | undefined,
  defaultBackend: string | undefined,
): Array<string | undefined> {
  return selectEnabledBotEntries(entries)
    .map(bot => normalizeBackendType(bot.backendType ?? defaultBackend));
}

/**
 * Active-session backend demand for startup recovery. Sessions owned by a
 * disabled-only App are excluded: that Bot has no daemon to restore them and
 * its stale tmux/hc stamp must not block healthy bots. If the same App ID also
 * has an enabled duplicate row, retain its sessions because the App remains
 * configured and startable.
 */
export function selectActiveSessionBackendsForEnabledBots(
  sessions: readonly unknown[],
  entries: readonly unknown[],
): Array<string | undefined> {
  const appIdOf = (value: unknown): string => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return '';
    const appId = (value as { larkAppId?: unknown }).larkAppId;
    return typeof appId === 'string' ? appId : '';
  };
  const enabledAppIds = new Set(
    entries.filter(entry => !isBotEntryDisabled(entry)).map(appIdOf).filter(Boolean),
  );
  const disabledOnlyAppIds = new Set(
    entries.filter(isBotEntryDisabled).map(appIdOf).filter(appId => appId && !enabledAppIds.has(appId)),
  );
  const backends: Array<string | undefined> = [];
  for (const session of sessions) {
    if (!session || typeof session !== 'object' || Array.isArray(session)) continue;
    const row = session as { status?: unknown; backendType?: unknown };
    if (row.status !== 'active') continue;
    const appId = appIdOf(session);
    if (appId && disabledOnlyAppIds.has(appId)) continue;
    backends.push(normalizeBackendType(row.backendType));
  }
  return backends;
}

/**
 * Decide whether `botmux start`/`restart` must refuse to spawn the daemon
 * because hc is missing. Same rule as tmux: only a binary that is GENUINELY
 * ABSENT (no discovery candidate on disk) can be fatal; a present binary that
 * failed its probe (timeout, too old, unsupported platform) degrades per session, where
 * the selector refuses hc with the reason.
 *
 * It is fatal only when hc is the sole backend wanted: every bot resolves to
 * hc AND every active session row is stamped hc. A daemon still serving tmux
 * (or other) sessions must come up even when hc is gone, so the session read
 * runs last and an unreadable store counts as "other backends may be live".
 */
export function shouldHardFailStartupForMissingHc(opts: {
  hcAvailable: boolean;
  hcBinaryPresent: boolean;
  /** Each bot's resolved backend (`backendType ?? daemon default`). */
  botBackends: readonly (string | undefined)[];
  /** Backends stamped on active session rows (undefined = unstamped); null when unreadable. */
  activeSessionBackends: () => Iterable<string | undefined> | null;
}): boolean {
  if (opts.hcAvailable || opts.hcBinaryPresent) return false;
  if (opts.botBackends.length === 0 || !opts.botBackends.every(backend => backend === 'hc')) return false;
  const sessions = opts.activeSessionBackends();
  if (sessions === null) return false;
  for (const backend of sessions) {
    if (backend !== 'hc') return false;
  }
  return true;
}

/** Probe the hc binary botmux would drive. Synchronous and cached by ensure-hc. */
export function checkHcDependency(env: NodeJS.ProcessEnv = process.env): HcDependencyResult {
  return {
    availability: probeHcAvailability({ env }),
    binaryPresent: hcBinaryCandidates(env).some(candidate => existsSync(candidate)),
  };
}

/** Prepare the integrated fallback, then return the same dependency snapshot. */
export async function prepareHcDependency(env: NodeJS.ProcessEnv = process.env): Promise<HcDependencyResult> {
  const availability = await ensureHc({ env, onLine: line => console.log(`[hc] ${line}`) });
  return {
    availability,
    binaryPresent: hcBinaryCandidates(env).some(candidate => existsSync(candidate)),
  };
}

const BOTS_JSON_FILE = join(homedir(), '.botmux', 'bots.json');

/**
 * Read bots.json directly (no parser, no validation). We deliberately bypass
 * parseBotConfigsJson to avoid pulling the full bot-config-editor module (and
 * its CLI deps) into the bootstrap path. Best-effort: any read/parse failure
 * → empty list, and the on-demand installs/probes simply skip.
 */
function readBotsJsonRaw(): any[] {
  if (!existsSync(BOTS_JSON_FILE)) return [];
  let parsed: any;
  try {
    parsed = JSON.parse(readFileSync(BOTS_JSON_FILE, 'utf-8'));
  } catch {
    return [];
  }
  return Array.isArray(parsed) ? parsed : [];
}

/** Enabled object rows shared by startup backend/dependency scans. */
export function selectEnabledBotEntries(
  entries: readonly unknown[] | null | undefined,
): Array<Record<string, any>> {
  return (entries ?? []).filter((bot): bot is Record<string, any> =>
    !!bot && typeof bot === 'object' && !Array.isArray(bot) && !isBotEntryDisabled(bot));
}

/** Which CLIs have the herdr backend selected. */
function herdrCliIds(): CliId[] {
  const out = new Set<CliId>();
  for (const bot of selectEnabledBotEntries(readBotsJsonRaw())) {
    if (bot.backendType !== 'herdr') continue;
    const cli = (bot.cliId ?? 'claude-code') as CliId;
    out.add(cli);
  }
  return [...out];
}

/** A bot resolves to hc by its own `backendType`, else BACKEND_TYPE (the built-in default is never hc). */
function anyBotWantsHc(defaultBackend: string | undefined = process.env.BACKEND_TYPE): boolean {
  return selectEnabledBotEntries(readBotsJsonRaw())
    .some(bot => normalizeBackendType(bot.backendType ?? defaultBackend) === 'hc');
}

export async function ensureDependencies(options: { tmuxRequired?: boolean } = {}): Promise<DependenciesReport> {
  const platform = detectPlatform();

  // tmux remains the default. Any tmux requirement that cannot be satisfied,
  // and every explicit hc selection, prepares the integrated hc fallback.
  const tmuxRequired = options.tmuxRequired !== false;
  const tmux: TmuxResult = tmuxRequired
    ? await ensureTmux(platform)
    : { installed: false, freshInstall: false, reason: 'not required by configured backends' };
  let hc: HcDependencyResult | undefined;
  if (tmuxRequired && !tmux.installed) {
    hc = await prepareHcDependency();
    if (hc.availability.ok) {
      console.warn('⚠️ 本机 tmux 不可用，已自动兜底使用内置 hc（herdr-core）持久会话后端');
      console.warn(`    tmux 原因：${tmux.reason ?? '未知'}`);
    } else {
      console.error('❌ 本机 tmux 与内置 hc（herdr-core）均不可用');
      console.error(`    tmux：${tmux.reason ?? '未知'}`);
      console.error(`    hc：${hc.availability.reason}`);
    }
  } else if (tmux.installed) {
    if (!tmux.freshInstall) console.log(`✓ tmux ${tmux.version} (existing)`);
    const advice = tmuxRecommendationWarning(tmux.version, getDefaultLocale());
    if (advice) console.warn(advice);
  }

  // Fonts second — best-effort.
  const fonts = await ensureFonts(platform);
  if (fonts.failed.length === 0) {
    if (platform.os === 'darwin') {
      console.log('✓ 字体: 系统字体已就绪 (macOS)');
    } else {
      console.log(`✓ 字体: ${fonts.ready.join(' / ')} 已就绪`);
    }
  } else {
    console.warn(`⚠️  字体部分缺失: ${fonts.failed.join(' / ')} —— 飞书截图中相关字符可能渲染为方块`);
  }

  // herdr: on-demand only. We won't pull it onto hosts that don't use it.
  const herdrCandidates = herdrCliIds();
  let herdr: HerdrResult | undefined;
  let herdrIntegrations: HerdrIntegrationResult | undefined;
  if (herdrCandidates.length > 0) {
    herdr = await ensureHerdr();
    if (herdr.installed) {
      if (!herdr.freshInstall) console.log(`✓ herdr ${herdr.version} (existing)`);
      // Only attempt integration install when herdr itself is on PATH —
      // otherwise `herdr integration install` would just spam ENOENT.
      herdrIntegrations = await ensureHerdrIntegrations(herdrCandidates);
      reportHerdrIntegrations(herdrIntegrations);
    } else {
      console.warn('');
      console.warn('⚠️  herdr 安装失败，使用 herdr backend 的 bot 将无法启动');
      console.warn(`    原因：${herdr.reason ?? '未知'}`);
      if (herdr.manualCommand) console.warn(`    手动尝试：${herdr.manualCommand}`);
      console.warn('    临时方案：把对应 bot 的 backendType 改回 "tmux" 或 "hc"');
      console.warn('');
    }
  }

  if (anyBotWantsHc() && !hc) hc = await prepareHcDependency();
  if (hc) reportHcDependency(hc);

  return { tmux, fonts, herdr, herdrIntegrations, hc };
}

export function reportHcDependency(hc: HcDependencyResult): void {
  if (hc.availability.ok) {
    console.log(`✓ ${hc.availability.version} (${hc.availability.bin})`);
    return;
  }
  console.warn('');
  console.warn('⚠️  herdr-core 不可用，backendType 为 "hc" 的 bot 新会话将无法启动，tmux 也无法自动兜底');
  console.warn(`    原因：${hc.availability.reason}`);
  console.warn(`    botmux 会释放内嵌版本或下载固定版本到 ${join(hcBotmuxRoot(), 'bin', 'herdr-core')}；也可用 BOTMUX_HC_BIN 指定绝对路径（最低 ${HC_MIN_VERSION.join('.')}）`);
  console.warn('    临时方案：把对应 bot 的 backendType 改回 "tmux"');
  console.warn('');
}

function reportHerdrIntegrations(r: HerdrIntegrationResult): void {
  if (r.attempted.length === 0 && r.unsupportedCliIds.length === 0) return;
  if (r.installed.length > 0) console.log(`✓ herdr integrations 已安装: ${r.installed.join(' / ')}`);
  if (r.alreadyInstalled.length > 0) console.log(`✓ herdr integrations (existing): ${r.alreadyInstalled.join(' / ')}`);
  for (const f of r.failed) {
    console.warn(`⚠️  herdr integration 安装失败: ${f.name} — ${f.reason}`);
    console.warn(`    手动尝试：${f.manualCommand ?? `herdr integration install ${f.name}`}`);
  }
  if (r.unsupportedCliIds.length > 0) {
    console.warn(
      `⚠️  以下 CLI 暂无官方 herdr integration（herdr 仍可用，但仅靠屏幕启发式检测状态）: ${r.unsupportedCliIds.join(', ')}`,
    );
  }
}

export interface BotStartDependencyInput {
  effectiveBackend: string;
  cliId?: CliId;
  isApiOnly?: boolean;
  /** True on 0->1 transition (no bot daemon currently online). */
  isFirstBotTransition: boolean;
  quiet?: boolean;
  installTimeoutMs?: number;
  /** Skip network font downloads in fenced test runs. */
  skipFontsDownload?: boolean;
  platform?: NodeJS.Platform;
}

export type BotStartDependencyResult =
  | { ok: true }
  | { ok: false; reason: 'dependency_missing'; message: string };

export interface BotStartDependencyOverrides {
  ensureTmux?: typeof ensureTmux;
  ensureFonts?: typeof ensureFonts;
  ensureHerdr?: typeof ensureHerdr;
  ensureHerdrIntegrations?: typeof ensureHerdrIntegrations;
  checkHcDependency?: typeof checkHcDependency;
  ensureHc?: typeof ensureHc;
}

/**
 * Single-bot dependency preflight for `botmux start-bot`.
 *
 * Mirrors `ensureSystemDependencies()` for the 0->1 transition after a 0-bot
 * `--allow-empty` start skipped cold dependency provisioning, without ever
 * calling `process.exit()` or polluting `--json` stdout.
 */
export async function ensureBotStartDependencies(
  input: BotStartDependencyInput,
  overrides: BotStartDependencyOverrides = {},
): Promise<BotStartDependencyResult> {
  const quiet = input.quiet === true;
  const installTimeoutMs = input.installTimeoutMs ?? 90_000;
  const runEnsureTmux = overrides.ensureTmux ?? ensureTmux;
  const runEnsureFonts = overrides.ensureFonts ?? ensureFonts;
  const runEnsureHerdr = overrides.ensureHerdr ?? ensureHerdr;
  const runEnsureHerdrIntegrations = overrides.ensureHerdrIntegrations ?? ensureHerdrIntegrations;
  const runEnsureHc = overrides.ensureHc ?? ensureHc;

  if (input.effectiveBackend === 'tmux') {
    try {
      const tmux = await runEnsureTmux(undefined, {
        quiet,
        installTimeoutMs,
        aptUpdateTimeoutMs: 30_000,
      });
      if (!tmux.installed) {
        const hc = await runEnsureHc({ onLine: line => { if (!quiet) console.log(`[hc] ${line}`); } });
        if (!hc.ok && shouldHardFailStartupForMissingTmux({
          tmuxInstalled: false,
          tmuxBinaryPresent: tmux.binaryPresent === true,
          anyBotWantsTmux: true,
          hcAvailable: false,
        })) {
          return {
            ok: false,
            reason: 'dependency_missing',
            message: `tmux 与内置 hc（herdr-core）均不可用：tmux=${tmux.reason ?? '未知'}；hc=${hc.reason}`,
          };
        }
      }
    } catch (err) {
      return {
        ok: false,
        reason: 'dependency_missing',
        message: `tmux/hc 依赖准备失败：${err instanceof Error ? err.message : String(err)}`,
      };
    }
  } else if (input.effectiveBackend === 'hc') {
    try {
      const hc = await runEnsureHc({ onLine: line => { if (!quiet) console.log(`[hc] ${line}`); } });
      if (!hc.ok) {
        return {
          ok: false,
          reason: 'dependency_missing',
          message: `herdr-core (hc) 不可用：${hc.reason}。botmux 会自动准备固定版本到 ${join(hcBotmuxRoot(), 'bin', 'herdr-core')}；也可用 BOTMUX_HC_BIN 指定路径。`,
        };
      }
    } catch (err) {
      return {
        ok: false,
        reason: 'dependency_missing',
        message: `herdr-core (hc) 准备失败：${err instanceof Error ? err.message : String(err)}`,
      };
    }
  } else if (input.effectiveBackend === 'herdr') {
    try {
      const herdr = await runEnsureHerdr({ quiet, installTimeoutMs });
      if (herdr.installed) {
        const integrations = await runEnsureHerdrIntegrations([input.cliId ?? 'claude-code']);
        if (!quiet) reportHerdrIntegrations(integrations);
      }
    } catch {
      // herdr bootstrap is best-effort (matches ensureDependencies).
    }
  }

  const platform = input.platform ?? process.platform;
  if (input.isFirstBotTransition && !input.isApiOnly && platform !== 'darwin' && !input.skipFontsDownload) {
    try {
      await runEnsureFonts(undefined, { quiet: true, downloadTimeoutMs: 10_000 });
    } catch {
      // Fonts are nice-to-have and never block bot startup.
    }
  }

  return { ok: true };
}
