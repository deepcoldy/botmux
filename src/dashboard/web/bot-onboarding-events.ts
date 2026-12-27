import { createElement, useCallback, useEffect, useRef, useState } from 'react';
import type React from 'react';

export const OPEN_BOT_ONBOARDING_EVENT = 'botmux:open-bot-onboarding';
export const BOT_ONBOARDING_COMPLETED_EVENT = 'botmux:bot-onboarding-completed';

export type BotOnboardingCloneDefaults = {
  cliId?: string;
  cliLaunchMode?: 'forge-traex';
  workingDir?: string;
  dirMode?: 'card' | 'fixed';
  model?: string;
};

export type OpenBotOnboardingOptions = {
  sourceAppId?: string;
  sourceDefaults?: BotOnboardingCloneDefaults;
  clearClone?: boolean;
  initialProvider?: 'lark' | 'wecom';
  [key: string]: unknown;
};

export type BotOnboardingDialogProps = {
  open: boolean;
  onClose(): void;
  initialOptions?: OpenBotOnboardingOptions;
};

export interface BotOnboardingModule {
  BotOnboardingDialog: React.ComponentType<BotOnboardingDialogProps>;
  openBotOnboarding?: (
    sourceAppId?: string,
    sourceDefaults?: BotOnboardingCloneDefaults,
  ) => Promise<void> | void;
}

export type BotOnboardingModuleLoader = () => Promise<BotOnboardingModule>;

export type BotOnboardingTranslator = (
  key: string,
  params?: Record<string, string | number>,
) => string;

const DEFAULT_FALLBACK_TEXT: Record<string, string> = {
  'botOnboarding.title': 'Add Bot',
  'botOnboarding.intro': 'Choose how it works.',
  'common.loading': 'Loading…',
  'botOnboarding.close': 'Close',
  'botOnboarding.retry': 'Retry',
  'customization.error.loadFailedDetail': 'Failed to load: {error}',
};

function defaultTranslate(key: string, params?: Record<string, string | number>): string {
  let text = DEFAULT_FALLBACK_TEXT[key] ?? key;
  if (params) {
    for (const [k, v] of Object.entries(params)) {
      text = text.replaceAll(`{${k}}`, String(v));
    }
  }
  return text;
}

export function extractOpenBotOnboardingOptions(event: Event): OpenBotOnboardingOptions | undefined {
  const detail = (event as CustomEvent<unknown>).detail;
  if (!detail || typeof detail !== 'object' || Array.isArray(detail)) return undefined;
  return { ...(detail as OpenBotOnboardingOptions) };
}

function shouldSyncCloneDefaults(options: OpenBotOnboardingOptions | undefined): boolean {
  if (!options) return false;
  return options.clearClone === true
    || options.sourceAppId !== undefined
    || options.sourceDefaults !== undefined
    || 'sourceAppId' in options
    || 'sourceDefaults' in options;
}

/**
 * Lightweight trigger that dispatches `OPEN_BOT_ONBOARDING_EVENT` without
 * statically importing `bot-onboarding.tsx`.
 */
export function requestOpenBotOnboarding(
  options?: OpenBotOnboardingOptions,
  target: Pick<EventTarget, 'dispatchEvent'> | undefined = typeof window === 'undefined' ? undefined : window,
): void {
  if (!target) return;
  const detail: OpenBotOnboardingOptions = options ? { ...options } : { clearClone: true };
  const event = typeof CustomEvent === 'function'
    ? new CustomEvent(OPEN_BOT_ONBOARDING_EVENT, { detail })
    : Object.assign(new Event(OPEN_BOT_ONBOARDING_EVENT), { detail });
  target.dispatchEvent(event);
}

/** Shared lightweight create-bot trigger button for the dashboard shell. */
export function BotOnboardingCreateButton(props: {
  className?: string;
  children?: React.ReactNode;
  options?: OpenBotOnboardingOptions;
  label?: string;
  onClick?: () => void;
}): React.JSX.Element {
  return createElement(
    'button',
    {
      type: 'button',
      className: props.className,
      onClick: () => {
        props.onClick?.();
        requestOpenBotOnboarding(props.options);
      },
    },
    props.children ?? props.label ?? 'Create bot',
  );
}

/**
 * Single-flight lazy module loader: deduplicates concurrent loads, caches the
 * resolved module, and resets on failure so subsequent retries re-import.
 */
export function createBotOnboardingModuleLoader(
  importer: BotOnboardingModuleLoader,
): BotOnboardingModuleLoader {
  let inflight: Promise<BotOnboardingModule> | null = null;
  return () => {
    inflight ??= Promise.resolve()
      .then(() => importer())
      .catch(error => {
        inflight = null;
        throw error;
      });
    return inflight;
  };
}

function errorMessageOf(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  return String(error);
}

export interface LazyBotOnboardingHostProps {
  loadModule: BotOnboardingModuleLoader;
  eventTarget?: Pick<EventTarget, 'addEventListener' | 'removeEventListener'> | null;
  tr?: BotOnboardingTranslator;
  /** Return true if the caller already handled recovery (e.g. stale-chunk page reload). */
  onLoadError?: (error: unknown) => boolean | void;
}

type HostStatus = 'closed' | 'loading' | 'open' | 'error';

/**
 * Lazily loads and mounts `BotOnboardingDialog` only after the first
 * `OPEN_BOT_ONBOARDING_EVENT` trigger, preserving event options across async
 * loading and error retries.
 */
export function LazyBotOnboardingHost(props: LazyBotOnboardingHostProps): React.JSX.Element | null {
  const { loadModule, onLoadError } = props;
  const tr = props.tr ?? defaultTranslate;
  const [DialogComponent, setDialogComponent] = useState<React.ComponentType<BotOnboardingDialogProps> | null>(null);
  const [status, setStatus] = useState<HostStatus>('closed');
  const [loadError, setLoadError] = useState('');
  const [activeOptions, setActiveOptions] = useState<OpenBotOnboardingOptions | undefined>(undefined);

  const moduleRef = useRef<BotOnboardingModule | null>(null);
  const pendingOptionsRef = useRef<OpenBotOnboardingOptions | undefined>(undefined);
  const openSeqRef = useRef(0);
  const statusRef = useRef<HostStatus>(status);
  statusRef.current = status;
  const mountedRef = useRef(true);
  const ignoringInternalOpenEventRef = useRef(false);
  const fallbackDialogRef = useRef<HTMLDialogElement | null>(null);
  const onLoadErrorRef = useRef(onLoadError);
  onLoadErrorRef.current = onLoadError;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      openSeqRef.current += 1;
    };
  }, []);

  const applyModuleAndOpen = useCallback((mod: BotOnboardingModule, options: OpenBotOnboardingOptions | undefined) => {
    moduleRef.current = mod;
    if (shouldSyncCloneDefaults(options) && typeof mod.openBotOnboarding === 'function') {
      ignoringInternalOpenEventRef.current = true;
      try {
        void mod.openBotOnboarding(options?.sourceAppId, options?.sourceDefaults);
      } finally {
        ignoringInternalOpenEventRef.current = false;
      }
    }
    setDialogComponent(() => mod.BotOnboardingDialog);
    setActiveOptions(options);
    setLoadError('');
    setStatus('open');
  }, []);

  const beginOpen = useCallback((options: OpenBotOnboardingOptions | undefined) => {
    pendingOptionsRef.current = options;
    const loaded = moduleRef.current;
    if (loaded) {
      if (statusRef.current === 'open' && !options) return;
      applyModuleAndOpen(loaded, options);
      return;
    }
    const seq = ++openSeqRef.current;
    setLoadError('');
    setStatus('loading');
    void loadModule()
      .then(mod => {
        if (!mountedRef.current) return;
        moduleRef.current = mod;
        if (openSeqRef.current !== seq) return;
        applyModuleAndOpen(mod, pendingOptionsRef.current);
      })
      .catch(error => {
        if (!mountedRef.current || openSeqRef.current !== seq) return;
        if (onLoadErrorRef.current?.(error) === true) return;
        setLoadError(errorMessageOf(error));
        setStatus('error');
      });
  }, [applyModuleAndOpen, loadModule]);

  const handleClose = useCallback(() => {
    openSeqRef.current += 1;
    pendingOptionsRef.current = undefined;
    setActiveOptions(undefined);
    setLoadError('');
    setStatus('closed');
  }, []);

  const handleRetry = useCallback(() => {
    beginOpen(pendingOptionsRef.current);
  }, [beginOpen]);

  useEffect(() => {
    const target = props.eventTarget === undefined
      ? (typeof window === 'undefined' ? null : window)
      : props.eventTarget;
    if (!target) return;
    const listener = (event: Event) => {
      if (ignoringInternalOpenEventRef.current) return;
      beginOpen(extractOpenBotOnboardingOptions(event));
    };
    target.addEventListener(OPEN_BOT_ONBOARDING_EVENT, listener);
    return () => target.removeEventListener(OPEN_BOT_ONBOARDING_EVENT, listener);
  }, [beginOpen, props.eventTarget]);

  const showFallback = status === 'loading' || status === 'error';
  useEffect(() => {
    const dialog = fallbackDialogRef.current;
    if (!dialog) return;
    if (showFallback && !dialog.open) {
      try { dialog.showModal(); } catch { /* already open or unsupported */ }
    } else if (!showFallback && dialog.open) {
      dialog.close();
    }
  }, [showFallback]);

  if (showFallback) {
    return createElement(
      'dialog',
      {
        ref: fallbackDialogRef,
        className: 'onboarding-dialog',
        ...(status === 'loading'
          ? { 'data-onboarding-loading': '' }
          : { 'data-onboarding-load-error': '' }),
        onCancel: (event: React.SyntheticEvent<HTMLDialogElement>) => {
          event.preventDefault();
          handleClose();
        },
        onClick: (event: React.MouseEvent<HTMLDialogElement>) => {
          if (event.target === event.currentTarget) handleClose();
        },
      },
      createElement(
        'article',
        { className: 'onboarding-card' },
        createElement(
          'header',
          { className: 'onboarding-header' },
          createElement('h3', null, tr('botOnboarding.title')),
          createElement('p', null, tr('botOnboarding.intro')),
        ),
        status === 'loading'
          ? createElement(
              'div',
              { className: 'onboarding-form', role: 'status', 'aria-live': 'polite' },
              createElement('p', null, tr('common.loading')),
              createElement(
                'div',
                { className: 'onboarding-actions' },
                createElement('button', { type: 'button', onClick: handleClose }, tr('botOnboarding.close')),
              ),
            )
          : createElement(
              'div',
              { className: 'onboarding-form', role: 'alert' },
              createElement(
                'p',
                { className: 'hint-warn' },
                tr('customization.error.loadFailedDetail', { error: loadError }),
              ),
              createElement(
                'div',
                { className: 'onboarding-actions' },
                createElement('button', { type: 'button', onClick: handleClose }, tr('botOnboarding.close')),
                createElement(
                  'button',
                  { type: 'button', className: 'onboarding-submit primary', onClick: handleRetry },
                  tr('botOnboarding.retry'),
                ),
              ),
            ),
      ),
    );
  }

  if (!DialogComponent) return null;
  const dialogProps: BotOnboardingDialogProps = activeOptions !== undefined
    ? { open: status === 'open', onClose: handleClose, initialOptions: activeOptions }
    : { open: status === 'open', onClose: handleClose };
  return createElement(DialogComponent, dialogProps);
}
