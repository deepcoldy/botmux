import { createCliAdapterSync } from '../adapters/cli/registry.js';
import { isAbsolute } from 'node:path';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { config } from '../config.js';
import { getBot, getOwnerOpenId } from '../bot-registry.js';
import { sendUserMessage } from '../im/lark/client.js';
import { t, localeForBot } from '../i18n/index.js';
import type { FailedTurnRecord } from '../types.js';
import type { DaemonSession } from './types.js';
import { resolveTraeLoginTarget } from './dashboard-command/trae-login.js';
import { traeHomeFor, pinWorkerTraeHome } from '../services/traex-paths.js';
import { botInjectedEnv, buildBotWorkerEnv, buildSessionChildEnv } from './env-policy.js';
import { findTraexRolloutBySessionId } from '../services/traex-transcript.js';
import { inspectTraexFailedPrompt } from '../services/traex-prompt-checkpoint.js';
import { ModelCredentialHealthStore, credentialDomain, modelCredentialHealthRoot } from '../services/credential-health.js';
import { traeLoginManager, type TraeAuthenticatedEvent } from '../services/trae-login.js';
import { logger } from '../utils/logger.js';

const workerDomains = new WeakMap<DaemonSession, { domain: string; revision: number; generation?: number }>();
let healthStore: ModelCredentialHealthStore | undefined;
export function modelCredentialHealthStore(): ModelCredentialHealthStore {
  return healthStore ??= new ModelCredentialHealthStore(modelCredentialHealthRoot(config.session.dataDir));
}
function sessionTarget(ds: DaemonSession) {
  const cfg = getBot(ds.larkAppId).config;
  const target = resolveTraeLoginTarget(cfg, { credentialHealth: true });
  if (!target || (ds.initConfig?.cliId ?? ds.session.cliLaunchSnapshot?.cliId ?? ds.session.cliId) !== 'traex'
    || ds.adoptedFrom || ds.session.principalLane || ds.initConfig?.wrapperCli || ds.initConfig?.cliLaunchMode
    || ds.initConfig?.readIsolation || ds.initConfig?.sandbox && ds.initConfig.sandbox !== 'off'
    || ds.initConfig?.cliConfigDir) return;
  const init = ds.initConfig;
  if (!init) return;
  const overlay = botInjectedEnv(init.env, init.envPolicy, init.protectedMcpPolicy);
  const workerEnv = buildBotWorkerEnv(process.env, init.envPolicy, init.protectedMcpPolicy);
  pinWorkerTraeHome(workerEnv, { cliId: 'traex', adoptMode: false, perBotEnv: overlay,
    bootTraeHome: workerEnv.TRAE_HOME, envPolicy: init.envPolicy, envUnset: init.envUnset });
  const env = { ...buildSessionChildEnv(workerEnv, init.envPolicy, init.envUnset, init.protectedMcpPolicy), ...overlay };
  if (env?.TRAE_HOME && !isAbsolute(env.TRAE_HOME)) return;
  if (env && !env.TRAE_HOME && env.HOME !== undefined && env.HOME !== process.env.HOME) return;
  if (!init || !env || env.TRAECLI_PERSONAL_ACCESS_TOKEN || env.TRAECLI_ACCESS_TOKEN
    || !['hc', 'tmux', 'zmx', 'zellij', 'herdr'].includes(init.backendType)
    || init.cliRuntime?.source === 'configured') return;
  const frozenPath = init.cliPathOverride ?? (init.cliRuntime?.executable && isAbsolute(init.cliRuntime.executable) ? init.cliRuntime.executable : undefined);
  if ((init.cliPathOverride && !isAbsolute(init.cliPathOverride) && /[\/\\]/.test(init.cliPathOverride))
    || (init.cliRuntime?.executable && !isAbsolute(init.cliRuntime.executable) && /[\/\\]/.test(init.cliRuntime.executable))) return;
  // A changed PATH cannot prove which bare executable the live worker selected.
  if ((!frozenPath || !isAbsolute(frozenPath))
    && ((env.PATH ?? process.env.PATH) !== process.env.PATH || (target.env.PATH ?? process.env.PATH) !== process.env.PATH
      || (process.env.PATH ?? '').split(':').some(path => !isAbsolute(path)))) return;
  const frozenBin = createCliAdapterSync('traex', frozenPath).resolvedBin;
  if (credentialDomain(traeHomeFor(env), frozenBin) !== credentialDomain(target.root, target.bin)) return;
  return { ...target, bin: frozenBin };
}
export function rememberCredentialRevision(ds: DaemonSession): void {
  try {
    const target = sessionTarget(ds);
    if (!target) { workerDomains.delete(ds); return; }
    const domain = credentialDomain(target.root, target.bin);
    const health = modelCredentialHealthStore().read(domain);
    workerDomains.set(ds, { domain, revision: health.revision, generation: ds.workerGeneration });
    const owner = getOwnerOpenId(ds.larkAppId);
    if (owner && health.state === 'auth-required' && modelCredentialHealthStore().claimNotice(domain, ds.larkAppId, owner)) {
      void sendUserMessage(ds.larkAppId, owner, t('credential_health.required', undefined, localeForBot(ds.larkAppId))).catch(() => {});
    }
  } catch { workerDomains.delete(ds); }
}
export function authenticationFailureMetadata(ds: DaemonSession, record: FailedTurnRecord, terminalWorkerGeneration: number): FailedTurnRecord['authentication'] {
  if (!['codex_auth_failed', 'provider_authentication_failed'].includes(record.errorCode ?? '')) return;
  const observed = workerDomains.get(ds);
  return observed && observed.generation === ds.workerGeneration && observed.generation === terminalWorkerGeneration
    ? { domain: observed.domain, revision: observed.revision } : undefined;
}

export class CredentialRecoveryCoordinator {
  private running = new Map<string, Promise<void>>();
  constructor(private deps: {
    store: ModelCredentialHealthStore;
    sessions(): DaemonSession[];
    domain(ds: DaemonSession): string | undefined;
    prove(ds: DaemonSession, record: FailedTurnRecord): boolean;
    recover(sessionId: string, request: { turnId: string; failedAt: string; requestId: string; mode: 'fresh' }, authorization: { stillAllowed(): boolean }): Promise<{ ok: boolean; state?: string }>;
    notify(event: TraeAuthenticatedEvent, recovered: number, manual: number): Promise<void>;
  }) {}
  authenticated(event: TraeAuthenticatedEvent): Promise<void> {
    const prior = this.running.get(event.loginId);
    if (prior) return prior;
    const work = this.resume(event).finally(() => { this.running.delete(event.loginId); });
    this.running.set(event.loginId, work);
    return work;
  }
  private async resume(event: TraeAuthenticatedEvent): Promise<void> {
    const domain = credentialDomain(event.root, event.bin);
    const health = this.deps.store.authenticated(domain, event.loginId);
    if (health.loginId !== event.loginId || health.state !== 'authorized') return;
    let recovered = 0; let manual = 0;
    for (const ds of this.deps.sessions()) {
      const record = ds.session.lastFailedTurn;
      if (ds.larkAppId !== event.appId || !record || record.recovery || record.authentication?.domain !== domain || record.authentication.revision >= health.revision
        || ds.session.status !== 'active' || this.deps.domain(ds) !== domain) continue;
      const failedAt = Date.parse(record.failedAt);
      if (!Number.isFinite(failedAt) || failedAt > event.at || event.at - failedAt > 24 * 60 * 60_000
        || !record.directFailure || !record.traexPromptCheckpoint || record.crossChatOrigin || record.silent || record.originalTurnId !== undefined && record.originalTurnId !== record.turnId || !record.answersInChat
        || record.trustedCaller?.senderType !== 'user' || record.trustedCaller.source === 'schedule_creator' || record.trustedCaller.requestLarkAppId !== ds.larkAppId
        || !this.deps.prove(ds, record)) { manual++; continue; }
      const stillAllowed = () => this.deps.domain(ds) === domain && this.deps.store.read(domain).revision === health.revision
        && this.deps.store.read(domain).state === 'authorized' && this.deps.prove(ds, record);
      if (!stillAllowed()) { manual++; continue; }
      const requestId = 'auth-' + createHash('sha256').update(JSON.stringify([ds.session.sessionId, record.turnId, record.failedAt, event.loginId])).digest('hex');
      try {
        const result = await this.deps.recover(ds.session.sessionId, { turnId: record.turnId, failedAt: record.failedAt, requestId, mode: 'fresh' }, { stillAllowed });
        if (result.ok && result.state === 'accepted') recovered++; else manual++;
      } catch { manual++; }
    }
    await this.deps.notify(event, recovered, manual);
  }
}

/** Re-read the exact native suffix; a stored directFailure flag alone is insufficient. */
export function proveUnexecutedAuthFailure(ds: DaemonSession, record: FailedTurnRecord, root: string): boolean {
  try {
    const checkpoint = record.traexPromptCheckpoint;
    if (!checkpoint || checkpoint.sessionId !== ds.session.cliSessionId) return false;
    const path = findTraexRolloutBySessionId(checkpoint.sessionId, root);
    return !!path && inspectTraexFailedPrompt(path, join(root, 'cli', 'sessions'), checkpoint, record.cliInput).outcome === 'error_only';
  } catch { return false; }
}

let coordinator: CredentialRecoveryCoordinator | undefined;
let sessionRegistry: () => DaemonSession[] = () => [];
let authenticatedUnsubscribe: (() => void) | undefined;
function credentialRecoveryCoordinator(): CredentialRecoveryCoordinator {
  return coordinator ??= new CredentialRecoveryCoordinator({
    store: modelCredentialHealthStore(),
    sessions: () => sessionRegistry(),
    domain: ds => { try { const target = sessionTarget(ds); return target ? credentialDomain(target.root, target.bin) : undefined; } catch { return; } },
    prove: (ds, record) => {
      try { const target = sessionTarget(ds); return !!target && proveUnexecutedAuthFailure(ds, record, target.root); }
      catch { return false; }
    },
    recover: async (id, request, authorization) => (await import('./failed-turn-recovery.js')).recoverFailedTurn(id, request, authorization),
    notify: async (event, recovered, manual) => { await sendUserMessage(event.appId, event.openId, t('credential_health.recovered', { recovered, manual }, localeForBot(event.appId))); },
  });
}
export function installCredentialRecovery(sessions: () => DaemonSession[]): void {
  const service = credentialRecoveryCoordinator();
  // Keep registration daemon-owned; no worker/caller can synthesize a successful login.
  sessionRegistry = sessions;
  authenticatedUnsubscribe?.();
  authenticatedUnsubscribe = traeLoginManager.onAuthenticated(event => service.authenticated(event));
}
export function observeAuthenticationFailure(ds: DaemonSession, record: FailedTurnRecord): void {
  const meta = record.authentication;
  if (!meta) return;
  try {
    const store = modelCredentialHealthStore(); const health = store.failure(meta.domain, meta.revision);
    const owner = getOwnerOpenId(ds.larkAppId);
    if (owner && health.state === 'auth-required' && store.claimNotice(meta.domain, ds.larkAppId, owner)) {
      void sendUserMessage(ds.larkAppId, owner, t('credential_health.required', undefined, localeForBot(ds.larkAppId))).catch(() => {});
    }
  } catch (error) { logger.debug(`Credential health observation unavailable: ${String(error)}`); }
}
