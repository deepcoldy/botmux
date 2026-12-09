import { homedir, hostname } from 'node:os';
import { join } from 'node:path';
import {
  API_TOKEN_SCOPES,
  DEFAULT_API_TOKEN_SCOPES,
  apiTokenAuthSessionId,
  createApiToken,
  listApiTokens,
  resolveApiTokensPath,
  revokeApiToken,
  type ApiTokenBackend,
} from '../dashboard/api-tokens.js';
import {
  coordinationModeIsPrimary,
  initializeDurableCoordinationRuntime,
  type DurableCoordinationRuntime,
} from '../services/durable-coordination-runtime.js';
import { createDurableApiTokenStore, migrateLocalApiTokensIntoDurable } from '../services/durable-api-token-store.js';
import { createDurableDashboardSessionStore } from '../services/durable-dashboard-session.js';
import { callDashboard } from './dashboard-endpoint.js';
import { config } from '../config.js';

const USAGE = `用法：
  botmux token create --name <名称> [--scopes <scope,...>] [--ttl <1h..365d|never>] [--json]
  botmux token list [--json]
  botmux token revoke <token-id> [--json]

可用 scopes（逗号分隔，默认：${DEFAULT_API_TOKEN_SCOPES.join(',')}）：
  status:read    读取摘要、Bot 在线状态与群列表（GET /api/dashboard/v1/summary, /api/bots, /api/groups）
  sessions:read  读取会话列表、trigger-result 与 /events 只读事件流
  trigger        触发会话（POST /api/trigger，不含 actor/runAs/workingDir）并查询 trigger-result
  trigger:host   允许在 POST /api/trigger 中使用 actor / runAs / options.workingDir（高权限，按需授予）

说明：
  - 明文 token（bmx_...）仅在创建时输出一次，磁盘仅以 0600 权限保存 SHA-256 哈希。
  - 调用时使用 HTTP 头：Authorization: Bearer <token>（不支持 URL ?t= 传参）。
  - 沙箱/会话内子进程禁止创建、查看或吊销宿主 API Token。`;

export interface ApiTokenCommandDeps {
  tokensPath?: string;
  botmuxDir?: string;
  env?: NodeJS.ProcessEnv;
  backend?: ApiTokenBackend;
  publishRevocationIntent?: (tokenId: string) => Promise<void>;
  now?: () => number;
  stdout?: (line: string) => void;
  stderr?: (line: string) => void;
  notifyRevoked?: () => Promise<void>;
}

async function defaultNotifyRevoked(botmuxDir: string): Promise<void> {
  try {
    await callDashboard({
      configDir: botmuxDir,
      defaultPort: config.dashboard.port,
      path: '/__cli/sync-api-tokens',
      // Bound the FIRST recorded-port exchange explicitly: probeTimeoutMs below
      // covers rediscovery probes, while a peer that stalls headers/body must not
      // hang revoke after the durable write has already succeeded.
      requestTimeoutMs: 2000,
      probeTimeoutMs: 1500,
    });
  } catch {
    // Best-effort: dashboard may not be running, and on-disk revocation already applies immediately.
  }
}

function formatExpiry(expiresAt: number | null): string {
  if (expiresAt === null) return 'never';
  return new Date(expiresAt).toISOString();
}

export async function runApiTokenCommand(
  args: string[],
  deps: ApiTokenCommandDeps = {},
): Promise<number> {
  const out = deps.stdout ?? ((line: string) => console.log(line));
  const err = deps.stderr ?? ((line: string) => console.error(line));
  const botmuxDir = deps.botmuxDir ?? join(homedir(), '.botmux');
  const tokensPath = deps.tokensPath ?? resolveApiTokensPath(botmuxDir);

  if (args.length === 0 || args[0] === '--help' || args[0] === '-h' || args[0] === 'help') {
    out(USAGE);
    return 0;
  }

  const [sub, ...rest] = args;
  const jsonOutput = rest.includes('--json');
  const filtered = rest.filter(a => a !== '--json');

  const emitError = (message: string, code = 1): number => {
    if (jsonOutput) {
      out(JSON.stringify({ ok: false, error: message }));
    } else {
      err(`错误：${message}`);
    }
    return code;
  };

  let runtime: DurableCoordinationRuntime | undefined;
  let backend: ApiTokenBackend | undefined = deps.backend;
  let publishRevocationIntent = deps.publishRevocationIntent;

  const usePrimaryStore = !backend
    && (deps.env !== undefined || deps.tokensPath === undefined)
    && coordinationModeIsPrimary(deps.env ?? process.env);

  async function ensurePrimaryBackend(): Promise<boolean> {
    if (!usePrimaryStore || backend) return true;
    const initialized = await initializeDurableCoordinationRuntime(deps.env ?? process.env, {
      allowPrimary: true,
    });
    if (!initialized || initialized.mode !== 'primary') {
      await initialized?.close().catch(() => initialized.terminate());
      return false;
    }
    runtime = initialized;
    const cliOwnerId = `api-token-cli:${hostname()}:${process.pid}`;
    backend = createDurableApiTokenStore({
      store: runtime.store,
      ownerId: cliOwnerId,
      now: deps.now,
    });
    // Same idempotent local->durable import as the Dashboard startup path, so an
    // operator running the CLI on a host that still has the legacy local file
    // upgrades its tokens even before that replica's Dashboard restarts.
    try {
      const migration = await migrateLocalApiTokensIntoDurable({
        store: runtime.store,
        ownerId: `${cliOwnerId}:migration`,
        tokensPath,
        onWarn: message => err(`[token-migration] ${message}`),
      });
      if (migration.imported > 0) {
        err(`已将本机 .api-tokens.json 的 ${migration.imported} 个 token 迁移到集群存储（已存在 ${migration.existing}，失败 ${migration.failed}）`);
      }
    } catch (migrationError) {
      err(`本地 token 迁移未完成（不影响本次命令，可重试）：${migrationError instanceof Error ? migrationError.message : String(migrationError)}`);
    }
    if (!publishRevocationIntent) {
      const sessionStore = createDurableDashboardSessionStore({
        store: runtime.store,
        ownerId: cliOwnerId,
        now: deps.now,
      });
      publishRevocationIntent = async (tokenId: string) => {
        const outcome = await sessionStore.writeRevocation({
          authSessionId: apiTokenAuthSessionId(tokenId),
          reason: 'logout',
        });
        if (outcome.kind !== 'written') {
          throw new Error(`durable revocation intent write rejected (${outcome.kind})`);
        }
      };
    }
    return true;
  }

  try {
    if (sub === 'create') {
      let name = '';
      let scopes: string | undefined;
      let ttl: string | undefined;
      for (let i = 0; i < filtered.length; i++) {
        const arg = filtered[i];
        if (arg === '--name' || arg === '-n') {
          name = filtered[++i] ?? '';
        } else if (arg === '--scopes' || arg === '-s') {
          scopes = filtered[++i] ?? '';
        } else if (arg === '--ttl') {
          ttl = filtered[++i] ?? '';
        } else if (arg === '--help' || arg === '-h') {
          out(USAGE);
          return 0;
        } else {
          return emitError(`未知参数：${arg}`, 2);
        }
      }
      if (!name.trim()) {
        return emitError('必须通过 --name <名称> 指定 token 名称', 2);
      }
      if (!(await ensurePrimaryBackend())) {
        return emitError('BOTMUX_COORDINATION_MODE=primary 协调存储不可用', 1);
      }
      const created = backend
        ? await backend.create({ name, scopes, ttl })
        : createApiToken({
            name,
            scopes,
            ttl,
            tokensPath,
            now: deps.now,
          });
      if (jsonOutput) {
        out(JSON.stringify({ ok: true, token: created.token, record: created.record }, null, 2));
      } else {
        out(`✅ 已创建 API Token：${created.record.id}（${created.record.name}）`);
        out(`   Scopes : ${created.record.scopes.join(', ')}`);
        out(`   Expires: ${formatExpiry(created.record.expiresAt)}`);
        out('');
        out(`   Token  : ${created.token}`);
        out('');
        out('⚠️  请立即妥善保存以上明文 Token，后续无法再次查看。');
      }
      return 0;
    }

    if (sub === 'list' || sub === 'ls') {
      if (filtered.includes('--help') || filtered.includes('-h')) {
        out(USAGE);
        return 0;
      }
      if (filtered.length > 0) {
        return emitError(`未知参数：${filtered[0]}`, 2);
      }
      if (!(await ensurePrimaryBackend())) {
        return emitError('BOTMUX_COORDINATION_MODE=primary 协调存储不可用', 1);
      }
      const tokens = backend
        ? await backend.list()
        : listApiTokens({ tokensPath, now: deps.now });
      if (jsonOutput) {
        out(JSON.stringify({ ok: true, tokens, supportedScopes: [...API_TOKEN_SCOPES] }, null, 2));
        return 0;
      }
      if (tokens.length === 0) {
        out('当前没有已签发的 API Token。');
        return 0;
      }
      for (const t of tokens) {
        out(
          `${t.id}  [${t.status}]  name=${t.name}  scopes=${t.scopes.join(',')}  expires=${formatExpiry(t.expiresAt)}  hint=...${t.tokenHint}`,
        );
      }
      return 0;
    }

    if (sub === 'revoke' || sub === 'rm' || sub === 'delete') {
      if (filtered.includes('--help') || filtered.includes('-h')) {
        out(USAGE);
        return 0;
      }
      const id = filtered[0];
      if (!id || filtered.length !== 1) {
        return emitError('用法：botmux token revoke <token-id> [--json]', 2);
      }
      if (!(await ensurePrimaryBackend())) {
        return emitError('BOTMUX_COORDINATION_MODE=primary 协调存储不可用', 1);
      }
      const result = backend
        ? await backend.revoke(id)
        : revokeApiToken({ id, tokensPath, now: deps.now });
      if (!result.found) {
        return emitError(`未找到 API Token：${id}`, 1);
      }
      if (publishRevocationIntent) {
        try {
          await publishRevocationIntent(result.id);
        } catch (syncError: any) {
          return emitError(
            `API Token ${result.id} 已吊销，但跨副本撤销广播失败（可重试 revoke）：${syncError?.message ?? String(syncError)}`,
            1,
          );
        }
      }
      await (deps.notifyRevoked ? deps.notifyRevoked() : defaultNotifyRevoked(botmuxDir));
      if (jsonOutput) {
        out(JSON.stringify({ ok: true, ...result }, null, 2));
      } else if (result.alreadyRevoked) {
        out(`ℹ️  API Token ${result.id} 此前已吊销。`);
      } else {
        out(`✅ 已吊销 API Token：${result.id}`);
      }
      return 0;
    }

    return emitError(`未知子命令：${sub}（可用：create | list | revoke）`, 2);
  } catch (e: any) {
    return emitError(e?.message ?? String(e), 1);
  } finally {
    if (runtime) {
      await runtime.close().catch(() => runtime?.terminate());
    }
  }
}
