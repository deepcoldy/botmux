#!/usr/bin/env node
import { config as dotenvConfig } from 'dotenv';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { existsSync } from 'node:fs';
import { installDaemonFatalErrorGuard } from './utils/daemon-fatal-error.js';
import { installStdioEpipeGuard } from './utils/stdio-epipe-guard.js';
import { scrubClaudeSessionMarkerEnv, scrubInvokerTerminalEnv, scrubSessionCliHomeEnv, scrubSessionTurnMarkerEnv, scrubWorkflowWorkerEnv, stripCompanionStartupEnv, stripDashboardH5Env, stripPeerForwardEnv } from './utils/child-env.js';

// Under pm2 the daemon's stdout/stderr are pipes to the God daemon. A broken
// pipe (log streaming detaches, God daemon restart) would otherwise emit an
// unhandled 'error' and unnecessarily restart the daemon.
installDaemonFatalErrorGuard();
installStdioEpipeGuard();

// Clean session markers inherited from the caller's environment BEFORE the
// trusted ~/.botmux/.env is loaded below. A `botmux restart` issued from inside
// a bot session reaches this process with BOTMUX=1 in its environment; if the
// turn-marker scrub ran only after dotenv, its ATOMCODE_HOME clause could
// delete a trusted ATOMCODE_HOME that dotenv just loaded from .env (review
// #6147295874 finding 4). The post-dotenv scrub further down stays as defense
// for markers that the .env itself might carry; scrubbing twice is idempotent.
scrubSessionTurnMarkerEnv(process.env);

// Legacy: load .env for global settings (WEB_HOST, WEB_EXTERNAL_HOST, etc.)
// Bot config now lives in bots.json; this is kept for backward compatibility.
const globalEnv = join(homedir(), '.botmux', '.env');
dotenvConfig({ path: existsSync(globalEnv) ? globalEnv : '.env' });

// The dotenv load above pulls in ~/.botmux/.env WHOLESALE — including the
// Dashboard-only Feishu H5 login family, whose APP_SECRET can mint
// app_access_token for the Dashboard's login app. Its single consumer runs in
// the dashboard process (index-dashboard.ts loads the same file for itself);
// the daemon process must not hold Dashboard credentials at all, so drop the
// whole family (named keys + prefix sweep, so a future H5 knob is covered the
// day it is added) before any daemon code can observe it. The
// redactChildEnv()/tmux-pane-unset strip at every CLI-child boundary stays in
// place as the second layer of defense.
stripDashboardH5Env(process.env);
stripPeerForwardEnv(process.env);
// The closed companion API is served only by the dashboard fleet member. Bot
// daemons must not retain its credential path or bound-bot authority, and
// workers inherit from this process, so remove both before daemon code loads.
stripCompanionStartupEnv(process.env);

// A daemon is never a session. pm2 startOrRestart injects the caller's
// environment into restarted apps, so a `botmux restart` issued from inside a
// botmux session leaks session-scoped vars into this long-lived process —
// hook-runner's CLI gate would then mistake the daemon for CLI context and
// forward every hook event to the daemon itself (/api/hooks/emit) in an
// infinite self-loop. Scrub unconditionally at boot.
// BOTMUX_OWNER_OPEN_ID / __OWNER_OPEN_ID additionally leak a stale *identity*:
// v3 workflow workers spread this process's env into their spawn env, so a
// restart issued from a bot session would otherwise pin that session's owner
// onto every workflow CLI child.
// (Covers BOTMUX_LARK_APP_ID too: the daemon resolves its own bot via
// BOTMUX_BOT_INDEX and must not trust an inherited app id.)
scrubSessionTurnMarkerEnv(process.env);
// Same vector, session-level CLI data-root pointers (CLAUDE_CONFIG_DIR /
// CODEX_HOME): a value baked into pm2's saved app env — or resurrected from a
// stale dump.pm2, which bypasses the pm2Env() strip in cli.ts — would make
// every worker (forked with this process's env) and every non-isolated CLI
// child read/write the leaking bot's home. Per-session values are recomputed
// downstream (worker isolation pins / adapter spawnEnv).
scrubSessionCliHomeEnv(process.env);
// Same vector again, Claude session-identity markers: baked into pm2's saved
// env they make the tmux server this daemon may later fork mark every bot CLI
// as a nested child session (transcript saving OFF → --resume continuity
// silently lost). See CLAUDE_SESSION_MARKER_ENV_KEYS.
scrubClaudeSessionMarkerEnv(process.env);
// A stale PM2 dump can bypass cli.ts pm2Env(). Daemons are workflow hosts,
// never workflow workers; remove node-scoped identity before importing daemon
// code or forking ordinary chat workers. The ephemeral pool re-adds the exact
// markers only to genuine workflow workers.
scrubWorkflowWorkerEnv(process.env);
// Same vector once more, invoker-terminal fingerprints: NO_COLOR=1 /
// CODEX_CI=1 / PAGER=cat baked by a restart issued from an agent's
// non-interactive shell (or resurrected from a stale dump) would flow into
// every worker and session PTY and render every bot TUI colorless. Scrubbing
// here also heals an already-poisoned fleet on its next daemon boot without
// waiting for a clean-shell restart. See INVOKER_TERMINAL_ENV_KEYS.
scrubInvokerTerminalEnv(process.env);
// Re-pin TERM after the scrub, same constant as both pm2Env() entries:
// deterministic instead of absent. Workers fork from this env, and the zmx
// backend's fresh sessions inherit the create client's env verbatim (zmx has
// no node-pty `name` forcing TERM) — left absent, every CLI in a zmx session
// fails supports-color detection and renders colorless.
process.env.TERM = 'xterm-256color';

async function main() {
  // Resolve global UI locale from ~/.botmux/config.json BEFORE loading
  // daemon code — `bot-registry`, `card-builder`, etc. read `t()` against
  // the process default when a bot has no per-bot `lang` set.
  {
    const { configuredProtectedMcpEnvKeys, readGlobalConfig } = await import('./global-config.js');
    const { protectedMcpCurrentRedactedEnvKeys } = await import('./core/protected-mcp-capabilities.js');
    const { setDefaultLocale } = await import('./i18n/index.js');
    const cfg = readGlobalConfig();
    // Legacy env sources are rejected but their recognizable names must not
    // leak into arbitrary daemon children. No secret values are captured.
    for (const key of protectedMcpCurrentRedactedEnvKeys(cfg.protectedMcpCapabilities, configuredProtectedMcpEnvKeys())) {
      delete process.env[key];
    }
    if (cfg.lang) setDefaultLocale(cfg.lang);
    // Wire user prompt-key overrides into t() before any prompt is built.
    const { registerPromptOverrideResolver } = await import('./skills/effective-builtins.js');
    registerPromptOverrideResolver();
  }

  // Dynamic import so config.ts reads env vars AFTER dotenv has loaded them
  const { startDaemon } = await import('./daemon.js');
  const { logger } = await import('./utils/logger.js');

  const botIndexStr = process.env.BOTMUX_BOT_INDEX;
  const botIndex = botIndexStr !== undefined ? parseInt(botIndexStr, 10) : undefined;

  logger.info(`Starting botmux daemon...${botIndex !== undefined ? ` (bot index: ${botIndex})` : ''}`);
  await startDaemon(botIndex);
}

main().catch((err) => {
  console.error(`Fatal error: ${err}`);
  process.exit(1);
});
