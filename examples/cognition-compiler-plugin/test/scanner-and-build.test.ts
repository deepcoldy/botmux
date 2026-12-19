import { describe, expect, it } from 'bun:test';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { scanPluginContributions } from '../../../src/core/plugins/convention-scanner.js';
import { installLocalPlugin } from '../../../src/core/plugins/install.js';
import { parsePluginPackageManifest } from '../../../src/core/plugins/manifest.js';
import { collectPluginCliCommands, loadPluginServiceDefinition } from '../../../src/core/plugins/runtime.js';
import { resolvePluginServiceSpec, serviceUrls } from '../../../src/core/plugins/service-manager.js';

const pluginRoot = resolve(fileURLToPath(new URL('..', import.meta.url)));

describe('Botmux convention-scanner and plugin build integration', () => {
  it('builds dist/ and passes parsePluginPackageManifest, scanPluginContributions, installLocalPlugin, and resolvePluginServiceSpec with 0 errors', async () => {
    execFileSync(process.execPath, [join(pluginRoot, 'build.mjs')], {
      stdio: 'pipe',
      shell: false,
    });

    const pkgRaw = JSON.parse(readFileSync(join(pluginRoot, 'package.json'), 'utf8'));
    const pkg = parsePluginPackageManifest(pkgRaw);
    expect(pkg.keywords).toContain('botmux-plugin');
    expect(pkg.botmux.id).toBe('cognition-compiler');
    expect(pkg.botmux.service?.mode).toBe('manual');

    const distDir = join(pluginRoot, 'dist');
    // Stock build must NOT emit cognition-telemetry/ into dist/ for 3.79.0 compatibility.
    expect(existsSync(join(distDir, 'cognition-telemetry'))).toBe(false);

    const scanned = scanPluginContributions(distDir, pkg.botmux);
    expect(scanned).toBeDefined();
    expect(scanned?.service).toEqual({ entry: 'service/index.js', mode: 'manual' });
    expect(scanned?.observations).toEqual({
      schemaVersion: 1,
      endpoint: '/observations',
      sources: ['im.message', 'vc.meeting', 'schedule.run', 'trigger.result'],
      includeTextPreview: false,
      maxBatchSize: 16,
    });
    expect(scanned?.cardActions).toEqual({
      schemaVersion: 1,
      endpoint: '/card-actions',
      microFeedback: true,
    });
    expect(scanned?.cli?.commands.map((c) => c.name)).toEqual([
      'cognition-compiler',
      'cognition-compiler:status',
      'cognition-compiler:compile',
      'cognition-compiler:lint',
      'cognition-compiler:loops',
      'cognition-compiler:eval',
      'cognition-compiler:export-trace',
      'cognition-compiler:import-trace',
    ]);

    // Install into the test-fenced HOME and verify service definition + fixed port + token isolation.
    const installed = installLocalPlugin(pluginRoot);
    expect(installed.record.id).toBe('cognition-compiler');

    const definition = await loadPluginServiceDefinition(installed.record);
    expect(definition).toBeDefined();
    expect(definition?.port).toBe(18792);
    expect(definition?.mode).toBe('manual');

    const urls = serviceUrls(installed.record, definition!);
    expect(urls.port).toBe(18792);
    expect(urls.healthUrl).toContain('/health');

    const spec = resolvePluginServiceSpec(installed.record, definition!);
    expect(spec.external.env.BOTMUX_PLUGIN_OBSERVATIONS_TOKEN).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(spec.external.env.BOTMUX_PLUGIN_CARD_ACTION_TOKEN).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(spec.external.env.PORT).toBe('18792');

    // Verify CLI command registration resolves cleanly.
    const cmds = await collectPluginCliCommands(['cognition-compiler']);
    expect(cmds.length).toBe(8);
  });

  it('starts dist/service/index.js directly under node with --config and answers /health', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'cog-node-'));
    const cfgPath = join(tmp, 'config.json');
    const port = 28000 + Math.floor(Math.random() * 10000);
    writeFileSync(cfgPath, JSON.stringify({
      host: '127.0.0.1',
      port,
      stateDir: join(tmp, 'state'),
    }));

    const child = spawn('node', [join(pluginRoot, 'dist', 'service', 'index.js'), '--config', cfgPath], {
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: false,
    });
    try {
      await new Promise<void>((resolveReady, rejectReady) => {
        const timer = setTimeout(() => rejectReady(new Error('timeout waiting for node service startup')), 8000);
        let buf = '';
        child.stdout.on('data', (chunk: Buffer) => {
          buf += chunk.toString('utf8');
          if (buf.includes('"event":"started"')) {
            clearTimeout(timer);
            resolveReady();
          }
        });
        child.stderr.on('data', (chunk: Buffer) => {
          buf += chunk.toString('utf8');
        });
        child.once('exit', (code) => {
          clearTimeout(timer);
          rejectReady(new Error(`service exited early (${code}): ${buf}`));
        });
      });

      const res = await fetch(`http://127.0.0.1:${port}/health`);
      expect(res.status).toBe(200);
      const data = await res.json() as { ok: boolean; pluginId: string };
      expect(data.ok).toBe(true);
      expect(data.pluginId).toBe('cognition-compiler');

      // Also verify dist/cli/index.js executes cleanly under node.
      const cliOut = execFileSync('node', [join(pluginRoot, 'dist', 'cli', 'index.js'), 'status', '--config', cfgPath], {
        encoding: 'utf8',
        shell: false,
      });
      const cliJson = JSON.parse(cliOut) as { pluginId: string; trustLevel: string };
      expect(cliJson.pluginId).toBe('cognition-compiler');
      expect(cliJson.trustLevel).toBe('L0');
    } finally {
      child.kill('SIGTERM');
      await new Promise<void>((r) => child.once('exit', () => r()));
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
