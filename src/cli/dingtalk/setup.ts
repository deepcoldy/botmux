import { createHash } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { realpathSync, statSync } from 'node:fs';
import { ALL_CLI_IDS } from '../../adapters/cli/registry.js';
import { dingtalkConfigPath, dingtalkRoot, ensureDingtalkPrivateDirectory, readDingtalkPrivateText } from '../../im/dingtalk/config/discovery.js';
import { commitDingtalkConfiguration } from '../../im/dingtalk/config/store.js';
import { withDingtalkInstanceLock } from '../../im/dingtalk/config/instance-lock.js';
import { listDingtalkFleetConnections } from '../../im/dingtalk/config/fleet-members.js';
import { parseDingtalkRuntimeConfig } from '../../im/dingtalk/contract/runtime-config.js';
import { withFileLock } from '../../utils/file-lock.js';
import { runDingtalkIdentityChallenge } from '../../im/dingtalk/protocol/identity-challenge.js';
import { createDingtalkPrompter, type DingtalkPrompter } from './prompter.js';
import { dingtalkCliFailure } from './errors.js';

function registeredPorts(root: string): Set<number> {
  try {
    const ports = new Set<number>();
    for (const connection of listDingtalkFleetConnections(root)) {
      if (connection.config.presence === 'missing') continue; // Aborted pairing draft.
      if (connection.config.presence !== 'present') throw new Error();
      ports.add(parseDingtalkRuntimeConfig(JSON.parse(connection.config.text)).managedCore.port);
    }
    return ports;
  } catch { throw new Error('dingtalk_setup_registry_unavailable'); }
}

export async function runDingtalkSetup(options: {
  interactive?: boolean;
  root?: string;
  signal?: AbortSignal;
  prompter?: DingtalkPrompter;
  challenge?: typeof runDingtalkIdentityChallenge;
} = {}): Promise<number> {
  if (!(options.interactive ?? (process.stdin.isTTY && process.stdout.isTTY))) {
    console.error('钉钉 setup 需要交互终端。'); return 2;
  }
  const p = options.prompter ?? createDingtalkPrompter();
  const root = options.root ?? dingtalkRoot();
  let secret = '';
  try {
    const ask = async (label: string, settings?: Parameters<DingtalkPrompter['ask']>[1]) => {
      if (options.signal?.aborted) throw new Error('cancelled');
      const prompt = p.ask(label, { ...settings, signal: options.signal });
      const answer = await (options.signal ? new Promise<string | null>((resolvePrompt, rejectPrompt) => {
        const onAbort = () => resolvePrompt(null);
        options.signal!.addEventListener('abort', onAbort, { once: true });
        prompt.then(
          value => { options.signal!.removeEventListener('abort', onAbort); resolvePrompt(value); },
          error => { options.signal!.removeEventListener('abort', onAbort); rejectPrompt(error); },
        );
      }) : prompt);
      if (answer === null || options.signal?.aborted) throw new Error('cancelled');
      return answer;
    };
    p.write('先在钉钉开发者后台创建企业内部应用机器人、启用 Stream 并发布。本向导不自动创建平台应用。');
    const clientId = (await ask('Client ID')).trim();
    if (!clientId || /[\s\u0000-\u001f]/.test(clientId)) throw new Error('invalid');
    const file = dingtalkConfigPath(clientId, root);
    if (readDingtalkPrivateText(file, root) !== undefined) throw new Error('already_configured');
    secret = await ask('Client Secret（不回显）', { hidden: true });
    const displayName = (await ask('本地名称', { defaultValue: 'DingTalk' })).trim();
    const cli = (await ask(`CLI (${ALL_CLI_IDS.join(', ')})`, { defaultValue: 'codex' })).trim();
    if (!(ALL_CLI_IDS as readonly string[]).includes(cli)) throw new Error('invalid');
    const workingDirectory = realpathSync(resolve(await ask('项目目录', { defaultValue: process.cwd() })));
    if (!statSync(workingDirectory).isDirectory()) throw new Error('invalid');
    const backend = (await ask('会话后端 pty/tmux', { defaultValue: 'pty' })).trim();
    if (backend !== 'pty' && backend !== 'tmux') throw new Error('invalid');
    const model = (await ask('模型（留空使用 CLI 默认）')).trim();
    const ports = registeredPorts(root);
    let suggestedPort = 19130;
    while (ports.has(suggestedPort) && suggestedPort <= 65535) suggestedPort++;
    if (suggestedPort > 65535) throw new Error('dingtalk_setup_port_conflict');
    const port = Number(await ask('专用 core 端口（已跳过登记端口；启动时检查实际占用）', { defaultValue: String(suggestedPort) }));
    if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('invalid');
    if (ports.has(port)) throw new Error('dingtalk_setup_port_conflict');
    if ((await ask('确认配对并将发送挑战码的账号设为管理员？输入 yes 继续', { defaultValue: 'no' })).trim() !== 'yes') {
      p.write('已取消，未写入配置。'); return 0;
    }
    ensureDingtalkPrivateDirectory(root);
    const botRoot = dirname(file);
    ensureDingtalkPrivateDirectory(botRoot, root);
    await withDingtalkInstanceLock(botRoot, async () => {
      if (readDingtalkPrivateText(file, root) !== undefined) throw new Error('already_configured');
      const identity = await (options.challenge ?? runDingtalkIdentityChallenge)({
        clientId, secret: () => secret, signal: options.signal,
        onChallenge: code => p.write(`使用预期管理员账号单聊该机器人，发送完整验证码：${code}`),
      });
      // Pairing does not hold the registry lock. Serialize the final port
      // recheck + publication against other setup writers after the wait.
      await withFileLock(join(root, 'configuration'), async () => {
        if (options.signal?.aborted) throw new Error('cancelled');
        if (readDingtalkPrivateText(file, root) !== undefined) throw new Error('already_configured');
        if (registeredPorts(root).has(port)) throw new Error('dingtalk_setup_port_conflict');
        await commitDingtalkConfiguration({
          file, root, expectedRaw: undefined, secret,
          value: {
            version: 1, clientId, robotCode: identity.robotCode, corpId: identity.corpId,
            allowedUsers: [identity.staffId], admins: [identity.staffId], groupSessionMode: 'per_user', displayName,
            secretEnv: 'DINGTALK_SETUP_SECRET',
            managedCore: {
              botId: `local_dingtalk_${createHash('sha256').update(clientId).digest('hex').slice(0, 16)}`,
              cli, backend, workingDirectory, stateDir: join(botRoot, 'core-data'), port,
              ...(model ? { model } : {}),
            },
          },
        });
      });
    });
    p.write(`配置已保存（尚未启动）：${file}`);
    const shellFile = `'${file.replace(/'/g, "'\\''")}'`;
    p.write(`下一步：botmux dingtalk start --config ${shellFile}。若 fleet 尚未运行，先在宿主执行 botmux start。`);
    return 0;
  } catch (error) {
    const failure = dingtalkCliFailure(error);
    p.write(failure.message);
    return failure.exitCode;
  } finally { secret = ''; }
}
