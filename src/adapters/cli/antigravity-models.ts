import { detectModelsViaExec, type DebugModelCapabilities } from './model-catalog-json.js';

/** Parse the tab-separated model IDs and display names returned by `agy models`. */
export function parseAntigravityModelCapabilities(stdout: string): DebugModelCapabilities[] {
  const models = new Map<string, DebugModelCapabilities>();
  for (const line of stdout.split(/\r?\n/)) {
    // Progress messages and errors are not model rows; never offer them as IDs.
    const match = /^([a-zA-Z0-9][a-zA-Z0-9._:/-]*)\t([^\t\r\n]+)$/.exec(line.trim());
    if (!match) continue;
    const slug = match[1]!;
    if (!models.has(slug)) {
      models.set(slug, { slug, displayName: match[2]!.trim(), serviceTiers: [] });
    }
  }
  return [...models.values()];
}

/** Discover account-visible models without starting a conversation. */
export function detectAntigravityModelCapabilities(bin: string, env?: NodeJS.ProcessEnv) {
  return detectModelsViaExec(bin, ['models'], parseAntigravityModelCapabilities, {
    ...(env ?? process.env), AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
  });
}
