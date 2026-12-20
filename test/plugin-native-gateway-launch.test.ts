import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  NATIVE_GATEWAY_CORE_LAUNCH_ENV,
  NATIVE_GATEWAY_PROTOCOL_VERSION,
} from '../src/core/native-gateway-contract.js';
import { resolveNativeGatewayCoreLaunch } from '../src/core/plugins/native-gateway-launch.js';
import { pluginRuntimeDir } from '../src/core/plugins/paths.js';
import { collectPluginCliCommands, loadPluginServiceDefinition } from '../src/core/plugins/runtime.js';
import { resolvePluginServiceSpec, serviceUrls } from '../src/core/plugins/service-manager.js';
import type { InstalledPluginRecord } from '../src/core/plugins/types.js';
import { upsertInstalledPlugin } from '../src/services/plugin-registry-store.js';
import { externalParentEnv } from '../src/core/external-member-env.js';
import { isBunRuntime } from './helpers/ts-runner.js';

const REAL_ARGV1 = process.argv[1];
const BUN_CORE_BOUNDARY_ARGS = ['--no-env-file', `--config=${process.platform === 'win32' ? 'NUL' : '/dev/null'}`];
const coreEntryArgs = (entry: string) => isBunRuntime() ? [...BUN_CORE_BOUNDARY_ARGS, entry] : [entry];
let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'plugin-native-launch-'));
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
});

afterEach(() => {
  process.argv[1] = REAL_ARGV1;
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

function recordFor(id: string, options: { nativeGateway?: boolean; cli?: boolean } = {}): InstalledPluginRecord {
  const now = new Date().toISOString();
  return {
    id,
    packageName: `botmux-plugin-${id}`,
    version: '1.0.0',
    source: { type: 'local', spec: join(home, 'source', id) },
    manifest: {
      schemaVersion: 1,
      id,
      service: {
        mode: 'auto',
        ...(options.nativeGateway ? { nativeGateway: 1 } : {}),
      },
    },
    contributions: {
      service: { entry: 'service/index.js', mode: 'auto' },
      ...(options.cli ? {
        cli: {
          entry: 'cli/index.js',
          commandsPath: 'cli/commands.json',
          commands: [{ name: 'inspect' }],
        },
      } : {}),
    },
    installedAt: now,
    updatedAt: now,
  } as InstalledPluginRecord;
}

function writeService(record: InstalledPluginRecord): void {
  const runtimeDir = pluginRuntimeDir(record.id);
  mkdirSync(join(runtimeDir, 'service'), { recursive: true });
  writeFileSync(join(runtimeDir, 'service', 'server.js'), 'setInterval(() => {}, 60000);\n');
  writeFileSync(join(runtimeDir, 'service', 'index.js'), `export default (api) => ({
    mode: 'auto',
    pm2: {
      script: './service/server.js',
      args: [JSON.stringify(api.nativeGateway ?? null)],
      env: {
        CUSTOM_VAR: 'keep-me',
        ${JSON.stringify(NATIVE_GATEWAY_CORE_LAUNCH_ENV)}: 'forged-by-plugin',
      },
    },
  });\n`);
}

describe('native gateway host core launch', () => {
  it('uses resolveEntrySpawn against the package dist for a compiled Node host', () => {
    const root = join(home, 'package');
    const moduleUrl = pathToFileURL(join(root, 'dist', 'core', 'plugins', 'native-gateway-launch.js')).href;

    expect(resolveNativeGatewayCoreLaunch(moduleUrl)).toEqual({
      schemaVersion: 1,
      command: process.execPath,
      args: coreEntryArgs(join(root, 'dist', 'index-core-only.js')),
    });
  });

  it('re-executes the current standalone binary with the hidden core-only entry', () => {
    process.argv[1] = '/$bunfs/root/cli.js';

    expect(resolveNativeGatewayCoreLaunch()).toEqual({
      schemaVersion: 1,
      command: process.execPath,
      args: coreEntryArgs('__core-only'),
    });
  });

  it('targets the real source core entry with the loader required by this runtime', () => {
    const launch = resolveNativeGatewayCoreLaunch();
    const script = launch.args.at(-1)!;
    const repoRoot = fileURLToPath(new URL('..', import.meta.url));
    const sourceEntry = join(repoRoot, 'src', 'index-core-only.ts');

    expect(launch.schemaVersion).toBe(1);
    expect(launch.command).toBe(process.execPath);
    expect(script).toBe(sourceEntry);
    expect(existsSync(script)).toBe(true);
    if (isBunRuntime()) {
      expect(launch.args).toEqual(coreEntryArgs(script));
    } else {
      expect(launch.args).toEqual(['--import', createRequire(import.meta.url).resolve('tsx'), script]);
    }
  });

  it('exposes the same narrow API to service and CLI only for an opted-in manifest', async () => {
    for (const nativeGateway of [true, false]) {
      const id = nativeGateway ? 'native-api' : 'plain-api';
      const record = recordFor(id, { nativeGateway, cli: true });
      writeService(record);
      mkdirSync(join(pluginRuntimeDir(id), 'cli'), { recursive: true });
      writeFileSync(join(pluginRuntimeDir(id), 'cli', 'index.js'), `export default {
        inspect: { run: (_ctx, api) => JSON.stringify(api.nativeGateway ?? null) },
      };\n`);
      upsertInstalledPlugin(record);

      const definition = (await loadPluginServiceDefinition(record))!;
      const serviceApi = JSON.parse(definition.pm2.args![0]);
      const [command] = await collectPluginCliCommands([id]);
      const cliApi = JSON.parse(await command.run({
        runtime: 'cli',
        pluginId: id,
        pluginDir: pluginRuntimeDir(id),
        packageName: record.packageName,
        version: record.version,
        manifest: record.manifest,
        args: [],
      }) as string);
      const expected = nativeGateway ? {
        protocolVersion: NATIVE_GATEWAY_PROTOCOL_VERSION,
        coreLaunch: resolveNativeGatewayCoreLaunch(),
      } : null;
      expect(serviceApi).toEqual(expected);
      expect(cliApi).toEqual(expected);
    }
  });

  it('freezes internal launch env after pm2 configuration without exposing it to urls or adding credentials', async () => {
    const record = recordFor('native-env', { nativeGateway: true });
    writeService(record);
    const definition = (await loadPluginServiceDefinition(record))!;
    definition.urls = ({ env }) => ({
      healthUrl: env[NATIVE_GATEWAY_CORE_LAUNCH_ENV] === undefined ? 'descriptor-hidden' : 'descriptor-leaked',
    });

    const spec = resolvePluginServiceSpec(record, definition);
    const descriptor = JSON.parse(spec.external.env[NATIVE_GATEWAY_CORE_LAUNCH_ENV]);
    expect(descriptor).toEqual(resolveNativeGatewayCoreLaunch());
    expect(Object.keys(descriptor).sort()).toEqual(['args', 'command', 'schemaVersion']);
    expect(spec.external.env[NATIVE_GATEWAY_CORE_LAUNCH_ENV]).not.toBe('forged-by-plugin');
    expect(spec.external.env.CUSTOM_VAR).toBe('keep-me');
    expect(spec.external.env).not.toHaveProperty('BOTMUX_NATIVE_GATEWAY_CORE_CREDENTIAL');
    expect(serviceUrls(record, definition).healthUrl).toBe('descriptor-hidden');

    // Match the supervisor's final merge order: even an inherited forgery is
    // below the host-owned spec env.
    const childEnv = {
      ...externalParentEnv({
        PATH: process.env.PATH,
        [NATIVE_GATEWAY_CORE_LAUNCH_ENV]: 'forged-by-parent',
      }, spec.external.envInheritance),
      ...spec.external.env,
    };
    expect(JSON.parse(childEnv[NATIVE_GATEWAY_CORE_LAUNCH_ENV]!)).toEqual(resolveNativeGatewayCoreLaunch());
  });

  it('leaves a non-native service env and config fingerprint behavior untouched', async () => {
    const record = recordFor('plain-env');
    writeService(record);
    const definition = (await loadPluginServiceDefinition(record))!;
    const first = resolvePluginServiceSpec(record, definition);
    const second = resolvePluginServiceSpec(record, definition);

    expect(first.external.env[NATIVE_GATEWAY_CORE_LAUNCH_ENV]).toBe('forged-by-plugin');
    expect(first.external.configHash).toBe(second.external.configHash);
    expect(first.external.env).toEqual(second.external.env);
  });
});
