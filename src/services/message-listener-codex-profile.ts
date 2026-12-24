import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { stringify } from 'smol-toml';
import type { BotConfig } from '../bot-registry.js';
import { codexInstanceEnv, newSessionCodexInstanceState } from './codex-instance-pool.js';
import { isCodexReasoningEffort } from './codex-reasoning-effort.js';
import { CodexProfileError, probeCodexProfileCapability, readCodexFileProfile } from './codex-profiles.js';

// app-server does not accept --profile. Resolve only an explicit, self-contained
// provider: never fall back to the host login, copy another provider or execute
// a profile's credential command in the listener.
export function listenerCodexProfile(bot: BotConfig, sourceEnv: NodeJS.ProcessEnv) {
  const name = bot.codexProfile;
  if (!name) return undefined;
  const { home, config, catalog } = readCodexFileProfile(bot, name);
  // Fixed instances must strip host API keys just as the regular worker does.
  const binding = bot.codexInstancePool ? newSessionCodexInstanceState(bot, 'ordinary-feishu').cliInstanceBinding : undefined;
  const env = binding ? codexInstanceEnv(sourceEnv, binding) : sourceEnv;
  const id = config.model_provider;
  const providers = config.model_providers;
  if (typeof id !== 'string' || !id.trim() || id === 'openai' || !providers || typeof providers !== 'object'
      || !Object.hasOwn(providers, id)) throw new CodexProfileError('missing_provider');
  const provider = (providers as Record<string, Record<string, unknown>>)[id];
  if (!provider || typeof provider.base_url !== 'string' || !provider.base_url.trim()
      || provider.wire_api !== 'responses' || provider.auth || provider.requires_openai_auth
      || provider.env_http_headers || provider.http_headers || provider.query_params) {
    throw new CodexProfileError('unsupported_provider');
  }
  const url = new URL(provider.base_url);
  if (url.username || url.password || url.search || url.hash || (url.protocol !== 'https:'
      && !(url.protocol === 'http:' && ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname)))) {
    throw new CodexProfileError('unsupported_endpoint');
  }
  const key = provider.env_key;
  const token = provider.experimental_bearer_token;
  if (key !== undefined ? (typeof key !== 'string' || !/^[A-Z][A-Z0-9_]*_API_KEY$/.test(key) || !env[key]?.trim() || token !== undefined)
    : (typeof token !== 'string' || !token.trim())) throw new CodexProfileError('invalid_credentials');
  const model = config.model;
  const effort = config.model_reasoning_effort;
  if (model !== undefined && (typeof model !== 'string' || !model.trim())) throw new CodexProfileError('invalid_model');
  if (effort !== undefined && !isCodexReasoningEffort(effort)) throw new CodexProfileError('invalid_effort');

  const digest = createHash('sha256').update(JSON.stringify([home, binding?.instanceId, name, id, provider, model, effort,
    typeof key === 'string' ? env[key] : undefined]));
  if (catalog) digest.update(catalog);
  return {
    id, model, effort, signature: digest.digest('hex'),
    async checkBinary(bin: string) {
      const { capability } = await probeCodexProfileCapability({
        cliId: 'codex', cliRuntime: { executable: bin }, probeBaseEnv: env,
      }, home);
      if (capability.format !== 'files') throw new CodexProfileError('unsupported_profile_format');
    },
    isolate(directory: string) {
      const target = join(directory, 'codex-home');
      mkdirSync(target, { mode: 0o700 });
      const settings: Record<string, unknown> = { model_provider: id, model_providers: { [id]: provider } };
      if (catalog) {
        settings.model_catalog_json = join(target, 'models.json');
        writeFileSync(join(target, 'models.json'), catalog, { mode: 0o600 });
      }
      writeFileSync(join(target, 'config.toml'), stringify(settings), { mode: 0o600 });
      const child = { ...env, CODEX_HOME: target } as NodeJS.ProcessEnv;
      delete child.BOTMUX_MCP_GATEWAY_REQUIRED;
      delete child.BOTMUX_MCP_GATEWAY_SOCKET;
      return { env: child };
    },
  };
}
