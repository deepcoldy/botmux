import { isAbsolute } from 'node:path';
import { isMap, isScalar, parseDocument } from 'yaml';

export interface SkillRegistry {
  latest: string[];
  publish: string[];
}

export interface SkillSource {
  registry: string;
  name: string;
  baseVersion: string;
}

export interface SkillPublication extends SkillSource {
  targetId: string;
  version: string;
  latestVersion?: string;
  companionSha256?: string;
  syncFailures?: number;
  status: 'pending' | 'publishing' | 'syncing' | 'published' | 'source_updated' | 'failed' | 'interrupted' | 'local_changed' | 'canceled';
  reason?: 'lookup_failed' | 'publish_failed' | 'snapshot_unavailable';
}

export function publicationPending(publication: SkillPublication): boolean {
  return ['pending', 'publishing', 'syncing'].includes(publication.status);
}

const registryName = /^[a-z0-9][a-z0-9-]{0,47}$/;
const skillName = /^[a-z0-9][a-z0-9-]{0,63}$/;
export const stableVersion = /^(0|[1-9]\d{0,15})\.(0|[1-9]\d{0,15})\.(0|[1-9]\d{0,15})$/;

export function normalizeSkillRegistries(raw: unknown): Record<string, SkillRegistry> | undefined {
  const invalid = () => new Error('invalid_skill_registries');
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || Object.keys(raw).length > 8) throw invalid();
  const entries = Object.entries(raw).sort(([a], [b]) => a.localeCompare(b));
  const command = (value: unknown, placeholders: string[]): string[] => {
    if (!Array.isArray(value) || !value.length || value.length > 24
      || value.some(arg => typeof arg !== 'string' || arg.length > 1024 || arg.includes('\0'))
      || !isAbsolute(value[0]) || /[{}]/.test(value[0])) throw invalid();
    const used = new Set<string>();
    for (const arg of value.slice(1)) {
      const literal = arg.replace(/\{([a-zA-Z]+)\}/g, (_match: string, name: string) => {
        if (!placeholders.includes(name)) throw invalid();
        used.add(name);
        return '';
      });
      if (/[{}]/.test(literal)) throw invalid();
    }
    if (placeholders.some(name => !used.has(name))) throw invalid();
    return value;
  };
  if (!entries.length) return undefined;
  if (JSON.stringify(raw).length > 12 * 1024) throw invalid();
  return Object.fromEntries(entries.map(([name, entry]) => {
    if (!registryName.test(name) || !entry || typeof entry !== 'object' || Array.isArray(entry)
      || Object.keys(entry).some(key => key !== 'latest' && key !== 'publish')) throw invalid();
    return [name, {
      latest: command(entry.latest, ['name']),
      publish: command(entry.publish, ['name', 'directory', 'baseVersion', 'version']),
    }];
  }));
}

function sourceDocument(content: string) {
  const header = /^(\uFEFF?(?:[ \t]*\r?\n)*---[ \t]*\r?\n)([\s\S]*?)(^---[ \t]*(?:\r?\n|$))/m.exec(content);
  if (!header || header.index !== 0) return;
  const yaml = parseDocument(header[2]!);
  if (yaml.errors.length) return;
  const metadata = yaml.get('metadata', true);
  if (!isMap(metadata)) return;
  const source = metadata.get('source', true);
  if (!isMap(source)) return;
  return { header, yaml, metadata, source };
}

export function planSkillPublication(content: string, registries: Record<string, SkillRegistry>, targetId: string): SkillPublication | undefined {
  const parsed = sourceDocument(content);
  if (!parsed) return;
  const { source } = parsed;
  const registry = source.get('registry');
  const name = source.get('name');
  const baseVersion = source.get('baseVersion');
  if (typeof registry !== 'string' || !Object.hasOwn(registries, registry)
    || typeof name !== 'string' || !skillName.test(name)
    || typeof baseVersion !== 'string' || !stableVersion.test(baseVersion)) return;
  const parts = baseVersion.split('.');
  const version = [parts[0], parts[1], (BigInt(parts[2]!) + 1n).toString()].join('.');
  if (!stableVersion.test(version)) return;
  return { registry, name, baseVersion, targetId, version, status: 'pending' };
}

export function versionSkill(content: string, publication: SkillPublication): string {
  const parsed = sourceDocument(content);
  if (!parsed) throw new Error('invalid_skill_source');
  const { header, yaml, metadata, source } = parsed;
  for (const [map, key] of [[metadata, 'version'], [source, 'baseVersion']] as const) {
    const node = map.get(key, true);
    if (isScalar(node)) node.value = publication.version;
    else map.set(key, publication.version);
  }
  const body = yaml.toString();
  return header[1] + (header[1]!.endsWith('\r\n') ? body.replace(/\n/g, '\r\n') : body)
    + header[3] + content.slice(header[0].length);
}
