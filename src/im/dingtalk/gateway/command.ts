import { dirname, join, resolve, relative, isAbsolute } from 'node:path';
import { realpathSync, statSync } from 'node:fs';
import { fleetProcessIdentityRuntime } from '../../../core/fleet-process-identity.js';
import { canonicalDingtalkPath, dingtalkConfigId, dingtalkConfigPath, dingtalkRoot, ensureDingtalkPrivateDirectory } from '../config/discovery.js';
import { readDingtalkConfiguration } from '../config/store.js';
import { ALL_CLI_IDS } from '../../../adapters/cli/registry.js';
import { withDingtalkInstanceLock } from '../config/instance-lock.js';
import { writeDingtalkRuntime, type DingtalkRuntimeRecord } from '../config/runtime.js';
import { dingtalkConnectionConfig, dingtalkRestartSettingsFingerprint } from '../contract/runtime-config.js';
import { DINGTALK_FLEET_MEMBER_ENV, DINGTALK_GATEWAY_NO_RESTART_EXIT_CODE } from '../contract/fleet-member.js';
import { DINGTALK_GATEWAY_DRAIN_BUDGET_MS } from '../config/gateway-budgets.js';
import { readDingtalkSecret } from '../config/config.js';
import { DingtalkHaltedError, DingtalkRequestRejectedError } from '../protocol/types.js';
import { startDingtalkManagedCore, type DingtalkManagedCoreHandle } from './managed-core.js';
import { dingtalkCoreGenerationFile } from './core-generation.js';
import { proveDingtalkCore } from './core-proof.js';
import { DingtalkHttpCore } from './core-client.js';
import { createDingtalkGateway } from './runtime.js';

export interface DingtalkGatewayCommandOptions {
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv;
  log?: (line: string) => void;
  pollMs?: number;
  drainMs?: number;
  startCore?: typeof startDingtalkManagedCore;
  proveCore?: typeof proveDingtalkCore;
  createGateway?: (options: Parameters<typeof createDingtalkGateway>[0]) => DingtalkGatewayRuntimeHandle;
}
export interface DingtalkGatewayRuntimeHandle {
  bridge: { tick(): Promise<void> };
  stream: { start(): Promise<void> };
  stop(): Promise<void>;
}

/** Foreground runtime. CLI/Fleet own process lifetime; this function never
 * installs itself or claims the globally installed botmux binary. */
export async function runDingtalkGateway(file: string, options: DingtalkGatewayCommandOptions = {}): Promise<number> {
  const env = { ...(options.env ?? process.env) };
  const supervised = Boolean(env[DINGTALK_FLEET_MEMBER_ENV]);
  delete env[DINGTALK_FLEET_MEMBER_ENV];
  const log = options.log ?? (line => console.error(line));
  let config, root: string, stateRelative: string;
  try {
    root = dingtalkRoot(env);
    config = readDingtalkConfiguration(file, root).config;
    file = canonicalDingtalkPath(file);
    stateRelative = relative(dirname(file), canonicalDingtalkPath(config.managedCore.stateDir));
  }
  catch { log('钉钉配置不可用。'); return DINGTALK_GATEWAY_NO_RESTART_EXIT_CODE; }
  if (resolve(file) !== resolve(dingtalkConfigPath(config.clientId, root))) {
    log('钉钉网关仅运行独立注册目录内的配置。');
    return DINGTALK_GATEWAY_NO_RESTART_EXIT_CODE;
  }
  const botRoot = dirname(resolve(file)), configId = dingtalkConfigId(file);
  const configAtStart = config;
  const frozen = dingtalkRestartSettingsFingerprint(config);
  const current = () => {
    let next: typeof config;
    try { next = readDingtalkConfiguration(file, root).config; }
    catch { throw new DingtalkHaltedError(); }
    if (dingtalkRestartSettingsFingerprint(next) !== frozen) throw new DingtalkHaltedError();
    return next;
  };
  if (!stateRelative || stateRelative.startsWith('..') || isAbsolute(stateRelative)
    || !(ALL_CLI_IDS as readonly string[]).includes(config.managedCore.cli)) {
    log('钉钉专用 core 状态目录必须独立位于本连接目录内。');
    return DINGTALK_GATEWAY_NO_RESTART_EXIT_CODE;
  }
  try {
    ensureDingtalkPrivateDirectory(root);
    return await withDingtalkInstanceLock(botRoot, async () => {
      let core: DingtalkManagedCoreHandle | undefined;
      let gateway: DingtalkGatewayRuntimeHandle | undefined;
      let interval: ReturnType<typeof setInterval> | undefined;
      let exitCode = 0, reason = 'stopped';
      let wantsStop = false;
      let resolveStop!: () => void;
      const stopped = new Promise<void>(done => { resolveStop = done; });
      const startup = new AbortController(), io = new AbortController();
      const birth = fleetProcessIdentityRuntime.readIdentity(process.pid);
      if (!birth) throw new Error('dingtalk_gateway_identity_unavailable');
      const record: DingtalkRuntimeRecord = {
        version: 1, configId, pid: process.pid, processStart: birth,
        pidNamespace: fleetProcessIdentityRuntime.readPidNamespace(process.pid),
        supervised, phase: 'starting', updatedAt: new Date().toISOString(), settingsFingerprint: frozen,
      };
      const publish = (phase: DingtalkRuntimeRecord['phase'], why?: string) => {
        record.phase = phase; record.updatedAt = new Date().toISOString(); record.reason = why;
        try { writeDingtalkRuntime(join(botRoot, 'runtime.json'), record, root); }
        catch { throw new DingtalkHaltedError(); }
      };
      const stop = () => { wantsStop = true; if (!core) startup.abort(); resolveStop(); };
      options.signal?.addEventListener('abort', stop, { once: true });
      const fail = (error: unknown) => {
        const permanent = error instanceof DingtalkHaltedError || error instanceof DingtalkRequestRejectedError;
        // Fatal state/credential failures latch across asynchronous drain
        // callbacks. A later core exit must never turn a parked generation
        // back into a restartable one.
        if (exitCode !== DINGTALK_GATEWAY_NO_RESTART_EXIT_CODE) {
          exitCode = permanent ? DINGTALK_GATEWAY_NO_RESTART_EXIT_CODE : 1;
          reason = permanent ? 'configuration_or_state_unavailable' : 'runtime_failed';
        }
        wantsStop = true;
        if (!core) startup.abort();
        resolveStop();
      };
      try {
        if (options.signal?.aborted) { stop(); throw new Error('cancelled'); }
        publish('starting');
        ensureDingtalkPrivateDirectory(config.managedCore.stateDir, root);
        try {
          const actual = relative(realpathSync(botRoot), realpathSync(config.managedCore.stateDir));
          if (!actual || actual.startsWith('..') || isAbsolute(actual)) throw new Error();
          const workingDirectory = realpathSync(config.managedCore.workingDirectory);
          if (!statSync(workingDirectory).isDirectory()) throw new Error();
          readDingtalkSecret(config, env); // Refuse missing private credentials before spawn.
        } catch { throw new DingtalkHaltedError(); }
        core = await (options.startCore ?? startDingtalkManagedCore)(configAtStart, {
          env, signal: startup.signal, onExit: () => fail(new Error('core_exited')),
          generation: { file: dingtalkCoreGenerationFile(botRoot, configId), configId },
          logFiles: { out: join(botRoot, 'core-out.log'), err: join(botRoot, 'core-err.log') },
        });
        if (wantsStop || options.signal?.aborted) throw new Error('cancelled');
        const proof = await (options.proveCore ?? proveDingtalkCore)(config.managedCore, core);
        if (wantsStop || options.signal?.aborted) throw new Error('cancelled');
        gateway = (options.createGateway ?? createDingtalkGateway)({
          config: () => dingtalkConnectionConfig(current()),
          coreBinding: proof.binding, stateFile: join(botRoot, 'state.json'),
          core: new DingtalkHttpCore({
            url: `http://127.0.0.1:${config.managedCore.port}`, bootId: proof.bootId,
            credential: core.credential, signal: io.signal,
          }),
          secret: () => {
            try { return readDingtalkSecret(configAtStart, env); }
            catch { throw new DingtalkHaltedError(); }
          },
          signal: io.signal,
          onDeliveryFailure: ({ reasonCode, channel, status }) => log(reasonCode === 'proactive_permission_denied'
            ? '钉钉主动发送被拒绝（403 权限不足）：请在钉钉开发者后台开通企业内机器人单聊/群聊主动发送消息权限；未开通前，sessionWebhook 有效期内的日常短回复不受影响。'
            : `钉钉投递被拒绝（HTTP ${status}，通道 ${channel ?? 'unknown'}）。`),
          // Management is a separately journaled bridge capability.
          management: { configFile: resolve(file), workingRoot: config.managedCore.workingDirectory, storageRoot: root },
          onState: state => {
            try {
              if (state === 'connected') publish('connected');
              else if (state === 'backoff') publish('reconnecting');
            } catch (error) { fail(error); }
          },
        });
        void gateway.stream.start().then(() => {
          if (!wantsStop) fail(new Error('stream_ended'));
        }, fail);
        interval = setInterval(() => {
          try { current(); void gateway!.bridge.tick().catch(fail); }
          catch (error) { fail(error); }
        }, options.pollMs ?? 1000);
        if (options.signal?.aborted) resolveStop();
        await stopped;
      } catch (error) {
        if (!options.signal?.aborted && !wantsStop) fail(error);
      } finally {
        options.signal?.removeEventListener('abort', stop);
        if (interval) clearInterval(interval);
        try { publish('stopping', reason); } catch (error) { fail(error); }
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          if (gateway) {
            // Cancel the actual requests at the deadline, not just our wait.
            timer = setTimeout(() => io.abort(), options.drainMs ?? DINGTALK_GATEWAY_DRAIN_BUDGET_MS);
            await gateway.stop();
          }
        } catch (error) { fail(error); }
        finally { if (timer) clearTimeout(timer); io.abort(); }
        try { await core?.stop(); } catch (error) { fail(error); }
        // Exit 78 parks this generation. Do not overwrite a newer operator
        // start/restart intent while this older gateway is shutting down.
        try { publish(exitCode === 0 ? 'stopped' : 'failed', reason); } catch (error) { fail(error); }
      }
      return exitCode;
    }, { timeoutMs: 5000 });
  } catch {
    log('钉钉连接无法取得独占运行权或私有配置不可用；请检查日志与现有实例。');
    return DINGTALK_GATEWAY_NO_RESTART_EXIT_CODE;
  }
}
