import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';
import { ProtectedResultStore } from '../../src/services/protected-result-store.js';
import { config } from '../../src/config.js';
import { prepareLarkMentionContent, prepareLarkMentionNode } from '../../src/im/lark/mention-policy.js';
import {
  LarkOutboundCancelledError,
  isLarkOutboundCancelledError,
  wireRejectionMayHaveCommitted,
} from '../../src/im/lark/outbound-cancel.js';
import { guardReplyFooterSessionName, noteReplyFooterHomeMessage, noteReplyFooterHomeReply } from '../../src/im/lark/reply-footer-home.js';
import { withoutMessageSecrets, withoutNodeSecrets, withoutReplySecrets } from '../../src/core/guest-guard/secret-redaction.js';

/** Isomorphic twin of client.ts's module-private `protectedFinalReceipt`.
 * A sliced function loses sibling declarations, so reply/send slices resolve
 * this copy through the proxy. Keep the guard and lookup identical to the
 * production function; an empty protection index resolves to undefined. */
function protectedFinalReceipt(larkAppId: string, hookContext?: Record<string, unknown>): string | undefined {
  if (hookContext?.protectedFinal !== true || typeof hookContext.sessionId !== 'string'
    || typeof hookContext.turnId !== 'string') return undefined;
  const store = new ProtectedResultStore(config.session.dataDir);
  if (store.hasUncertainFinal(larkAppId, hookContext.sessionId, hookContext.turnId)) {
    throw new Error('protected_final_delivery_uncertain');
  }
  return store.completedFinal(larkAppId, hookContext.sessionId, hookContext.turnId)?.[0];
}

function makeScopedHarnessBindings(scope: Record<string, unknown>): Record<string, unknown> {
  const getBotFn = typeof scope.getBot === 'function' ? scope.getBot as (appId: string) => any : undefined;
  const assertTransportFn = typeof scope.assertLarkTransport === 'function'
    ? scope.assertLarkTransport as (appId: string, op: string) => void
    : () => {};
  return {
    protectedCompletedFinalReceiptBeforeGate(
      larkAppId: string,
      hookContext: Record<string, unknown> | undefined,
      signal?: AbortSignal,
    ): string | undefined {
      if (hookContext?.protectedFinal !== true || typeof hookContext.sessionId !== 'string'
        || typeof hookContext.turnId !== 'string') return undefined;
      const store = new ProtectedResultStore(config.session.dataDir);
      if (store.hasUncertainFinal(larkAppId, hookContext.sessionId, hookContext.turnId)) {
        let transportDisabled = false;
        if (getBotFn) {
          try { transportDisabled = getBotFn(larkAppId)?.config?.apiOnly === true; } catch { /* unregistered */ }
        }
        if (signal?.aborted || transportDisabled) throw new Error('protected_final_delivery_uncertain');
        return undefined;
      }
      return store.completedFinal(larkAppId, hookContext.sessionId, hookContext.turnId)?.[0];
    },
    snapshotBotClient(larkAppId: string, kind: 'client' | 'upload'): unknown {
      if (!getBotFn) return undefined;
      try {
        const bot = getBotFn(larkAppId);
        return kind === 'upload' ? bot?.uploadClient : bot?.client;
      } catch {
        return undefined;
      }
    },
    assertBotClientCurrent(
      larkAppId: string,
      kind: 'client' | 'upload',
      expectedClient: unknown,
      op: string,
    ): void {
      assertTransportFn(larkAppId, op);
      if (expectedClient === undefined || expectedClient === null || !getBotFn) return;
      let currentClient: unknown;
      try {
        const bot = getBotFn(larkAppId);
        currentClient = kind === 'upload' ? bot?.uploadClient : bot?.client;
      } catch (err) {
        throw new LarkOutboundCancelledError(
          'bot_removed',
          `Lark bot ${larkAppId} is no longer registered during ${op}`,
          { cause: err },
        );
      }
      if (currentClient !== expectedClient) {
        throw new LarkOutboundCancelledError(
          'client_replaced',
          `Lark ${kind === 'upload' ? 'upload ' : ''}client for ${larkAppId} was replaced during ${op}`,
        );
      }
    },
  };
}

/** Module-level bindings the sliced client functions reference but the test
 * scope does not inject. Resolved only after an explicit scope miss. */
const HARNESS_MODULE_IMPORTS: Record<string, unknown> = {
  ProtectedResultStore,
  config,
  protectedFinalReceipt,
  LarkOutboundCancelledError,
  isLarkOutboundCancelledError,
  wireRejectionMayHaveCommitted,
  // client.ts send/update slices call the application-scoped mention policy;
  // the real helpers are inert unless BOTMUX_LARK_MENTION_POLICY is set, and
  // sliced functions otherwise resolve these free variables to undefined.
  prepareLarkMentionContent,
  prepareLarkMentionNode,
  // Outbound reply-footer session-name backstop; inert unless a send process registered its session home.
  guardReplyFooterSessionName,
  noteReplyFooterHomeMessage,
  noteReplyFooterHomeReply,
  // PR #7046 redacts outbound text in sliced client send/update functions.
  // The harness bot-registry mock does not register the visitor-policy resolver,
  // so these real helpers remain inert unless a test wires the resolver.
  withoutMessageSecrets,
  withoutNodeSecrets,
  withoutReplySecrets,
};

/** Execute a real client function without starting its module dependencies.
 * Only the provider and surrounding services are injected; the function body
 * and retry gate remain production code. */
export function loadLarkClientFunction<T extends (...args: any[]) => any>(name: string, scope: Record<string, unknown>): T {
  const source = ts.createSourceFile('client.ts', readFileSync(join(process.cwd(), 'src/im/lark/client.ts'), 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const declaration = source.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === name && node.body);
  if (!declaration) throw new Error(`Missing client function: ${name}`);
  const printed = ts.createPrinter().printNode(ts.EmitHint.Unspecified, declaration, source).replace(/^export\s+/m, '');
  const code = ts.transpileModule(printed, { compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.None } }).outputText;
  const scopedBindings = makeScopedHarnessBindings(scope);
  return new Function('scope', `with (scope) { ${code}; return ${name}; }`)(new Proxy(scope, {
    has: (_, key) => key !== Symbol.unscopables,
    get: (target, key) => key in target
      ? target[key as string]
      : (typeof key === 'string' && key in scopedBindings
        ? scopedBindings[key]
        : (typeof key === 'string' && key in HARNESS_MODULE_IMPORTS
          ? HARNESS_MODULE_IMPORTS[key]
          : (globalThis as any)[key])),
  })) as T;
}
