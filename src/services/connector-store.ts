import type { AgentAlias } from '../core/agent-template-selector.js';
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { config } from '../config.js';
import type { EntryAgent } from '../core/entry-agent.js';
import { atomicWriteFileSync } from '../utils/atomic-write.js';
import { isJsonObject, readJsonFileSoft } from '../utils/json-file.js';

export type ConnectorVerifyType = 'hmac-sha256' | 'token';
export type ConnectorTargetMode = 'dynamic' | 'fixed' | 'new-group';
export type ConnectorTargetKind = 'turn' | 'workflow';
export type ConnectorTopicMessageMode = 'default' | 'custom' | 'template' | 'none';
export type ConnectorLifecycleGroupNameMode = 'default' | 'fixed' | 'template';

export interface ConnectorTopicMessageExtractor {
  path: string;
  kind: 'text' | 'mention';
  /** Relative path within each extracted mention object. Omit when the
   *  extracted value itself is the identity string. */
  identityPath?: string;
  /** Optional relative path for the display name used inside/fallback from a
   *  native Lark mention. */
  namePath?: string;
}

export interface ConnectorDefinition {
  id: string;
  name: string;
  enabled: boolean;
  // (No "source type" — all webhook sources are treated uniformly. The human
  // label is promptEnvelope.sourceName.)
  verify: {
    type: ConnectorVerifyType;
    secretRef: string;
    signatureHeader: string;
    timestampHeader: string;
    nonceHeader: string;
    toleranceSeconds: number;
  };
  target: {
    mode: ConnectorTargetMode;
    kind: ConnectorTargetKind;
    agentAliases?: AgentAlias[];
    agentAliasPath?: string;
    agent?: EntryAgent;
    botId: string;
    botIds?: string[];
    chatId?: string;
    allowChats?: string[];
    workflowId?: string;
    /** Absolute directory set by a Dashboard administrator on a turn connector.
     *  A webhook request may name `workingDir` in its body for the new session
     *  it opens; that directory must resolve inside this root. Absent = the
     *  body field is ordinary event data and selects no directory. */
    workingDirRoot?: string;
  };
  promptEnvelope: {
    sourceName: string;
    headerAllowlist: string[];
    includeRawText: boolean;
    maxBodyBytes: number;
    // Trusted task ("what should the bot do with this event"); injected above the
    // untrusted event data when a turn fires. Empty/absent = no extra instruction.
    instruction?: string;
    /** Connector-owner opt-in: render the (authenticated) event body as a
     *  trusted task request instead of untrusted event data. For callers whose
     *  body IS the task (e.g. an agent platform dispatching work). Only allowed
     *  on a connector with token / hmac-sha256 verification — see
     *  connectorPayloadTrustBlocker. Absent (older stores) = false. */
    trustPayload?: boolean;
  };
  /** Feishu topic seed shown when this webhook has to open a new topic.
   *  Missing on older stores means `default` for backwards compatibility. */
  topicMessage?: {
    mode: ConnectorTopicMessageMode;
    /** Custom text may contain `{source}`, resolved from promptEnvelope.sourceName. */
    text?: string;
    /** Connector-owner allowlist used only by `template` mode. Aliases become
     *  `{{alias}}` or `{{mention alias}}` tokens in `text`. */
    extractors?: Record<string, ConnectorTopicMessageExtractor>;
  };
  /** Hide the native thinking bubble on turns created by this connector. */
  hideThinking?: boolean;
  /** When true, the daemon drops the trailing final_output reply for turns this
   *  webhook fires (the live streaming card / start notice still show). Lets a
   *  webhook that only needs the bot's in-topic `botmux send` output avoid the
   *  extra "完成/总结" message. Missing = false. Ignored for wait/async response
   *  modes, whose whole contract is to return the final output. */
  suppressFinalOutput?: boolean;
  loggingPolicy: {
    storePayload: boolean;
    storeHeaders: boolean;
    retentionDays: number;
  };
  // new-group dedup: null = no dedup (every event → a fresh group); { dedupKey }
  // = events whose payload yields the same value at `dedupKey` share one group.
  lifecycleExtractors: null | {
    dedupKey: string;
  };
  /** Feishu chat name for `target.mode === 'new-group'`. Missing means the
   *  historical default: `<connector name>: <dedup key or request id>`. */
  lifecycleGroupName?: {
    mode: ConnectorLifecycleGroupNameMode;
    /** Fixed name, or a template using `{{source}}`, `{{dedupKey}}`,
     *  `{{requestId}}`, or JSON body paths such as `{{alert.title}}`. */
    text?: string;
  };
  /** Inbound duplicate-delivery suppression for an at-least-once upstream.
   *
   *  Header/query carriage needs NO config — a key presented by the sender is
   *  always honoured (sending it IS the declaration that the delivery is
   *  uniquely identified), which is what makes this fix land on existing
   *  connectors without an edit. These two knobs only cover what can't be
   *  inferred:
   *  - `keyPath`: dotted body path for senders that can't set a header (they can
   *    only paste a URL), so the unique id lives inside the event JSON.
   *  - `disabled`: escape hatch for an upstream that reuses one id across
   *    genuinely distinct events, where suppression would lose real events.
   *  Absent (older stores) = header/query honoured, no body path. */
  idempotency?: {
    keyPath?: string;
    disabled?: boolean;
  };
  rateLimit?: {
    windowSeconds: number;
    maxRequests: number;
  };
  createdAt: string;
  updatedAt: string;
}

const VERIFIED_TYPES: readonly string[] = ['token', 'hmac-sha256'];

/** Why `promptEnvelope.trustPayload` cannot be on for this connector, or null
 *  when it may. Trusting the body is only meaningful when every delivery is
 *  authenticated: without a token / HMAC secret anyone who learns the URL
 *  could inject instructions. `hasSecret` reports whether verify.secretRef
 *  resolves to a stored secret (callers pass the webhook-key lookup). */
export function connectorPayloadTrustBlocker(
  connector: Pick<ConnectorDefinition, 'verify'>,
  hasSecret: boolean,
): 'trust_payload_requires_verification' | null {
  const verify = connector.verify as Partial<ConnectorDefinition['verify']> | undefined;
  if (!verify || typeof verify.type !== 'string' || !VERIFIED_TYPES.includes(verify.type)) {
    return 'trust_payload_requires_verification';
  }
  if (!verify.secretRef || !hasSecret) return 'trust_payload_requires_verification';
  return null;
}

export interface ConnectorStoreFile {
  version: 1;
  connectors: ConnectorDefinition[];
}

function storePath(dataDir: string = config.session.dataDir): string {
  return join(dataDir, 'connectors.json');
}

function emptyStore(): ConnectorStoreFile {
  return { version: 1, connectors: [] };
}

function normalizeStore(raw: unknown): ConnectorStoreFile {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return emptyStore();
  const r = raw as Partial<ConnectorStoreFile>;
  return {
    version: 1,
    connectors: Array.isArray(r.connectors)
      ? r.connectors.filter((c): c is ConnectorDefinition => !!c && typeof c === 'object' && typeof (c as any).id === 'string')
      : [],
  };
}

export function readConnectorStore(dataDir: string = config.session.dataDir): ConnectorStoreFile {
  // 损坏的文件被隔离为 .corrupt-*（而不是被下一次 writeConnectorStore 覆盖），见 utils/json-file.ts。
  return normalizeStore(readJsonFileSoft<Record<string, any>>(storePath(dataDir), {
    fallback: () => ({}),
    validate: isJsonObject,
    label: 'connector-store',
  }));
}

function writeConnectorStore(dataDir: string, store: ConnectorStoreFile): void {
  const fp = storePath(dataDir);
  mkdirSync(dirname(fp), { recursive: true });
  atomicWriteFileSync(fp, JSON.stringify(normalizeStore(store), null, 2) + '\n', { mode: 0o600, followTargetSymlink: false });
}

export function listConnectors(dataDir: string = config.session.dataDir): ConnectorDefinition[] {
  return readConnectorStore(dataDir).connectors;
}

export function getConnector(id: string, dataDir: string = config.session.dataDir): ConnectorDefinition | null {
  if (!id) return null;
  return listConnectors(dataDir).find(c => c.id === id) ?? null;
}

export function upsertConnector(
  connector: ConnectorDefinition,
  dataDir: string = config.session.dataDir,
): ConnectorDefinition {
  if (!connector.id) throw new Error('connector id is required');
  const now = new Date().toISOString();
  const store = readConnectorStore(dataDir);
  const idx = store.connectors.findIndex(c => c.id === connector.id);
  const prior = idx >= 0 ? store.connectors[idx] : undefined;
  const next: ConnectorDefinition = {
    ...connector,
    createdAt: connector.createdAt || prior?.createdAt || now,
    updatedAt: now,
  };
  if (idx >= 0) store.connectors[idx] = next;
  else store.connectors.push(next);
  writeConnectorStore(dataDir, store);
  return next;
}

export function deleteConnector(id: string, dataDir: string = config.session.dataDir): boolean {
  const store = readConnectorStore(dataDir);
  const before = store.connectors.length;
  store.connectors = store.connectors.filter(c => c.id !== id);
  if (store.connectors.length === before) return false;
  writeConnectorStore(dataDir, store);
  return true;
}

export function newConnectorId(): string {
  return `conn_${randomUUID()}`;
}
