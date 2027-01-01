import { join } from 'node:path';
import type ts from 'typescript';
import { compiledSlice, typescript } from './source-slices.js';
import { dutyStreamingCardSuppressed, isDutyTurn } from '../../src/utils/duty-turn.js';
import { isCodexAppCliId } from '../../src/adapters/cli/types.js';
import { codexAppRootCanReceiveSteer } from '../../src/utils/codex-app-steerable.js';

// Execute the production function/closure with controlled dependencies, as in
// helpers/worker-function-harness. No assertions inspect source text.
const INERT_HOLD = {
  phase: () => 'IDLE',
  owner: () => undefined,
  holds: () => false,
  isBackgroundHeld: () => false,
  isIdleWaiting: () => false,
  isWakeActive: () => false,
  onForegroundTurnStarted: () => ({ action: 'none' }),
  onForegroundTurnTerminal: () => false,
  onPromptReady: () => ({ action: 'none' }),
  onSuperseded: () => ({ action: 'none' }),
  clearIfOwner() {},
  reset() {},
};

/** Evaluate, in `scope`, the expression or declaration `select` finds in the module. */
function evaluate(
  path: string,
  key: string,
  select: (file: ts.SourceFile, api: typeof ts) => ts.Node,
  scope: Record<string, any>,
): any {
  const js = compiledSlice(join(process.env.CODEX_ASYNC_REVIEW_SOURCE_ROOT ?? '.', path), `probe:${key}`, module => {
    const api = typescript();
    const text = select(module.ast, api).getText(module.ast);
    return api.transpileModule(`const probe = ${text.replace(/^export /, '')};`, { compilerOptions: {
      target: api.ScriptTarget.ES2022, module: api.ModuleKind.None,
    } }).outputText;
  });
  const proxy = new Proxy(scope, {
    has: (_target, key) => key !== Symbol.unscopables,
    get: (target, key) => {
      if (key in target) return target[key as string];
      if (key === 'backgroundAuthorityHold') return INERT_HOLD;
      if (key === 'applyBackgroundAuthorityTransition') return () => {};
      if (key === 'supersedeBackgroundAuthorityHold') return () => {};
      if (key === 'clearBackgroundHoldTimer') return () => {};
      if (key === 'scheduleBackgroundHoldTimer') return () => {};
      if (key === 'isDutyTurn') return isDutyTurn;
      if (key === 'dutyStreamingCardSuppressed') return dutyStreamingCardSuppressed;
      // noteTurnReceived records Codex admission time via this predicate.
      if (key === 'isCodexAppCliId') return isCodexAppCliId;
      if (key === 'codexAppRootCanReceiveSteer') return codexAppRootCanReceiveSteer;
      // noteTurnReceived gates reaction bookkeeping on this predicate; these
      // Codex async-answer probes have no personal-substitute session.
      if (key === 'isPersonalSubstituteTurn') return () => false;
      // PR #5370 routed the compact steering gate through a helper. These async
      // answer overlap probes do not exercise compact ownership; resolve it to
      // "no compact block" instead of calling an undefined global.
      if (key === 'compactBlocksNativeTurn') return () => false;
      // noteTurnReceived now reconciles background-reaction deferral at
      // admission; these async-answer overlap probes do not exercise reactions.
      if (key === 'reconcileDeferredBackgroundReactionsOnAdmission') return () => {};
      if (key === 'rememberBridgeTurnUsageSeq' || key === 'noteBridgeTurnCompleted') return () => {};
      return (globalThis as any)[key];
    },
    set: (target, key, value) => { target[key as string] = value; return true; },
  });
  return new Function('scope', `with (scope) { ${js}; return probe; }`)(proxy);
}
export function productionFunction(path: string, name: string, scope: Record<string, any>): any {
  return evaluate(path, `function:${name}`, (file, ts) => {
    const declaration = file.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === name);
    if (!declaration) throw new Error(`Missing function ${name}`);
    return declaration;
  }, scope);
}
export function productionConst(path: string, name: string, scope: Record<string, any>): any {
  return evaluate(path, `const:${name}`, (file, ts) => {
    for (const statement of file.statements) {
      if (!ts.isVariableStatement(statement)) continue;
      const declaration = statement.declarationList.declarations.find(d => d.name.getText(file) === name);
      if (declaration?.initializer) return declaration.initializer;
    }
    throw new Error(`Missing const ${name}`);
  }, scope);
}
export function delivery(scope: Record<string, any>): any {
  return evaluate('src/daemon.ts', 'delivery', (file, ts) => {
    let arrow: ts.Node | undefined;
    function visit(node: ts.Node): void {
      if (ts.isCallExpression(node) && node.expression.getText(file) === 'deliverCodexAsyncAnswer') {
        const deps = node.arguments[3];
        if (ts.isObjectLiteralExpression(deps)) arrow = deps.properties.find(p => ts.isPropertyAssignment(p) && p.name.getText(file) === 'deliver');
      }
      ts.forEachChild(node, visit);
    }
    visit(file);
    if (!arrow || !ts.isPropertyAssignment(arrow)) throw new Error('Missing production async delivery closure');
    return arrow.initializer;
  }, scope);
}
export function productionClass(path: string, name: string, scope: Record<string, any>): any {
  return evaluate(path, `class:${name}`, (file, ts) => {
    const declaration = file.statements.find(node => ts.isClassDeclaration(node) && node.name?.text === name);
    if (!declaration) throw new Error(`Missing class ${name}`);
    return declaration;
  }, scope);
}

export function deliveryIsCurrent(scope: Record<string, any>): any {
  return evaluate('src/daemon.ts', 'deliveryIsCurrent', (file, ts) => {
    let expression: ts.Expression | undefined;
    function visit(node: ts.Node): void {
      if (ts.isVariableDeclaration(node) && node.name.getText(file) === 'isAsyncAskCurrent') expression = node.initializer;
      ts.forEachChild(node, visit);
    }
    visit(file);
    if (!expression) throw new Error('Missing async delivery current-origin closure');
    return expression;
  }, scope);
}
