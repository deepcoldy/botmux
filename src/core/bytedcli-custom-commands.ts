import { getBytedcliOperationCatalog } from './bytedcli-operation-catalog.js';
import { currentBytedcliRegistry } from './bytedcli-registry-context.js';
import {parseBytedcliCommandPath} from './bytedcli-command-path.js';
export {bytedcliPolicyArray, bytedcliCustomCommandMatches, bytedcliClassifyCommandPath, tokenizeBytedcliContent,
  bytedcliContentOffset, isBytedcliControlWord, type BytedcliFlagArity, type BytedcliPathClassification,
  bytedcliForbiddenFlags, bytedcliFallbackForbiddenFlags, bytedcliCredentialFlag, isBytedcliForbiddenParameterFlag} from './bytedcli-command-path.js';
const prefix = (a: readonly string[], b: readonly string[]) => a.length <= b.length && a.every((word, index) => b[index] === word);
export function isBytedcliConfigurableCommandPath(path: readonly string[]): boolean {
  try { parseBytedcliCommandPath(path); } catch { return false; }
  return getBytedcliOperationCatalog().some(row => (row.effect === 'read' || row.effect === 'write') && row.execution !== 'host-git'
    && [row.path, ...row.aliases].some(registered => registered.length === path.length && prefix(path, registered)));
}
/** Preserve the catalog's closed schemas, including all aliases. */
export function parseBytedcliCustomCommandPath(raw: unknown): readonly string[] {
  const path = parseBytedcliCommandPath(raw);
  if (isBytedcliConfigurableCommandPath(path)) {
    const native = getBytedcliOperationCatalog().find(row => (row.effect === 'read' || row.effect === 'write') && row.execution !== 'host-git'
      && [row.path, ...row.aliases].some(registered => registered.length === path.length && prefix(path, registered)))!;
    return Object.freeze([...native.path]);
  }
  if (!currentBytedcliRegistry() && path[0] === 'skill-api') throw new Error('registered_command');
  if (!currentBytedcliRegistry() && getBytedcliOperationCatalog().some(row => [row.path,...row.aliases].some(registered => registered.length > 0
    && (prefix(path,registered) || prefix(registered,path))))) throw new Error('registered_command');
  return path;
}
