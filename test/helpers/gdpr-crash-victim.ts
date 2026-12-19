/**
 * Cross-process crash fixture for the GDPR renewal single-flight test.
 *
 * Runs the real resolver + real bounded child runner against a blocking fake
 * DoAs script. The test SIGKILLs this driver while DoAs is still alive (DoAs is
 * spawned detached, so it survives) and then asserts the lock stays delegated
 * to the live child until that child exits.
 *
 * argv: <machineFile> <doasExecutable> <identityDirectory> [before|after]
 * The optional modes hold the real runner immediately before/after publishing
 * the wrapper lock claim, while the start gate itself remains production code.
 */
import { writeFileSync } from 'node:fs';
import { createBytedcliGdprLeaseResolver } from '../../src/core/bytedcli-gdpr-lease.js';
import { runBoundedBytedcliChild, type BytedcliChildInvocation } from '../../src/core/bytedcli-broker-process.js';

const [machineFile, doasExecutable, identityDirectory, holdMode] = process.argv.slice(2);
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
  ...(holdMode ? { run: (invocation: BytedcliChildInvocation) => runBoundedBytedcliChild({
    ...invocation,
    claimBeforeExec: pid => {
      const claim = invocation.claimBeforeExec;
      if (!claim) throw new Error('missing production lock claim');
      if (holdMode === 'after') claim(pid);
      writeFileSync(`${root}/gate-${holdMode}`, String(pid));
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5000);
      if (holdMode === 'before') claim(pid);
    },
  }) } : {}),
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
