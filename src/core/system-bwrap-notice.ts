import {
  botConfigSandboxMode,
  envSandboxMode,
  frozenSessionSandboxMode,
  sandboxIsActive,
  type SandboxMode,
} from '../adapters/cli/sandbox-mode.js';
import { t, type Locale } from '../i18n/index.js';
import { bwrapNamespaceDocUrl, type BwrapNamespaceFailure } from './system-bwrap.js';

/** Startup-failure line for a host whose bwrap cannot create a namespace. */
export function sandboxNamespaceNotice(kind: BwrapNamespaceFailure, locale: Locale): string {
  return t('worker.sandbox_namespace_unsupported', {
    kind: kind === 'pid' ? 'PID' : 'user',
    docUrl: bwrapNamespaceDocUrl(locale === 'en' ? 'en' : 'zh'),
  }, locale);
}

function sandboxModeLabel(mode: SandboxMode, locale: Locale): string {
  return t(`worker.sandbox_mode.${mode}`, undefined, locale);
}

/** Guidance appended to startup failure reasons when bwrap namespace refusal is
 *  detected or when a local OS file sandbox (`oncall` / `scratch`) is active.
 *
 *  The mode/eligibility describe the FAILED generation: the daemon passes the
 *  mode resolved from that generation's frozen init snapshot. Live bot config
 *  is only used for the "config changed since creation" drift copy. */
export function startupSandboxGuidance(input: {
  frozenSandbox?: unknown;
  /** Mode the failed generation actually resolved to (init snapshot + env). */
  effectiveSandboxMode?: SandboxMode;
  /** Legacy `readIsolation` observed in that generation's init. */
  generationReadIsolation?: boolean;
  botCfg?: { sandbox?: unknown; readIsolation?: boolean };
  envSandbox?: string;
  localSandboxEligible?: boolean;
  sandboxNamespace?: BwrapNamespaceFailure;
  locale: Locale;
}): string | undefined {
  const lines: string[] = [];
  if (input.sandboxNamespace) {
    lines.push(sandboxNamespaceNotice(input.sandboxNamespace, input.locale));
  }
  if (input.localSandboxEligible !== false) {
    let envMode: SandboxMode = 'off';
    let envInvalid = false;
    try {
      envMode = envSandboxMode(input.envSandbox);
    } catch {
      // Invalid force value: the worker refuses to start regardless of the
      // session's frozen mode, so the remedy is fixing the host env, not /close.
      envInvalid = true;
    }

    if (envInvalid) {
      lines.push(t('worker.sandbox_env_invalid', {
        value: input.envSandbox ?? '',
      }, input.locale));
    } else if (sandboxIsActive(envMode)) {
      lines.push(t('worker.sandbox_env_forced', {
        forcedMode: sandboxModeLabel(envMode, input.locale),
      }, input.locale));
    } else {
      const sessionMode = input.effectiveSandboxMode
        ?? (input.generationReadIsolation === true
          ? 'oncall'
          : frozenSessionSandboxMode(input.frozenSandbox));
      if (sandboxIsActive(sessionMode)) {
        let currentMode: SandboxMode | undefined;
        try {
          currentMode = input.botCfg ? botConfigSandboxMode(input.botCfg) : undefined;
        } catch { /* current config invalid: show the pinned-mode hint */ }
        if (currentMode && currentMode !== sessionMode) {
          lines.push(t('worker.sandbox_frozen_drifted', {
            sessionMode: sandboxModeLabel(sessionMode, input.locale),
            currentMode: sandboxModeLabel(currentMode, input.locale),
          }, input.locale));
        } else if (input.generationReadIsolation === true && currentMode === sessionMode) {
          // The legacy flag is still the source of the sandbox; /close without
          // changing config starts another identically-sandboxed session.
          lines.push(t('worker.sandbox_legacy_readisolation_hint', {
            sessionMode: sandboxModeLabel(sessionMode, input.locale),
          }, input.locale));
        } else {
          lines.push(t('worker.sandbox_frozen_hint', {
            sessionMode: sandboxModeLabel(sessionMode, input.locale),
          }, input.locale));
        }
      }
    }
  }
  return lines.length > 0 ? lines.join('\n') : undefined;
}
