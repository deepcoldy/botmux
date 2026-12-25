import { ensureHc, probeHcAvailability } from '../setup/ensure-hc.js';
import { hcEmbeddedAsset } from '../setup/hc-embedded-asset.js';
import { isStandaloneBinary } from '../core/self-spawn.js';

/** Prove that a standalone binary can release and execute its embedded hc. */
export async function runHcSmoke(): Promise<{ bin: string; version: string }> {
  if (isStandaloneBinary()) {
    if (!hcEmbeddedAsset) throw new Error('standalone binary has no embedded herdr-core asset');
    const { materializeEmbeddedHc } = await import('../setup/hc-prebuilt.js');
    const released = await materializeEmbeddedHc();
    if (!released.ok) throw new Error(released.reason);
    const availability = probeHcAvailability({ env: { ...process.env, BOTMUX_HC_BIN: released.bin } });
    if (!availability.ok) throw new Error(availability.reason);
    return { bin: availability.bin, version: availability.version };
  }
  const availability = await ensureHc({ allowDownload: false });
  if (!availability.ok) throw new Error(availability.reason);
  return { bin: availability.bin, version: availability.version };
}
