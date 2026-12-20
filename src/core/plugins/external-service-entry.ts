import Module, { createRequire } from 'node:module';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, extname, join, resolve } from 'node:path';
import { runInThisContext } from 'node:vm';
import { loadBunCompatibleDotenv } from './dotenv-compat.js';

export const AOT_EXTERNAL_SERVICE_SUBCOMMAND = '__external-service';
const activeGraphs: unknown[] = [];

function isEsmEntry(path: string): boolean {
  const extension = extname(path);
  if (extension === '.mjs' || extension === '.mts') return true;
  if (extension === '.cjs' || extension === '.cts') return false;
  let directory = dirname(path);
  for (;;) {
    const manifest = join(directory, 'package.json');
    if (existsSync(manifest)) {
      try { return JSON.parse(readFileSync(manifest, 'utf8')).type === 'module'; }
      catch { return false; }
    }
    const parent = dirname(directory);
    if (parent === directory) return false;
    directory = parent;
  }
}

function runCommonJsMain(path: string): void {
  const mainModule = new Module(path);
  mainModule.filename = path;
  mainModule.id = '.';
  mainModule.paths = (Module as unknown as { _nodeModulePaths: (path: string) => string[] })
    ._nodeModulePaths(dirname(path));
  process.mainModule = mainModule;
  const require = createRequire(path);
  Object.defineProperty(require, 'main', { configurable: true, writable: true, value: mainModule });
  if (require.cache) require.cache[path] = mainModule;
  const source = readFileSync(path, 'utf8').replace(/^\uFEFF/, '').replace(/^#!.*(?:\r?\n|$)/, '');
  const wrapped = runInThisContext(Module.wrap(source), { filename: path });
  if (typeof wrapped !== 'function') throw new Error('plugin_external_entry_commonjs_wrapper_failed');
  wrapped.call(mainModule.exports, mainModule.exports, require, mainModule, path, dirname(path));
  mainModule.loaded = true;
}

async function importEsmMain(path: string): Promise<void> {
  const Graph = (globalThis as { Bun?: { ModuleGraph?: new () => {
    import: (specifier: string) => Promise<unknown>;
  } } }).Bun?.ModuleGraph;
  if (!Graph) throw new Error('plugin_external_entry_module_graph_unavailable');
  const graph = new Graph();
  activeGraphs.push(graph);
  // The first graph import is its main module, so import.meta.main is true.
  // Keep the graph alive for the service lifetime; its resources follow the
  // external entry rather than Botmux's compiled launcher.
  await graph.import(path);
}

/** Execute an installed plugin entry as the main module in an AOT executable. */
export async function runAotExternalServiceEntry(args: readonly string[]): Promise<void> {
  const dotenv = args[0] === '--dotenv';
  const noDotenv = args[0] === '--no-dotenv';
  if (!dotenv && !noDotenv) throw new Error('plugin_external_entry_dotenv_policy_required');
  const script = args[1];
  if (!script) throw new Error('plugin_external_entry_script_required');
  const main = resolve(script);
  if (dotenv) loadBunCompatibleDotenv(process.cwd());
  delete process.env.BUN_BE_BUN;
  process.argv = [process.execPath, main, ...args.slice(2)];
  if (isEsmEntry(main) || ['.ts', '.tsx', '.cts', '.mts', '.jsx'].includes(extname(main))) {
    await importEsmMain(main);
    return;
  }
  runCommonJsMain(main);
}
