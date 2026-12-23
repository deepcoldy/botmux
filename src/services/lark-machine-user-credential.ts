/** Host-only bridge for the native lark-cli Linux login. Never export an app
 * secret, refresh token or keystore key, and never execute caller argv/env. */
import { createDecipheriv } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, isAbsolute } from 'node:path';
import { verifyMachineLarkUser } from './lark-machine-user-probe.js';

export class MachineLarkCredentialError extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}

interface MachineApp {
  appId: string; name?: string; brand?: string; strictMode?: string;
  users?: Array<{ userOpenId?: string; userName?: string }>;
}
interface StoredToken {
  appId?: string; userOpenId?: string; accessToken?: string;
  expiresAt?: number; tokenType?: string;
}
const loginRequired = () => new MachineLarkCredentialError('lark_machine_user_login_required',
  '本机 lark-cli 尚无可用用户登录。请在宿主机运行 lark-cli auth login 完成机器账号登录后重试；不要申请触发者授权。');
const unavailable = () => new MachineLarkCredentialError('lark_machine_user_config_unavailable',
  '无法读取本机 lark-cli 用户登录配置，请检查宿主机安装与凭据存储；不要申请触发者授权。');

function machineSnapshot(env: NodeJS.ProcessEnv) {
  const configDir = env.LARKSUITE_CLI_CONFIG_DIR || join(homedir(), '.lark-cli');
  const dataDir = env.LARKSUITE_CLI_DATA_DIR || join(homedir(), '.local', 'share');
  if (!isAbsolute(configDir) || !isAbsolute(dataDir)) throw unavailable();
  const configRaw = readFileSync(join(configDir, 'config.json'), 'utf8');
  if (configRaw.length > 1024 * 1024) throw unavailable();
  const config = JSON.parse(configRaw) as { currentApp?: string; apps?: MachineApp[]; strictMode?: string };
  if (!Array.isArray(config.apps)) throw unavailable();
  const app = config.currentApp
    ? config.apps.find(a => a.name === config.currentApp) ?? config.apps.find(a => a.appId === config.currentApp)
    : config.apps[0];
  if (!app || !/^cli_[A-Za-z0-9_-]+$/.test(app.appId) || app.brand && !['feishu', 'lark'].includes(app.brand)) throw unavailable();
  const user = app.users?.[0];
  if (!user || !/^ou_[A-Za-z0-9_-]+$/.test(user.userOpenId ?? '')) throw loginRequired();
  if ((app.strictMode ?? config.strictMode) === 'bot' || existsSync(join(configDir, 'policy.yml'))) {
    throw new MachineLarkCredentialError('lark_machine_user_policy_unavailable',
      '本机 lark-cli 配置了身份或命令策略，当前机器用户凭据通道不能绕过该策略；请由管理员检查配置。');
  }
  return { configDir, store: join(dataDir, 'lark-cli'), configRaw, app, user: { ...user, userOpenId: user.userOpenId! } };
}

function readMachineToken(snapshot: ReturnType<typeof machineSnapshot>): StoredToken {
  const { store, app, user } = snapshot;
  // v2 takes precedence; a corrupt v2 record must not revive a legacy login.
  const v2 = join(store, `uat_v2_${app.appId}_${user.userOpenId}.enc`);
  const path = existsSync(v2) ? v2 : join(store, `${app.appId}_${user.userOpenId}.enc`);
  if (!existsSync(path)) throw loginRequired();
  const encrypted = readFileSync(path), key = readFileSync(join(store, 'master.key'));
  if (key.length !== 32 || encrypted.length < 28 || encrypted.length > 1024 * 1024) throw unavailable();
  const decipher = createDecipheriv('aes-256-gcm', key, encrypted.subarray(0, 12));
  decipher.setAuthTag(encrypted.subarray(-16));
  const token = JSON.parse(Buffer.concat([decipher.update(encrypted.subarray(12, -16)), decipher.final()]).toString('utf8')) as StoredToken;
  if (token?.appId !== app.appId || token?.userOpenId !== user.userOpenId
    || typeof token.accessToken !== 'string' || !token.accessToken || /[\x00-\x1f]/.test(token.accessToken)
    || typeof token.expiresAt !== 'number' || !Number.isFinite(token.expiresAt)) throw unavailable();
  if (token.tokenType && token.tokenType !== 'Bearer') throw new MachineLarkCredentialError(
    'lark_machine_user_token_type_unsupported', '本机 lark-cli 使用绑定密钥的用户令牌，当前沙箱凭据通道不支持此类型；请由管理员检查，不能降级为触发者身份。');
  return token;
}

export async function resolveMachineLarkUserCredential(options: {
  signal?: AbortSignal;
  /** The slow external CLI boundary, replaceable without bypassing disk validation. */
  verify?: typeof verifyMachineLarkUser;
} = {}) {
  try {
    if (process.platform !== 'linux') throw unavailable();
    const env = { ...process.env }, snapshot = machineSnapshot(env);
    let token = readMachineToken(snapshot);
    if (token.expiresAt! <= Date.now() + 300_000) {
      // Clear inherited credential providers: this operation must use precisely
      // the native config/keystore selected above, not a daemon's injected token.
      for (const key of Object.keys(env)) {
        if (/^(LARKSUITE_CLI_|LARK_CLI_|LARK_APP_|FEISHU_)/.test(key)) delete env[key];
      }
      env.LARKSUITE_CLI_CONFIG_DIR = snapshot.configDir;
      env.LARKSUITE_CLI_DATA_DIR = join(snapshot.store, '..');
      env.LARKSUITE_CLI_NO_UPDATE_NOTIFIER = '1'; env.LARKSUITE_CLI_NO_SKILLS_NOTIFIER = '1';
      try {
        await (options.verify ?? verifyMachineLarkUser)({ env, profile: snapshot.app.name || snapshot.app.appId, signal: options.signal });
      } catch {
        throw new MachineLarkCredentialError('lark_machine_user_refresh_failed',
          '本机 lark-cli 用户登录刷新失败。请在宿主机检查 lark-cli auth status --verify --json；不要申请触发者授权。');
      }
      const live = machineSnapshot(env);
      if (live.configRaw !== snapshot.configRaw || live.store !== snapshot.store) throw new MachineLarkCredentialError(
        'lark_machine_user_login_changed', '本机 lark-cli 登录配置在刷新期间变化，请重试本次命令。');
      token = readMachineToken(live);
    }
    options.signal?.throwIfAborted();
    if (token.expiresAt! <= Date.now() + 60_000) throw loginRequired();
    return { appId: snapshot.app.appId, brand: snapshot.app.brand === 'lark' ? 'lark' as const : 'feishu' as const,
      credential: token.accessToken!, userOpenId: snapshot.user.userOpenId,
      userName: (snapshot.user.userName ?? '').replace(/[\x00-\x1f\x7f-\x9f]/g, '').trim().slice(0, 64) };
  } catch (error) {
    if (error instanceof MachineLarkCredentialError) throw error;
    throw unavailable();
  }
}
