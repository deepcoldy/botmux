import { getBytedcliOperationCatalog } from './bytedcli-operation-catalog.js';
import { currentBytedcliRegistry } from './bytedcli-registry-context.js';
import {parseBytedcliCommandPath} from './bytedcli-command-path.js';
export {bytedcliPolicyArray, bytedcliCustomCommandMatches, bytedcliClassifyCommandPath, tokenizeBytedcliContent,
  bytedcliContentOffset, isBytedcliControlWord, type BytedcliFlagArity, type BytedcliPathClassification,
  bytedcliForbiddenFlags, bytedcliFallbackForbiddenFlags, bytedcliCredentialFlag, isBytedcliForbiddenParameterFlag} from './bytedcli-command-path.js';
const prefix = (a: readonly string[], b: readonly string[]) => a.length <= b.length && a.every((word, index) => b[index] === word);
/** Preserve the catalog's closed schemas, including all aliases. */
export function parseBytedcliCustomCommandPath(raw: unknown): readonly string[] {
  const path = parseBytedcliCommandPath(raw);
  if (!currentBytedcliRegistry() && getBytedcliOperationCatalog().some(row => [row.path,...row.aliases].some(registered => registered.length > 0
    && (prefix(path,registered) || prefix(registered,path))))) throw new Error('registered_command');
  return path;
}
