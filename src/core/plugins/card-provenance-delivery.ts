/**
 * Deliver a card-sender provenance write from a short-lived `botmux send` CLI
 * process to the store the long-lived host daemon reads at click time.
 *
 * In the common same-HOME fleet layout the CLI and daemon share
 * `~/.botmux/card-action-provenance.sqlite`, so a direct store write works.
 * In managed local-isolated / remote workers the CLI runs with a disjoint
 * HOME/filesystem (bwrap / seatbelt / remote host); its local SQLite row is
 * invisible to the host daemon that receives `card.action.trigger`. For those
 * topologies the write is first sent over the authenticated session daemon IPC
 * (`POST /api/sessions/:sessionId/card-provenance-record`), which the host
 * daemon applies to its own singleton store. The direct local store is the
 * fallback when no IPC endpoint/session is available or the IPC call fails
 * (standalone CLI, older daemon without the route).
 *
 * The write is best-effort at every call site: failure must never break the
 * already-completed card delivery, and the click path fails closed to the
 * built-in fallback when no host-visible record exists.
 */
import type {
  CardActionProvenanceRecordResult,
  CardActionProvenanceSource,
  CardActionProvenanceStore,
} from './card-action-provenance.js';
import { getCardActionProvenanceStore } from './card-action-provenance.js';

export const CARD_PROVENANCE_IPC_ROUTE = 'card-provenance-record' as const;
export const CARD_PROVENANCE_IPC_TIMEOUT_MS = 4_000;

export interface CardProvenanceWriteInput {
  messageId: string;
  larkAppId: string;
  pluginId: string;
  source: CardActionProvenanceSource;
  // NOTE: no `rebind` here. Ownership rebinding after a verified replacement
  // card is an in-process gateway→daemon-store invariant and must never be
  // reachable from the session-CLI IPC principal (see the
  // card-provenance-record route's trust boundary).
}

/** Minimal IPC poster shape; cli.ts passes its `postSessionCliIpc` helper. */
export type CardProvenanceIpcPoster = (
  ipcPort: number,
  sessionId: string,
  route: typeof CARD_PROVENANCE_IPC_ROUTE,
  payload: Record<string, unknown>,
  signal?: AbortSignal,
) => Promise<Response>;

export interface DeliverCardProvenanceDeps {
  /** Resolved daemon IPC TCP port (env or discovery). */
  ipcPort?: number;
  /** Session id owning the send (IPC route is session-scoped). */
  sessionId?: string;
  postIpc?: CardProvenanceIpcPoster;
  /** Store for the local fallback (tests inject a memory store). */
  localStore?: CardActionProvenanceStore;
  ipcTimeoutMs?: number;
  /** True when the ledger replay matched a pre-plugin-identity fingerprint.
   *  Such records predate provenance; the bridge restores dedupe only and must
   *  not claim a fresh owner from the retry's plugin argument. */
  legacyBridge?: boolean;
  /** Host-verifiable delivery receipt proof: the turn id and the exact
   *  canonical identity string whose SHA-256 is the turn-ledger final
   *  fingerprint for `messageId`. The IPC route verifies this against the
   *  shared host-readable ledger before writing the binding. */
  proof?: { turnId: string; identity: string };
}

export type DeliverCardProvenanceOutcome =
  | { via: 'ipc'; result?: CardActionProvenanceRecordResult }
  | { via: 'local'; result?: CardActionProvenanceRecordResult | undefined }
  | { via: 'skipped' };

export async function deliverCardActionProvenance(
  input: CardProvenanceWriteInput,
  deps: DeliverCardProvenanceDeps = {},
): Promise<DeliverCardProvenanceOutcome> {
  const messageId = input.messageId?.trim() ?? '';
  const pluginId = input.pluginId?.trim() ?? '';
  if (!messageId.startsWith('om_') || !pluginId) return { via: 'skipped' };
  if (deps.legacyBridge === true) return { via: 'skipped' };

  const payload: Record<string, unknown> = {
    messageId,
    larkAppId: input.larkAppId ?? '',
    pluginId,
    source: input.source,
    ...(deps.proof?.turnId && deps.proof.identity
      ? { turnId: deps.proof.turnId, identity: deps.proof.identity }
      : {}),
  };

  if (deps.ipcPort && deps.sessionId && deps.postIpc) {
    try {
      const response = await deps.postIpc(
        deps.ipcPort,
        deps.sessionId,
        CARD_PROVENANCE_IPC_ROUTE,
        payload,
        AbortSignal.timeout(deps.ipcTimeoutMs ?? CARD_PROVENANCE_IPC_TIMEOUT_MS),
      );
      if (response.ok) {
        const body = await response.json().catch(() => undefined) as
          | { ok?: boolean; result?: CardActionProvenanceRecordResult }
          | undefined;
        if (body?.ok) return { via: 'ipc', result: body.result };
      }
    } catch {
      // IPC unreachable / timed out / older daemon: fall through to local write.
    }
  }

  const store = deps.localStore ?? getCardActionProvenanceStore();
  const result = store.record({
    messageId,
    larkAppId: input.larkAppId ?? '',
    pluginId,
    source: input.source,
  });
  return { via: 'local', result };
}
