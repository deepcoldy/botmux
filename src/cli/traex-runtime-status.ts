/**
 * Read-only diagnostics for the shared TRAE skills-cache start gate.
 *
 * When a start is blocked, the operator needs to know *which* physical cache
 * domain is occupied and *which* bot session owns the occupying runtime. This
 * command reads the registry without taking the write lock and prints both.
 * It never mutates a registry or releases a lease.
 */
import { resolveTraexRuntimeDomain } from '../services/traex-runtime-domain.js';
import {
  occupantLiveness,
  readTraexRuntimeOccupants,
  type TraexRuntimeOccupant,
} from '../services/traex-runtime-registry.js';

function usage(): string {
  return 'usage: botmux traex-runtime status [--json] [--trae-home <dir>]';
}

function describeOccupant(occupant: TraexRuntimeOccupant, now: number): Record<string, unknown> {
  return {
    occupantId: occupant.occupantId,
    comboKey: occupant.comboKey ? occupant.comboKey.slice(0, 12) : 'unknown',
    phase: occupant.phase,
    liveness: occupantLiveness(occupant, now),
    workerPid: occupant.workerPid,
    ...(occupant.cliPid !== undefined ? { cliPid: occupant.cliPid } : {}),
    ...(occupant.sessionId ? { sessionId: occupant.sessionId } : {}),
    ...(occupant.larkAppId ? { larkAppId: occupant.larkAppId } : {}),
    ...(occupant.snapshotDir ? { snapshotDir: occupant.snapshotDir } : {}),
    ...(occupant.fixedPath ? { fixedPath: true } : {}),
    ...(occupant.occupancyOnly ? { occupancyOnly: true } : {}),
  };
}

export async function runTraexRuntimeStatusCommand(args: string[]): Promise<number> {
  let json = false;
  let traeHome: string | undefined;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === '--json') { json = true; continue; }
    if (arg === '--trae-home') { traeHome = args[index + 1]; index += 1; continue; }
    if (arg === '-h' || arg === '--help') { process.stdout.write(`${usage()}\n`); return 0; }
    process.stderr.write(`botmux traex-runtime status: unknown argument ${arg}\n${usage()}\n`);
    return 2;
  }
  const resolution = resolveTraexRuntimeDomain(traeHome);
  if (resolution.kind !== 'ready') {
    process.stderr.write(`botmux traex-runtime status: domain unavailable (${resolution.reason}${resolution.detail ? `: ${resolution.detail}` : ''})\n`);
    return 1;
  }
  const occupants = readTraexRuntimeOccupants(resolution.domain);
  if (!occupants) {
    process.stderr.write('botmux traex-runtime status: registry unreadable\n');
    return 1;
  }
  const now = Date.now();
  const alive = occupants.filter(occupant => occupantLiveness(occupant, now) !== 'dead');
  const payload = {
    domainKey: resolution.domain.domainKey,
    skillsDir: resolution.domain.skillsDir,
    coordinationRoot: resolution.domain.coordinationRoot,
    registryPath: resolution.domain.registryPath,
    occupants: alive.map(occupant => describeOccupant(occupant, now)),
  };
  if (json) {
    process.stdout.write(`${JSON.stringify(payload)}\n`);
    return 0;
  }
  process.stdout.write(`domain ${payload.domainKey}\n`);
  process.stdout.write(`  skills ${payload.skillsDir}\n`);
  process.stdout.write(`  registry ${payload.registryPath}\n`);
  if (payload.occupants.length === 0) {
    process.stdout.write('  occupants: none\n');
    return 0;
  }
  for (const occupant of payload.occupants) {
    const owner = [occupant.larkAppId, occupant.sessionId].filter(Boolean).join('/') || 'unknown-owner';
    const pid = occupant.cliPid ?? occupant.workerPid;
    process.stdout.write(`  - ${occupant.comboKey} ${occupant.phase} pid=${pid} ${owner} ${occupant.liveness}\n`);
  }
  return 0;
}
