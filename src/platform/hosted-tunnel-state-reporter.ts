import type { BotConfig } from '../bot-registry.js';
import { normalizeOpenApiBaseUrl } from '../im/lark/open-api-base-url.js';
import type { HostedTunnelStateSnapshot } from '../im/lark/hosted/tunnel-state.js';

export interface HostedTunnelStateTarget {
  larkAppId: string;
  ipcPort: number;
}

/** Select only daemons whose current bot config is hosted on this exact origin. */
export function hostedTunnelStateTargets(
  snapshot: HostedTunnelStateSnapshot,
  configs: readonly Pick<BotConfig, 'larkAppId' | 'larkTransport'>[],
  daemons: readonly { larkAppId: string; ipcPort: number }[],
): HostedTunnelStateTarget[] {
  const hosted = new Set<string>();
  for (const config of configs) {
    const transport = config.larkTransport;
    if (transport?.mode !== 'hosted') continue;
    try {
      if (normalizeOpenApiBaseUrl(transport.platformUrl) === snapshot.platformUrl) hosted.add(config.larkAppId);
    } catch {
      // A malformed legacy row cannot acquire another platform's health signal.
    }
  }
  return daemons.flatMap(daemon => hosted.has(daemon.larkAppId)
    ? [{ larkAppId: daemon.larkAppId, ipcPort: daemon.ipcPort }]
    : []);
}

interface HostedTunnelStateReporterOptions {
  targets(snapshot: HostedTunnelStateSnapshot): readonly HostedTunnelStateTarget[];
  post(target: HostedTunnelStateTarget, snapshot: HostedTunnelStateSnapshot): Promise<unknown>;
}

/**
 * Latest-state replay plus per-daemon ordering. A failed POST does not block a
 * later snapshot; periodic replay gives newly discovered daemons a baseline.
 */
export class HostedTunnelStateReporter {
  private readonly snapshots = new Map<string, HostedTunnelStateSnapshot>();
  private readonly tails = new Map<string, Promise<void>>();

  constructor(private readonly options: HostedTunnelStateReporterOptions) {}

  update(snapshot: HostedTunnelStateSnapshot): void {
    this.snapshots.set(snapshot.platformUrl, snapshot);
    this.publish(snapshot);
  }

  replay(): void {
    for (const snapshot of this.snapshots.values()) this.publish(snapshot);
  }

  private publish(snapshot: HostedTunnelStateSnapshot): void {
    let targets: readonly HostedTunnelStateTarget[];
    try {
      targets = this.options.targets(snapshot);
    } catch {
      return; // Config/read discovery remains best-effort; the next replay retries.
    }
    for (const target of targets) {
      const previous = this.tails.get(target.larkAppId) ?? Promise.resolve();
      const next = previous
        .then(() => this.options.post(target, snapshot))
        .then(() => undefined, () => undefined);
      this.tails.set(target.larkAppId, next);
      void next.finally(() => {
        if (this.tails.get(target.larkAppId) === next) this.tails.delete(target.larkAppId);
      });
    }
  }
}
