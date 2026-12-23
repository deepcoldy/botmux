import type { larkSdk as sourceLarkSdk } from './lark-sdk.js';

// The standalone builder redirects static imports of the ESM adapter here.
// Require the adapter itself so Bun still resolves the SDK through its ESM
// entry, sharing the same instance as the daemon's direct SDK imports.
export const larkSdk: typeof sourceLarkSdk = () => {
  const adapter: typeof import('./lark-sdk.js') = require('./lark-sdk.js');
  return adapter.larkSdk();
};
