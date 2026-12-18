declare module '@byted/tsp-creds-provider' {
  export type LarkClientAssertionTokenLike = {
    value: string;
    targetInfo?: {
      targetService: string;
      targetPrefix?: string;
    };
  };

  export type LarkCredentialsProviderInstance = {
    retrieveToken(audience: string): Promise<LarkClientAssertionTokenLike>;
    close?: () => Promise<void>;
  };

  export const LarkCredentialsProvider: {
    new (options: Record<string, unknown>): LarkCredentialsProviderInstance;
    createWithSD(options: Record<string, unknown>): Promise<LarkCredentialsProviderInstance>;
  };
}
