import { isAbsolute, resolve } from 'node:path';

export type CodexBrowserFamily = 'chrome' | 'edge';

export interface BrowserExtensionConfig {
  id: string;
  origin: string;
  description: string;
  executable: string;
}

export function parseBrowserExtensions(raw: unknown): BrowserExtensionConfig[] {
  if (!Array.isArray(raw) || raw.length > 16) throw new Error('Expected at most 16 browser extensions');
  const seen = new Set<string>();
  return raw.map(item => {
    const { id, origin, description, executable } = item ?? {};
    if (typeof id !== 'string' || !/^[a-z][a-z0-9_-]{0,47}$/.test(id) || seen.has(id)
      || typeof description !== 'string' || !description.trim() || description.length > 160
      || /[\x00-\x1f]/.test(description) || typeof executable !== 'string' || !isAbsolute(executable)
      || /[\x00-\x1f]/.test(executable) || typeof origin !== 'string' || origin.length > 300
      || !origin.startsWith('https://') || origin.includes('*') || new URL(origin).origin !== origin) {
      throw new Error('Invalid browser extension registration');
    }
    seen.add(id);
    return { id, origin, description, executable };
  });
}

/**
 * Optional Codex App browser bridge. It is deliberately scoped to the Codex
 * browser plugin and disabled unless a bot opts in explicitly.
 */
export interface CodexBrowserConfig {
  enabled: true;
  family: CodexBrowserFamily;
  /** Operator opt-in for ordinary HTTP(S) origin prompts in this bot's browser
   * sessions. Authentication, transfer and raw-CDP prompts remain separate. */
  autoApproveOrigins?: true;
  /**
   * Trusted operator override for a Codex Chrome plugin checkout/cache root.
   * The model never sees or controls this path. When omitted, Botmux picks the
   * newest complete plugin from the standard cache below CODEX_HOME (or
   * ~/.codex) and the plugin bundled with the Codex/ChatGPT desktop app.
   */
  pluginRoot?: string;
  extensions?: BrowserExtensionConfig[];
}

function configError(label: string, message: string): Error {
  return new Error(`${label}: ${message}`);
}

export function normalizeCodexBrowserConfig(
  raw: unknown,
  label = 'codexBrowser',
): CodexBrowserConfig | undefined {
  if (raw === undefined || raw === false) return undefined;
  if (raw === true) return { enabled: true, family: 'chrome' };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw configError(label, 'must be true, false, or an object');
  }

  const value = raw as Record<string, unknown>;
  if (value.enabled !== true) {
    throw configError(label, 'object form requires enabled: true');
  }
  const family = value.family ?? 'chrome';
  if (family !== 'chrome' && family !== 'edge') {
    throw configError(`${label}.family`, 'must be "chrome" or "edge"');
  }

  let pluginRoot: string | undefined;
  if (value.autoApproveOrigins !== undefined && typeof value.autoApproveOrigins !== 'boolean') {
    throw configError(`${label}.autoApproveOrigins`, 'must be a boolean');
  }
  if (value.pluginRoot !== undefined) {
    if (typeof value.pluginRoot !== 'string' || !value.pluginRoot.trim()) {
      throw configError(`${label}.pluginRoot`, 'must be a non-empty absolute path');
    }
    if (!isAbsolute(value.pluginRoot.trim())) {
      throw configError(`${label}.pluginRoot`, 'must be an absolute path');
    }
    pluginRoot = resolve(value.pluginRoot.trim());
  }

  return {
    enabled: true,
    family,
    ...(value.autoApproveOrigins === true ? { autoApproveOrigins: true } : {}),
    ...(value.extensions === undefined ? {} : { extensions: parseBrowserExtensions(value.extensions) }),
    ...(pluginRoot ? { pluginRoot } : {}),
  };
}
