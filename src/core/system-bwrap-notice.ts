import {
  envSandboxMode,
  frozenSessionSandboxMode,
  sandboxIsActive,
  sessionSandboxDrift,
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
 *  detected or when a local OS file sandbox (`oncall` / `scratch`) is active
 *  via env force or session freeze. */
export function startupSandboxGuidance(input: {
  frozenSandbox: unknown;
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
    let forcedMode: SandboxMode = 'off';
    try {
      forcedMode = envSandboxMode(input.envSandbox);
    } catch { /* invalid BOTMUX_SANDBOX is reported by its own startup error */ }
    if (sandboxIsActive(forcedMode)) {
      lines.push(t('worker.sandbox_env_forced', {
        forcedMode: sandboxModeLabel(forcedMode, input.locale),
      }, input.locale));
    } else {
      const frozenMode = frozenSessionSandboxMode(input.frozenSandbox);
      if (sandboxIsActive(frozenMode)) {
        const drift = sessionSandboxDrift(input.frozenSandbox, input.botCfg);
        if (drift) {
          lines.push(t('worker.sandbox_frozen_drifted', {
            sessionMode: sandboxModeLabel(drift.session, input.locale),
            currentMode: sandboxModeLabel(drift.current, input.locale),
          }, input.locale));
        } else {
          lines.push(t('worker.sandbox_frozen_hint', {
            sessionMode: sandboxModeLabel(frozenMode, input.locale),
          }, input.locale));
        }
      }
    }
  }
  return lines.length > 0 ? lines.join('\n') : undefined;
}
