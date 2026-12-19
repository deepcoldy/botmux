/** Private host configuration, independent of command/identity declarations. */
export interface BytedcliHostApiProxyRoute {
  readonly hostname: string;
  readonly proxy: string;
}

export interface BytedcliHostApiDirectRoute {
  readonly hostname: string;
  readonly family: 4 | 6;
}

/** Explicit host-only direct dialing; no URL, credentials or DNS override can
 * come from the Agent. Other hosts retain their existing proxy selection. */
export function parseBytedcliHostApiDirectRoutes(value: string | undefined): readonly BytedcliHostApiDirectRoute[] {
  if (!value) return Object.freeze([]);
  try {
    if (value.length > 32_768) throw Error();
    const input: unknown = JSON.parse(value);
    if (!Array.isArray(input) || input.length > 32) throw Error();
    const hosts = new Set<string>();
    return Object.freeze(input.map(item => {
      if (!item || typeof item !== 'object' || Array.isArray(item)
        || Object.keys(item).some(key => !['hostname', 'family'].includes(key))
        || typeof item.hostname !== 'string' || ![4, 6].includes(item.family)) throw Error();
      const hostname = item.hostname.toLowerCase();
      if (hostname.length > 253 || !hostname.split('.').every((label: string) =>
        /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) || hosts.has(hostname)) throw Error();
      hosts.add(hostname);
      return Object.freeze({ hostname, family: item.family as 4 | 6 });
    }));
  } catch { throw new Error('invalid host API direct routes'); }
}

export function parseBytedcliHostApiProxyRoutes(value: string | undefined): readonly BytedcliHostApiProxyRoute[] {
  if (!value) return Object.freeze([]);
  try {
    if (value.length > 32_768) throw Error();
    const input: unknown = JSON.parse(value);
    if (!Array.isArray(input) || input.length > 32) throw Error();
    const hosts = new Set<string>();
    return Object.freeze(input.map(item => {
      if (!item || typeof item !== 'object' || Array.isArray(item)
        || Object.keys(item).some(key => !['hostname', 'proxy'].includes(key))
        || typeof item.hostname !== 'string' || typeof item.proxy !== 'string') throw Error();
      const hostname = item.hostname.toLowerCase();
      if (hostname.length > 253 || !hostname.split('.').every((label: string) =>
        /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) || hosts.has(hostname)) throw Error();
      const proxy = new URL(item.proxy);
      if (!['http:', 'https:'].includes(proxy.protocol) || !proxy.hostname || proxy.pathname !== '/'
        || proxy.search || proxy.hash || /[\s\x00-\x1f\x7f]/.test(item.proxy)) throw Error();
      hosts.add(hostname);
      return Object.freeze({ hostname, proxy: item.proxy });
    }));
  } catch {
    // The value can contain proxy authentication; never attach it as a cause.
    throw new Error('invalid host API proxy routes');
  }
}
