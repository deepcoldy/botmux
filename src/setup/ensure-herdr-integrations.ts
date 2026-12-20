/**
 * Install herdr agent integrations for the CLI adapters configured in
 * bots.json. herdr integrations are official hooks/plugins that report
 * semantic agent state (working/blocked/idle/done) back to herdr — without
 * them, herdr falls back to screen heuristics, which are noisier.
 *
 * Per user decision in setup, we only install integrations for CLIs that
 * the current `bots.json` actually uses. Mappings come from
 * https://herdr.dev/docs/integrations/ (claude/codex/opencode/hermes are
 * the ones with botmux adapter equivalents). TraeX has no upstream herdr
 * integration to install: TraeX >= 0.214.1 emits OSC 7501 program-status
 * natively, so the former opt-in community-plugin bootstrap (which wrote
 * ~/.trae hooks) was removed. The `pi`, `omp`, `qodercli` upstream
 * integrations have no botmux adapter and are not auto-installed.
 *
 * Like ensureTmux/ensureHerdr, this never throws — failures only generate
 * warnings. The caller decides whether to surface them.
 */
import { execSync, spawnSync } from 'node:child_process';
import type { CliId } from '../adapters/cli/types.js';
import { redactChildEnv } from '../utils/child-env.js';
import { herdrExecutable } from '../utils/herdr-executable.js';

/**
 * Env for every `herdr` invocation in this file. herdr integration commands
 * never need botmux's credentials, so the whole redaction set applies — the
 * same boundary a session CLI child gets.
 */
function herdrChildEnv(): NodeJS.ProcessEnv {
  return redactChildEnv(process.env);
}

/**
 * Map botmux CliId → herdr integration name. CLIs with no upstream
 * integration are intentionally absent (we won't try to install them).
 * `codex-app` shares the same `~/.codex` config as `codex`, so they
 * dedupe to the same `codex` install.
 */
const CLI_TO_HERDR_INTEGRATION: Partial<Record<CliId, string>> = {
  'claude-code': 'claude',
  'codex': 'codex',
  'codex-app': 'codex',
  'opencode': 'opencode',
  'hermes': 'hermes',
};

export interface HerdrIntegrationResult {
  /** Integrations we attempted (after dedup + filtering by available CLIs). */
  attempted: string[];
  /** Newly installed during this run. */
  installed: string[];
  /** Already-present integrations we skipped. */
  alreadyInstalled: string[];
  /** Integrations whose `herdr integration install` returned non-zero. */
  failed: { name: string; reason: string; manualCommand?: string }[];
  /** CliIds in bots.json that have no upstream herdr integration mapping. */
  unsupportedCliIds: CliId[];
}

/**
 * Read `herdr integration status` and parse out which integrations are
 * already installed. Output format from herdr varies across versions, so
 * we use a forgiving line-based regex: any line containing the integration
 * name plus a clear "installed" / "version N" marker counts as installed.
 *
 * Returns undefined if the command itself failed (herdr binary issue) —
 * caller should treat that as "unknown" and attempt install anyway; herdr
 * itself short-circuits a duplicate install.
 */
function listInstalledIntegrations(): Set<string> | undefined {
  try {
    const out = execSync('herdr integration status', {
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 5000,
      env: herdrChildEnv(),
    });
    const installed = new Set<string>();
    for (const line of out.split('\n')) {
      const lower = line.toLowerCase();
      // Match e.g. "claude  installed (version 4)" or "codex: version 4 installed"
      // Be forgiving: presence of integration name + "version" or "installed" suffices.
      for (const name of new Set(Object.values(CLI_TO_HERDR_INTEGRATION))) {
        if (!name) continue;
        if (lower.includes(name) && (lower.includes('installed') || /version\s*\d+/.test(lower))) {
          installed.add(name);
        }
      }
    }
    return installed;
  } catch {
    return undefined;
  }
}

function spawnHerdr(args: string[], timeout = 60_000): { ok: true; stdout: string } | { ok: false; reason: string; stdout: string } {
  const result = spawnSync(herdrExecutable(), args, {
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout,
    encoding: 'utf-8',
    env: herdrChildEnv(),
  });
  const stderr = (result.stderr ?? '').toString().trim();
  const stdout = (result.stdout ?? '').toString().trim();
  if (result.status === 0) return { ok: true, stdout };
  return {
    ok: false,
    reason: stderr || stdout || (result.error ? String(result.error.message ?? result.error) : `exit ${result.status}`),
    stdout,
  };
}

function installSingleIntegration(name: string): { ok: true } | { ok: false; reason: string } {
  const result = spawnHerdr(['integration', 'install', name]);
  return result.ok ? { ok: true } : { ok: false, reason: result.reason };
}

/**
 * Install herdr integrations for the given CLI ids. Caller is responsible
 * for ensuring `herdr` itself is on PATH first (use ensureHerdr).
 *
 * @param cliIds De-duped CliIds collected from bots.json. Order doesn't
 *               matter; we map → herdr integration → de-dup again before
 *               touching the filesystem.
 */
export async function ensureHerdrIntegrations(cliIds: Iterable<CliId>): Promise<HerdrIntegrationResult> {
  const seenCli = new Set<CliId>(cliIds);
  const unsupportedCliIds: CliId[] = [];
  const targetIntegrations = new Set<string>();
  for (const cli of seenCli) {
    // TraeX >= 0.214.1 reports semantic state through native OSC 7501;
    // there is no upstream herdr integration (and no ~/.trae hook plugin)
    // to install for it.
    if (cli === 'traex') continue;
    const integration = CLI_TO_HERDR_INTEGRATION[cli];
    if (!integration) {
      unsupportedCliIds.push(cli);
      continue;
    }
    targetIntegrations.add(integration);
  }

  const result: HerdrIntegrationResult = {
    attempted: [...targetIntegrations].sort(),
    installed: [],
    alreadyInstalled: [],
    failed: [],
    unsupportedCliIds,
  };

  if (targetIntegrations.size === 0) return result;

  const alreadyInstalled = listInstalledIntegrations();

  for (const name of result.attempted) {
    if (alreadyInstalled?.has(name)) {
      result.alreadyInstalled.push(name);
      continue;
    }
    console.log(`   安装 herdr integration: ${name}`);
    const r = installSingleIntegration(name);
    if (r.ok) {
      result.installed.push(name);
    } else {
      result.failed.push({ name, reason: r.reason, manualCommand: `herdr integration install ${name}` });
    }
  }

  return result;
}
