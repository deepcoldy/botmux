import { BYTEDCLI_OPERATION_CATALOG } from './bytedcli-operation-catalog.js';
import {parseBytedcliCommandPath} from './bytedcli-command-path.js';
export {bytedcliPolicyArray, bytedcliCustomCommandMatches, bytedcliClassifyCommandPath, tokenizeBytedcliContent,
  bytedcliContentOffset, isBytedcliControlWord, type BytedcliFlagArity, type BytedcliPathClassification,
  bytedcliForbiddenFlags, bytedcliFallbackForbiddenFlags, bytedcliCredentialFlag, isBytedcliForbiddenParameterFlag} from './bytedcli-command-path.js';
const prefix = (a: readonly string[], b: readonly string[]) => a.length <= b.length && a.every((word, index) => b[index] === word);
export function isBytedcliConfigurableCommandPath(path: readonly string[]): boolean {
  try { parseBytedcliCommandPath(path); } catch { return false; }
  return BYTEDCLI_OPERATION_CATALOG.some(row => (row.effect === 'read' || row.effect === 'write') && row.execution !== 'host-git'
    && [row.path, ...row.aliases].some(registered => registered.length === path.length && prefix(path, registered)));
}
/** Command declarations configure the CLI grammar; dedicated API adapters
 * continue to validate their final destination and request payload. */
export function parseBytedcliCustomCommandPath(raw: unknown): readonly string[] {
  const path = parseBytedcliCommandPath(raw);
  if (isBytedcliConfigurableCommandPath(path)) {
    const native = BYTEDCLI_OPERATION_CATALOG.find(row => (row.effect === 'read' || row.effect === 'write') && row.execution !== 'host-git'
      && [row.path, ...row.aliases].some(registered => registered.length === path.length && prefix(path, registered)))!;
    return Object.freeze([...native.path]);
  }
  if (path[0] === 'skill-api') throw new Error('registered_command');
  if (BYTEDCLI_OPERATION_CATALOG.some(row => [row.path,...row.aliases].some(registered => registered.length > 0
    && (prefix(path,registered) || prefix(registered,path))))) throw new Error('registered_command');
  return path;
}
