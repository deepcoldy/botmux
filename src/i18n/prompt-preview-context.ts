import { AsyncLocalStorage } from 'node:async_hooks';
import type { Locale } from './types.js';

/**
 * A complete, request-local view of customization state used by the Dashboard
 * preview. It is deliberately built before entering the scope: renderers never
 * mutate the live store or temporarily replace its process-wide resolver.
 */
export interface PromptPreviewState {
  enabled: boolean;
  promptOverrides?: Partial<Record<Locale, Record<string, string>>>;
  conditionalLines?: Record<string, boolean>;
  responseStyle?: Partial<Record<Locale, string>>;
  builtinSkills?: Record<string, { body?: string; disabled?: boolean }>;
}

export interface PromptPreviewContext {
  state: PromptPreviewState;
  /** Override bodies are read before entering the scope, from the same store. */
  skillBodies?: Readonly<Record<string, string | undefined>>;
  /** Records real text lookups so the preview can report actual render order
   * and attribute each fragment only to the block/channel containing its text. */
  onKey?: (key: string, renderedText: string) => void;
}

const storage = new AsyncLocalStorage<PromptPreviewContext>();

export function runWithPromptPreview<T>(context: PromptPreviewContext, fn: () => T): T {
  return storage.run(context, fn);
}

export function currentPromptPreview(): PromptPreviewContext | undefined {
  return storage.getStore();
}

/**
 * Resolve a non-i18n-dictionary line (currently WeCom gateway copy) through the
 * same request-local state as t(). Undefined means no preview scope is active.
 */
export function promptPreviewText(key: string, locale: Locale, factory: string): string | undefined {
  const frame = storage.getStore();
  if (!frame) return undefined;
  const text = !frame.state.enabled
    ? factory
    : frame.state.promptOverrides?.[locale]?.[key] ?? factory;
  frame.onKey?.(key, text);
  return text;
}
