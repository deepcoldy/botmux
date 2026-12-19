/**
 * Cross-process crash fixture for the GDPR renewal single-flight test.
 *
 * Runs the real resolver + real bounded child runner against a blocking fake
 * DoAs script. The test SIGKILLs this driver while DoAs is still alive (DoAs is
 * spawned detached, so it survives) and then asserts the lock stays delegated
 * to the live child until that child exits.
 *
 * argv: <machineFile> <doasExecutable> <identityDirectory>
 */
import { createBytedcliGdprLeaseResolver } from '../../src/core/bytedcli-gdpr-lease.js';

const [machineFile, doasExecutable, identityDirectory] = process.argv.slice(2);
if (!machineFile || !doasExecutable || !identityDirectory) {
  console.error('gdpr-crash-victim: missing arguments');
  process.exit(64);
}
const root = machineFile.replace(/[/\\][^/\\]+$/, '');

const resolver = createBytedcliGdprLeaseResolver(machineFile, {
  doas: {
    executable: doasExecutable,
    identityDirectory,
    home: root,
    temporaryDirectory: root,
    cacheDirectory: `${root}/cache`,
    networkEnv: {},
    stillCurrent: () => true,
  },
});

resolver('gdpr', 'machine', {
  region: 'cn',
  signal: new AbortController().signal,
  recheck: async () => undefined,
})
  .then(() => process.exit(0))
  .catch((error: { code?: string }) => {
    console.error('VICTIM_ERR', error?.code ?? error);
    process.exit(2);
  });
