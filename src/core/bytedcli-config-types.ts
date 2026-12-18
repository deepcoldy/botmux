/** Credential-free data interpreted by the host; never executable source. */
export type BytedcliConfigExpression = unknown;
export type BytedcliConfigValueSchema = Readonly<Record<string, unknown>>;

export interface BytedcliConfiguredBusinessCommand {
  readonly readRequiresCatalogProof?: boolean;
  readonly id: string;
  readonly path: readonly string[];
  readonly aliases: readonly (readonly string[])[];
  readonly effect: 'read' | 'write';
  readonly execution: 'isolated-native' | 'host-api';
  readonly flags: Readonly<Record<string, BytedcliConfigValueSchema | true>>;
  readonly flagAliases?: Readonly<Record<string,string>>;
  readonly required: readonly string[];
  readonly positional: readonly BytedcliConfigValueSchema[];
  readonly match?: BytedcliConfigExpression;
  readonly validate?: BytedcliConfigExpression;
  readonly normalize?: Readonly<Record<string, unknown>>;
  readonly condition: string;
  readonly inputFlags: readonly string[];
  readonly requiredRuntime?: 'db-cli' | 'python3';
}

export interface BytedcliConfiguredApiCommand {
  readonly id: string;
  readonly effect: 'read' | 'write';
  readonly realm: 'bytecloud' | 'gdpr';
  readonly input: BytedcliConfigValueSchema;
  readonly validate?: BytedcliConfigExpression;
  readonly request: Readonly<Record<string, BytedcliConfigExpression>>;
  readonly invocations: readonly BytedcliConfiguredApiInvocation[];
}

export interface BytedcliConfiguredApiInvocation {
  readonly path: readonly string[];
  readonly aliases?: readonly (readonly string[])[];
  readonly flags: Readonly<Record<string, BytedcliConfigValueSchema | true>>;
  readonly required: readonly string[];
  readonly match?: BytedcliConfigExpression;
  readonly input: BytedcliConfigExpression;
  readonly argv: BytedcliConfigExpression;
  readonly jsonSource?: { readonly flag: string; readonly fileFlag?: string };
  readonly passthroughFlags?: readonly string[];
}

export interface BytedcliCommandRegistry {
  readonly schema: 'botmux.bytedcli-command-registry.v3';
  readonly cliVersion: string;
  readonly catalogVersion: string;
  readonly grammar: Readonly<Record<string, unknown>>;
  readonly business: readonly BytedcliConfiguredBusinessCommand[];
  readonly apis: readonly BytedcliConfiguredApiCommand[];
  readonly custom?: readonly {
    readonly id: string;
    readonly botAppId?: string;
    readonly declaration: import('./bytedcli-command-declaration.js').BytedcliCustomCommandRule;
  }[];
  readonly unmatched: { readonly effect: 'unknown'; readonly identity: 'actor' | 'deny' };
  /** Fingerprints let legacy clients coexist without resurrecting removed declarations. */
  readonly legacyCustomSources?: Readonly<Record<string,string>>;
  readonly legacyCustomBaseline?: Readonly<Record<string,readonly import('./bytedcli-command-declaration.js').BytedcliCustomCommandRule[]>>;
}
