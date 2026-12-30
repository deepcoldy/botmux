import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'smol-toml';
import type { CodexGateway } from '../core/codex-route-config.js';

/**
 * Codex rejects changing model_provider on resume. Keep its identity, replace
 * only the URL and credential reference, and never forward primary headers.
 * Both files are provisioned by the operator inside the selected Codex home.
 */
export function codexRouteArgs(route: CodexGateway, home: string): string[] {
  const { provider, port } = route;
  if (!/^[a-zA-Z0-9_-]{1,128}$/.test(provider) || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('Invalid Codex gateway');
  }
  const config = parse(readFileSync(join(home, 'config.toml'), 'utf8'));
  const providers = config.model_providers as Record<string, Record<string, unknown>> | undefined;
  const current = providers?.[provider];
  const auth = current?.auth as Record<string, unknown> | undefined;
  if (config.model_provider !== provider || !current || current.wire_api !== 'responses'
    || Object.keys(current).some(key => !['name', 'base_url', 'wire_api', 'auth'].includes(key))
    || auth?.command !== 'cat' || Object.keys(auth).some(key => !['command', 'args'].includes(key))) {
    throw new Error('Codex alternate gateway requires a matching Responses provider with file authentication');
  }
  const key = join(home, 'botmux-route.key');
  const catalog = join(home, 'botmux-route-models.json');
  if (!statSync(key).isFile() || !statSync(catalog).isFile()) throw new Error('Missing Codex gateway files');
  const prefix = 'model_providers.' + provider;
  return [
    '-c', prefix + '.base_url=' + JSON.stringify('http://127.0.0.1:' + port + '/v1'),
    '-c', prefix + '.auth.args=' + JSON.stringify([key]),
    '-c', 'model_catalog_json=' + JSON.stringify(catalog),
  ];
}
