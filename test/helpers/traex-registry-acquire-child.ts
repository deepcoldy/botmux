/**
 * Child process for the registry relocation/migration race test.
 *
 * It resolves the domain and acquires a start slot, then prints the decision
 * as JSON. Run with `bun <this file>`; the parent test spawns several of these
 * concurrently to exercise seeding and registration under the cross-process
 * flock.
 */
import { resolveTraexRuntimeDomain } from '../../src/services/traex-runtime-domain.js';
import { acquireTraexRuntimeStart } from '../../src/services/traex-runtime-registry.js';

const home = process.env.TRAEX_TEST_HOME;
const occupantId = process.env.TRAEX_TEST_OCCUPANT;
const comboKey = process.env.TRAEX_TEST_COMBO ?? '';
const workerPid = Number(process.env.TRAEX_TEST_WORKER_PID);
const daemonPid = Number(process.env.TRAEX_TEST_DAEMON_PID);

if (!home || !occupantId || !Number.isSafeInteger(workerPid) || !Number.isSafeInteger(daemonPid)) {
  process.stderr.write('missing test env\n');
  process.exit(2);
}

const resolved = resolveTraexRuntimeDomain(home);
if (resolved.kind !== 'ready') {
  process.stderr.write(`not-ready:${resolved.reason}\n`);
  process.exit(3);
}

const decision = await acquireTraexRuntimeStart(resolved.domain, {
  occupantId,
  comboKey,
  workerPid,
  daemonPid,
});
process.stdout.write(JSON.stringify(decision));
