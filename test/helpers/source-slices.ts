/**
 * Compiled slices of the big source modules, computed once per source content.
 *
 * The function harnesses run real closures out of worker.ts / worker-pool.ts /
 * daemon.ts: parse the module, pick a declaration, transpile it. Parsing takes
 * 0.2-0.3s of CPU, loading the compiler about as much again, and every slice
 * runs a transpile of its own — which hundreds of test processes, and within
 * them every single test case, used to repeat for the same few functions.
 *
 * A slice depends on nothing but the module text and the slice's own key, so it
 * is remembered in this process and, inside a Bun-leg run, in the run-private
 * directory scripts/run-bun-tests.mjs creates and removes with the run. Only the
 * emitted text is shared: every load still evaluates it against its own scope.
 */
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import type ts from 'typescript';

const requireFromHere = createRequire(import.meta.url);
let compiler: typeof ts | undefined;

/** The compiler API, loaded on the first slice nobody has compiled yet. */
export function typescript(): typeof ts {
  return (compiler ??= requireFromHere('typescript') as typeof ts);
}

export interface SourceModule {
  readonly path: string;
  readonly text: string;
  /** Parsed on first use, with parent links. */
  readonly ast: ts.SourceFile;
}

interface LoadedModule extends SourceModule {
  readonly digest: string;
  readonly slices: Map<string, string>;
}

const modules = new Map<string, LoadedModule>();

function load(path: string): LoadedModule {
  let loaded = modules.get(path);
  if (!loaded) {
    const text = readFileSync(path, 'utf8');
    let ast: ts.SourceFile | undefined;
    loaded = {
      path,
      text,
      digest: createHash('sha256').update(text).digest('hex'),
      slices: new Map(),
      get ast() {
        const api = typescript();
        return (ast ??= api.createSourceFile(path, text, api.ScriptTarget.Latest, true, api.ScriptKind.TS));
      },
    };
    modules.set(path, loaded);
  }
  return loaded;
}

/** The module's text and AST. Read once per process: src does not change under a run. */
export function sourceModule(path: string): SourceModule {
  return load(path);
}

/**
 * The JavaScript `compile` produces for `key` of the module at `path`.
 *
 * `key` must name everything the output depends on besides the module text. A
 * throwing `compile` (missing function) is never remembered.
 */
export function compiledSlice(path: string, key: string, compile: (module: SourceModule) => string): string {
  const module = load(path);
  const known = module.slices.get(key);
  if (known !== undefined) return known;

  const shared = process.env.BOTMUX_TEST_SLICE_CACHE_DIR;
  const file = shared
    ? join(shared, createHash('sha256').update(`${path}\0${module.digest}\0${key}`).digest('hex'))
    : undefined;
  let code = file ? readShared(file) : undefined;
  if (code === undefined) {
    code = compile(module);
    if (file) publish(shared!, file, code);
  }
  module.slices.set(key, code);
  return code;
}

// The entry carries its own digest: a torn or foreign file is a miss, not code to run.
function readShared(file: string): string | undefined {
  try {
    const entry = readFileSync(file, 'utf8');
    const code = entry.slice(65);
    return entry[64] === '\n' && entry.slice(0, 64) === createHash('sha256').update(code).digest('hex') ? code : undefined;
  } catch {
    return undefined;
  }
}

function publish(directory: string, file: string, code: string): void {
  try {
    mkdirSync(directory, { recursive: true });
    const draft = `${file}.${randomUUID()}`;
    writeFileSync(draft, `${createHash('sha256').update(code).digest('hex')}\n${code}`);
    renameSync(draft, file);
  } catch { /* the next process compiles it again */ }
}
