import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { parseDingtalkRuntimeConfig } from '../contract/runtime-config.js';
import { dingtalkRoot, dingtalkPrivateDirectoryExists, readDingtalkPrivateText } from './discovery.js';

/** CLI configured-host probe is independent of desired-state health: a damaged
 * intent file must not make a DingTalk-only host appear never configured. */
export function hasParsableDingtalkConfig(root = dingtalkRoot()): boolean {
  try {
    const directory = join(root, 'connections');
    if (!dingtalkPrivateDirectoryExists(root) || !dingtalkPrivateDirectoryExists(directory, root)) return false;
    for (const entry of readdirSync(directory, {withFileTypes:true})) {
      if (!entry.isDirectory() || !/^[a-f0-9]{64}$/.test(entry.name)) continue;
      try {
        const text = readDingtalkPrivateText(join(directory,entry.name,'config.json'), root);
        if (text !== undefined) { parseDingtalkRuntimeConfig(JSON.parse(text)); return true; }
      } catch { /* Try another configured connection, without reading secrets. */ }
    }
  } catch { /* Unsafe/unreadable roots do not establish a configured host. */ }
  return false;
}
