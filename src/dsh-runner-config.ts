import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseDocument } from 'yaml';

type ModelSource = 'profile' | 'settings.yaml' | 'default' | '--model';

interface DshModelSelection {
  provider: string;
  model: string;
  providerSource: ModelSource;
  modelSource: ModelSource;
  /** Effective reasoning effort for the selected provider/model route, when
   *  the composed config or the legacy settings file states a literal one. */
  reasoningEffort?: string;
  reasoningEffortSource?: ModelSource;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** DSH's dump is YAML with inert !!js scalars, not executable configuration. */
function readConfigYaml(input: string, source: string): unknown {
  const doc = parseDocument(input, {
    prettyErrors: false,
    customTags: [{ tag: 'tag:yaml.org,2002:js', resolve: (value: string) => ({ __jsExpr: value }) }],
  });
  const problem = doc.errors[0] ?? doc.warnings[0];
  if (problem) {
    // Parser messages and child output may contain credentials from the dump.
    throw new Error(`dsh ${source}: invalid YAML (${problem.code})`);
  }
  try {
    return doc.toJS();
  } catch {
    throw new Error(`dsh ${source}: cannot resolve YAML aliases`);
  }
}

function modelField(config: Record<string, unknown>, key: 'provider' | 'model', source: string): string {
  const value = config[key];
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error(`dsh ${source}: agent-default-model.${key} must be a non-empty literal string; dynamic values are unsupported`);
  }
  return value.trim();
}

/** Optional effort identifier. Unlike provider/model, an unset or blank value
 *  is simply absent (the SDK then keeps the model default). A present dynamic
 *  expression or non-string value cannot be sent literally, so fail with the
 *  same sanitized error convention as the required routing fields. */
function optionalReasoningEffort(config: Record<string, unknown>, source: string): string | undefined {
  // YAML null is the natural "cleared/unset" value (patch layers may null a
  // key to remove an inherited one), so treat it like an absent field.
  if (config.reasoningEffort === undefined || config.reasoningEffort === null) return undefined;
  const value = config.reasoningEffort;
  if (typeof value !== 'string') {
    throw new Error(`dsh ${source}: agent-default-model.reasoningEffort must be a literal string; dynamic values are unsupported`);
  }
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

function shellQuote(value: string): string {
  return /^[\w@%+=:,./-]+$/.test(value) ? value : `'${value.replaceAll("'", `'\\''`)}'`;
}

/** DSH may rename the legacy file between any check and the read. */
function readIfPresent(path: string): string | undefined {
  try {
    return readFileSync(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

function findEntries(entries: unknown, id: string, parentEnabled = true): Array<{ entry: Record<string, unknown>; enabled: boolean }> {
  if (!Array.isArray(entries) || entries.some(entry => !isRecord(entry))) {
    throw new Error('dsh --dump-config: expected a literal YAML entry list');
  }
  return entries.flatMap(entry => {
    const enabled = parentEnabled && (entry.disabled == null || entry.disabled === false);
    const matches = entry.id === id ? [{ entry, enabled }] : [];
    // Only group configs contain plugin entries; other plugins may own arbitrary arrays.
    if (entry.group === true || entry.name === 'cordis:group' || entry.name === '@deepseek-ai/cordis-plugin-group') {
      matches.push(...findEntries(entry.config ?? [], id, enabled));
    }
    return matches;
  });
}

export function parseDshModels(stdout: string, dshHome: string): string[] {
  const entries = readConfigYaml(stdout, '--dump-config');
  // Catalog discovery only needs the provider route. Effort is an SDK
  // initialize concern: validating it here would turn a dynamic/non-literal
  // value (which the SDK path rejects) into a fail-soft null catalog.
  const selection = configuredDshModel(entries, dshHome, false);
  const plugins = findEntries(entries, 'llm-pi-ai').filter(item => item.enabled);
  if (plugins.length !== 1) return [];
  const plugin = plugins[0].entry.config;
  if (!isRecord(plugin) || !isRecord(plugin.providers)) return [];
  const provider = plugin.providers[selection.provider];
  if (!isRecord(provider) || !Array.isArray(provider.models)) return [];
  const ids = provider.models.flatMap(model =>
    isRecord(model) && typeof model.id === 'string' && model.id.trim() ? [model.id.trim()] : []);
  return [...new Set(ids)];
}

/** Resolve the SDK model through DSH's own composition, using the launch context verbatim. */
export function resolveDshModel(options: {
  dshBin: string;
  launchArgs: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  dshHome: string;
  model?: string;
}): DshModelSelection {
  const result = spawnSync(options.dshBin, [...options.launchArgs, '--dump-config'], {
    cwd: options.cwd,
    env: options.env,
    encoding: 'utf8',
    timeout: 30_000,
    killSignal: 'SIGKILL',
    maxBuffer: 8 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (result.error || result.status !== 0) {
    const reason = (result.error as NodeJS.ErrnoException | undefined)?.code ?? result.signal ?? `exit ${result.status}`;
    // The child's output stays hidden; the exact query lets the operator see it locally.
    const command = [
      ...(options.env.DSH_HOME?.trim() ? [`DSH_HOME=${shellQuote(options.dshHome)}`] : []),
      ...[options.dshBin, ...options.launchArgs, '--dump-config'].map(shellQuote),
    ].join(' ');
    throw new Error(`dsh --dump-config failed (${reason}); run this to see the error: ${command}`);
  }

  const entries = readConfigYaml(result.stdout, '--dump-config');
  const selection = configuredDshModel(entries, options.dshHome, true);
  if (options.model?.trim()) {
    selection.model = options.model.trim();
    selection.modelSource = '--model';
    // The effort was resolved for the dump-config route; the CLI model override
    // replaces that route and supplies no effort of its own.
    delete selection.reasoningEffort;
    delete selection.reasoningEffortSource;
  }
  return selection;
}

function configuredDshModel(
  entries: unknown,
  dshHome: string,
  includeReasoningEffort: boolean,
): DshModelSelection {
  const defaults = findEntries(entries, 'agent-default-model');
  if (defaults.length > 1) throw new Error('dsh --dump-config: duplicate agent-default-model entries');

  let selection: DshModelSelection = {
    provider: 'deepseek-official', model: 'deepseek-v4-flash',
    providerSource: 'default', modelSource: 'default',
  };
  if (defaults.length === 1) {
    const { entry, enabled } = defaults[0];
    if (!enabled) {
      throw new Error('dsh --dump-config: agent-default-model or its group is disabled or has a dynamic enabled state');
    }
    if (!isRecord(entry.config) || typeof entry.config.__jsExpr === 'string') {
      throw new Error('dsh --dump-config: agent-default-model.config must be a literal mapping');
    }
    const reasoningEffort = includeReasoningEffort
      ? optionalReasoningEffort(entry.config, '--dump-config')
      : undefined;
    selection = {
      provider: modelField(entry.config, 'provider', '--dump-config'),
      model: modelField(entry.config, 'model', '--dump-config'),
      providerSource: 'profile',
      modelSource: 'profile',
      ...(reasoningEffort
        ? { reasoningEffort, reasoningEffortSource: 'profile' as const }
        : {}),
    };
  }
  // Preserve the legacy file's explicit choices while it exists. Old DSH reads
  // them at runtime; new DSH imports them during boot, after --dump-config.
  // Once DSH renames the file to .imported, only the composed profile applies.
  const legacyText = readIfPresent(join(dshHome, 'settings.yaml'));
  if (legacyText !== undefined) {
    const settings = readConfigYaml(legacyText, 'settings.yaml') ?? {};
    if (!isRecord(settings)) throw new Error('dsh settings.yaml: expected a mapping');
    const legacy = settings['agent-default-model'];
    if (legacy !== undefined) {
      if (!isRecord(legacy)) throw new Error('dsh settings.yaml: agent-default-model must be a literal mapping');
      let routeOverridden = false;
      for (const key of ['provider', 'model'] as const) {
        if (legacy[key] === undefined) continue;
        selection[key] = modelField(legacy, key, 'settings.yaml');
        selection[key === 'provider' ? 'providerSource' : 'modelSource'] = 'settings.yaml';
        routeOverridden = true;
      }
      if (includeReasoningEffort) {
        const legacyEffort = optionalReasoningEffort(legacy, 'settings.yaml');
        if (legacyEffort !== undefined) {
          selection.reasoningEffort = legacyEffort;
          selection.reasoningEffortSource = 'settings.yaml';
        } else if (routeOverridden) {
          // The composed effort belongs to the profile's provider/model route.
          // An explicit legacy provider/model replacement changes the route; do
          // not carry that effort to the replacement unless the legacy file
          // states its own effort.
          delete selection.reasoningEffort;
          delete selection.reasoningEffortSource;
        }
      }
    }
  }
  return selection;
}
