import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from './config.js';
import { createCognitionServer } from './server.js';
import { DEFAULT_PORT, PLUGIN_ID, PLUGIN_VERSION } from './types.js';

interface PluginServiceApi {
  config?: {
    path?: string;
    get<T = unknown>(key?: string): T | undefined;
  };
}

interface PluginServiceCtx {
  pluginDir: string;
}

function resolveConfiguredPort(api?: PluginServiceApi): number {
  const fromConfig = api?.config?.get?.('port');
  if (typeof fromConfig === 'number' && Number.isInteger(fromConfig) && fromConfig >= 1 && fromConfig <= 65535) {
    return fromConfig;
  }
  const fromEnv = process.env.BOTMUX_COGNITION_PORT?.trim() || process.env.PORT?.trim();
  if (fromEnv && /^[1-9]\d{0,4}$/.test(fromEnv)) {
    const parsed = Number(fromEnv);
    if (parsed >= 1 && parsed <= 65535) return parsed;
  }
  return DEFAULT_PORT;
}

/**
 * Botmux plugin service definition entry (loaded via loadPluginServiceDefinition).
 * Declares a fixed TCP port required for host loopback callbacks (/observations, /card-actions).
 */
export default function defineService(api?: PluginServiceApi, ctx?: PluginServiceCtx) {
  const port = resolveConfiguredPort(api);
  const env: Record<string, string> = {};
  if (api?.config?.path) {
    env.BOTMUX_COGNITION_CONFIG = api.config.path;
  }
  return {
    mode: 'manual' as const,
    port,
    pm2: {
      script: './service/index.js',
      ...(ctx?.pluginDir ? { cwd: ctx.pluginDir } : {}),
      args: ['--serve'],
      env,
      autorestart: true,
      killTimeoutMs: 5000,
    },
    urls({ host, port: activePort }: { host: string; port?: number }) {
      const p = activePort ?? port;
      return {
        openUrl: `http://${host}:${p}/`,
        healthUrl: `http://${host}:${p}/health`,
      };
    },
  };
}

function parseConfigArg(argv: readonly string[]): string | undefined {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if ((arg === '--config' || arg === '-c') && argv[i + 1]) {
      return argv[i + 1];
    }
    if (arg.startsWith('--config=')) {
      return arg.slice('--config='.length);
    }
  }
  return undefined;
}

async function startStandalone(): Promise<void> {
  const configPath = parseConfigArg(process.argv.slice(2));
  const config = loadConfig({ configPath });
  const handle = await createCognitionServer({ config });
  const { host, port } = await handle.start();
  process.stdout.write(
    `${JSON.stringify({ event: 'started', pluginId: PLUGIN_ID, version: PLUGIN_VERSION, host, port })}\n`,
  );

  const shutdown = (signal: string) => {
    process.stdout.write(`${JSON.stringify({ event: 'stopping', signal })}\n`);
    void handle.stop().finally(() => process.exit(0));
  };
  process.once('SIGINT', () => shutdown('SIGINT'));
  process.once('SIGTERM', () => shutdown('SIGTERM'));
}

function isDirectExecution(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(resolve(entry)) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isDirectExecution()) {
  void startStandalone().catch((err: unknown) => {
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(`Failed to start ${PLUGIN_ID}: ${message}\n`);
    process.exit(1);
  });
}

export { createCognitionServer, loadConfig };
