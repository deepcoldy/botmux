import './require-fenced-data-dir.js';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { registerHooks, syncBuiltinESMExports } from 'node:module';
import * as net from 'node:net';
import * as childProcess from 'node:child_process';
import ts from 'typescript';
import { CONFIG_BAD, configJson } from './execution-capacity-config-cases.js';

type Event = Record<string, string | number | boolean | null>;
const events: Event[] = [];
const monitors: Array<{ file: string; functions: string[]; upstreamSHA256: string; instrumentedSHA256: string }> = [];
const mode = process.argv[3] || 'armed';
const entry = process.argv[2];
const PORT = Symbol.for('botmux.test.config.startup.native.port');
const hash = (source: string) => createHash('sha256').update(source).digest('hex');
const observe = (kind: string, extra: Event = {}) => { events.push({ kind, pid: process.pid, ...extra }); };
observe('bootstrap', { entry, mode });
process.on('exit', code => {
  console.log('CONFIG_STARTUP_NATIVE ' + configJson({ pid: process.pid, entry, mode, code, events, monitors }));
});

// Nonshipping observers at the EXISTING real capability/init/restore/spawn
// declarations. They do not replace global config, policy or startup logic.
// SQLite preflight is the carrier-free/unarmed safe stop; unsafe paths are
// tripwires before any worker/service effect. Missing declarations are setup
// failures, not capacity assertion failures. The transformed native inputs are retained if requested.
const targets: Array<{ suffix: string; functions: Record<string, string> }> = [
  { suffix: '/src/services/session-store.ts', functions: { assertSqliteSupported: 'sqlite-preflight' } },
  { suffix: '/src/core/worker-pool.ts', functions: { initWorkerPool: 'worker-init' } },
  { suffix: '/src/core/session-manager.ts', functions: { restoreActiveSessions: 'restore' } },
  { suffix: '/src/core/self-spawn.ts', functions: { spawnWorker: 'spawn' } },
];
(globalThis as unknown as Record<symbol, (kind: string) => void>)[PORT] = kind => {
  observe(kind);
  if (kind === 'sqlite-preflight') {
    console.log('CONFIG_SQLITE_PREFLIGHT_PORT_REACHED');
    process.exit(0);
  }
  throw new Error(`CONFIG_UNEXPECTED_${kind.toUpperCase()}`);
};
registerHooks({
  load(url, context, nextLoad) {
    const result = nextLoad(url, context);
    const target = targets.find(row => new URL(url).pathname.endsWith(row.suffix));
    if (!target) return result;
    const source = typeof result.source === 'string' ? result.source : Buffer.from(result.source as Uint8Array).toString('utf8');
    const parsed = ts.createSourceFile(url, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    const positions: Array<{ at: number; insert: string }> = [];
    const names: string[] = [];
    const wanted = target.functions as Record<string, string>;
    function scan(node: ts.Node) {
      if (ts.isFunctionDeclaration(node) && node.name && node.body && Object.hasOwn(wanted, node.name.text)) {
        names.push(node.name.text);
        positions.push({ at: node.body.getStart(parsed) + 1,
          insert: `\n;globalThis[Symbol.for('botmux.test.config.startup.native.port')]?.(${JSON.stringify(wanted[node.name.text])});\n` });
      }
      ts.forEachChild(node, scan);
    }
    scan(parsed);
    if (Object.keys(wanted).some(name => names.filter(found => found === name).length !== 1)) {
      throw new Error(`CONFIG_MONITOR_SETUP: missing or duplicate existing declaration in ${target.suffix}`);
    }
    let instrumented = source;
    for (const change of positions.sort((a, b) => b.at - a.at)) instrumented = instrumented.slice(0, change.at) + change.insert + instrumented.slice(change.at);
    const metadata = { file: fileURLToPath(url), functions: names, upstreamSHA256: hash(source), instrumentedSHA256: hash(instrumented) };
    monitors.push(metadata);
    const dir = process.env.BOTMUX_CONFIG_MONITOR_DIR;
    if (dir) {
      mkdirSync(dir, { recursive: true });
      const name = target.suffix.split('/').pop()!;
      writeFileSync(join(dir, name + '.upstream.txt'), source);
      writeFileSync(join(dir, name + '.instrumented.txt'), instrumented);
    }
    return { ...result, source: instrumented };
  },
});

// A test never authorizes an outbound connection, OS process or listener. These
// are independent fail-closed safety ports, not substitute startup outputs.
(net.Socket.prototype as unknown as { connect: (...args: unknown[]) => unknown }).connect = function () {
  observe('unexpected-network'); throw new Error('CONFIG_UNEXPECTED_NETWORK');
};
(net.Server.prototype as unknown as { listen: (...args: unknown[]) => unknown }).listen = function () {
  observe('unexpected-listen'); throw new Error('CONFIG_UNEXPECTED_LISTEN');
};
const cjsChild = (await import('node:module')).createRequire(import.meta.url)('node:child_process') as typeof childProcess;
for (const name of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork'] as const) {
  (cjsChild as unknown as Record<string, unknown>)[name] = () => {
    observe('unexpected-subprocess', { method: name }); throw new Error('CONFIG_UNEXPECTED_SUBPROCESS');
  };
}
syncBuiltinESMExports();

try {
  // Additional native case: load the actual daemon graph BEFORE priming the
  // cache, so module-load time cannot silently consume the two-second window.
  if (entry === 'direct-preloaded-warm') await import('../../src/daemon.js');
  let warmReadStartedAt: number | undefined;
  if (entry === 'direct-warm' || entry === 'direct-preloaded-warm') {
    const { readGlobalConfig, invalidateGlobalConfigCache } = await import('../../src/global-config.js');
    if (entry === 'direct-preloaded-warm') invalidateGlobalConfigCache();
    warmReadStartedAt = Date.now();
    const warm = readGlobalConfig();
    observe('warmed-valid', { totalPerBot: Number(warm.executionConcurrency?.totalPerBot) });
    writeFileSync(process.env.BOTMUX_GLOBAL_CONFIG_FILE!, JSON.stringify({ executionConcurrency: CONFIG_BAD }));
    observe('candidate-replaced-invalid');
  }
  if (mode === 'armed') {
    const { __testOnly_setExecutionCapacityStartupObserver } = await import('../../src/core/execution-capacity-startup-observer.js');
    __testOnly_setExecutionCapacityStartupObserver(metadata => {
      if (Object.values(metadata).some(value => value !== null && !['string', 'number', 'boolean'].includes(typeof value))) {
        throw new Error('CONFIG_MONITOR_SETUP: carrier must emit only primitive metadata');
      }
      observe('valid-startup-seam', metadata);
      console.log('CONFIG_CONTROLLED_VALID_STARTUP_SEAM');
      process.exit(0);
    });
  }
  if (entry === 'index-daemon') await import('../../src/index-daemon.js');
  else if (entry === 'core-only') await import('../../src/index-core-only.js');
  else if (entry === 'direct' || entry === 'direct-warm' || entry === 'direct-preloaded-warm') {
    const { startDaemon } = await import('../../src/daemon.js');
    if (entry === 'direct-preloaded-warm') observe('cache-window-before-call', { elapsedMs: Date.now() - warmReadStartedAt! });
    await startDaemon(0);
  } else throw new Error('CONFIG_MONITOR_SETUP: unknown real startup entry');
} catch (error) {
  console.error(`[config-direct-fatal] ${error instanceof Error ? error.message : error}`);
  process.exitCode = 1;
}
