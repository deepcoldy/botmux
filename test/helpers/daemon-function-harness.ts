import { join } from 'node:path';
import type ts from 'typescript';
import { compiledSlice, typescript } from './source-slices.js';

function daemonSourcePath(): string {
  return join(process.cwd(), 'src/daemon.ts');
}

function transpiledDaemonFunction(
  name: string,
  until?: { needle: string; returnSource: string },
): string {
  return compiledSlice(daemonSourcePath(), `function:${JSON.stringify([name, until?.needle, until?.returnSource])}`,
    module => compileDaemonFunction(name, until, module.ast));
}

function compileDaemonFunction(
  name: string,
  until: { needle: string; returnSource: string } | undefined,
  source: ts.SourceFile,
): string {
  const ts = typescript();
  const declaration = source.statements.find((statement): statement is ts.FunctionDeclaration =>
    ts.isFunctionDeclaration(statement) && statement.name?.text === name);
  if (!declaration) throw new Error(`Missing daemon function: ${name}`);
  let code = ts.createPrinter().printNode(ts.EmitHint.Unspecified, declaration, source);
  if (until) {
    const start = code.indexOf(until.needle);
    if (start < 0) throw new Error(`Missing daemon harness marker in ${name}: ${until.needle}`);
    const end = code.indexOf(';', start);
    if (end < 0) throw new Error(`Missing daemon harness marker terminator in ${name}`);
    code = `${code.slice(0, end + 1)}\nreturn ${until.returnSource};\n${code.slice(end + 1)}`;
  }
  return ts.transpileModule(code, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
  }).outputText;
}

/** Execute one real daemon function without importing the daemon module body.
 * Free variables are injected through the same kind of scope proxy used by the
 * worker harness; missing names fail loudly unless the test supplies them. */
export function loadDaemonFunction<T extends (...args: any[]) => any>(
  name: string,
  scope: Record<string, unknown>,
): T {
  const proxy = new Proxy(scope, {
    has: (_target, key) => key !== Symbol.unscopables,
    get: (target, key) => key in target ? target[key as string] : (globalThis as any)[key],
    set: (target, key, value) => {
      target[key as string] = value;
      return true;
    },
  });
  // eslint-disable-next-line no-new-func
  return new Function('scope', `with (scope) { ${transpiledDaemonFunction(name)}; return ${name}; }`)(proxy) as T;
}

export function loadDaemonFunctionUntil<T extends (...args: any[]) => any>(
  name: string,
  until: { needle: string; returnSource: string },
  scope: Record<string, unknown>,
): T {
  const proxy = new Proxy(scope, {
    has: (_target, key) => key !== Symbol.unscopables,
    get: (target, key) => key in target ? target[key as string] : (globalThis as any)[key],
    set: (target, key, value) => {
      target[key as string] = value;
      return true;
    },
  });
  // eslint-disable-next-line no-new-func
  return new Function('scope', `with (scope) { ${transpiledDaemonFunction(name, until)}; return ${name}; }`)(proxy) as T;
}
