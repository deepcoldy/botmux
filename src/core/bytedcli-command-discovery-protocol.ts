import type { BytedcliCustomCommandRule } from './bytedcli-command-declaration.js';

export const BYTEDCLI_COMMAND_DISCOVERY_SCHEMA = 'botmux.bytedcli-command-discovery.v1';
export type BytedcliDiscoveryWarningCode = 'short_alias' | 'optional_value' | 'variadic' | 'conflicts'
  | 'complex_schema' | 'limits' | 'implied' | 'default' | 'requirements' | 'excluded_parameter';
export interface BytedcliCommandDiscovery {
  readonly schema: typeof BYTEDCLI_COMMAND_DISCOVERY_SCHEMA;
  readonly cliVersion: string;
  readonly path: readonly string[];
  readonly description: string;
  readonly parameters: NonNullable<BytedcliCustomCommandRule['parameters']>;
  readonly warnings: readonly {readonly code: BytedcliDiscoveryWarningCode; readonly parameter?: string}[];
}
