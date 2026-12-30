/** Durable commit fence shared by personal outbox and structural provenance. */
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { config } from '../config.js';
import { atomicWriteFileSync } from '../utils/atomic-write.js';
import { withFileLockSync } from '../utils/file-lock.js';

type TransactionState = 'prepared' | 'committed' | 'aborted';
type TransactionEntry = { state: TransactionState; updatedAt: number };
type TransactionFile = { schemaVersion: 1; transactions: Record<string, TransactionEntry> };

const TX_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
const TX_RETENTION_MS = 24 * 60 * 60 * 1000;
const MAX_TRANSACTIONS = 2_048;

function filePath(): string {
  return join(config.session.dataDir, 'owner-send-evidence-transactions.json');
}

function parse(raw: unknown, now: number): TransactionFile {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('invalid_evidence_transactions');
  const input = (raw as Record<string, unknown>).transactions;
  const transactions: TransactionFile['transactions'] = {};
  if (input && typeof input === 'object' && !Array.isArray(input)) {
    for (const [id, value] of Object.entries(input as Record<string, unknown>)) {
      if (!TX_ID_RE.test(id) || !value || typeof value !== 'object' || Array.isArray(value)) continue;
      const entry = value as Record<string, unknown>;
      if ((entry.state !== 'prepared' && entry.state !== 'committed' && entry.state !== 'aborted')
          || typeof entry.updatedAt !== 'number' || !Number.isFinite(entry.updatedAt)
          || now - entry.updatedAt > TX_RETENTION_MS) continue;
      transactions[id] = { state: entry.state, updatedAt: entry.updatedAt };
    }
  }
  return { schemaVersion: 1, transactions };
}

function read(now: number): TransactionFile {
  const path = filePath();
  if (!existsSync(path)) return { schemaVersion: 1, transactions: {} };
  return parse(JSON.parse(readFileSync(path, 'utf8')), now);
}

function mutate(transactionId: string, fn: (entry: TransactionEntry | undefined) => TransactionEntry): void {
  if (!TX_ID_RE.test(transactionId)) throw new Error('invalid_evidence_transaction');
  const path = filePath();
  const now = Date.now();
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  withFileLockSync(path, () => {
    const file = read(now);
    file.transactions[transactionId] = fn(file.transactions[transactionId]);
    const entries = Object.entries(file.transactions)
      .sort((a, b) => b[1].updatedAt - a[1].updatedAt)
      .slice(0, MAX_TRANSACTIONS);
    atomicWriteFileSync(path, JSON.stringify({ schemaVersion: 1, transactions: Object.fromEntries(entries) }), {
      mode: 0o600, durable: true,
    });
  });
}

export function prepareOwnerSendEvidenceTransaction(transactionId: string | undefined): void {
  if (!transactionId) return;
  mutate(transactionId, current => {
    if (current?.state === 'committed') return current;
    if (current?.state === 'aborted') throw new Error('evidence_transaction_aborted');
    return { state: 'prepared', updatedAt: Date.now() };
  });
}

export function commitOwnerSendEvidenceTransaction(transactionId: string | undefined): boolean {
  if (!transactionId) return true;
  try {
    mutate(transactionId, current => {
      if (current?.state === 'committed') return current;
      if (current?.state !== 'prepared') throw new Error('evidence_transaction_not_prepared');
      return { state: 'committed', updatedAt: Date.now() };
    });
    return true;
  } catch {
    return false;
  }
}

export function abortOwnerSendEvidenceTransaction(transactionId: string | undefined): void {
  if (!transactionId) return;
  try {
    mutate(transactionId, current => current?.state === 'committed'
      ? current
      : { state: 'aborted', updatedAt: Date.now() });
  } catch {
    // Prepared/unreadable transactions remain invisible to evidence readers.
  }
}

export function isOwnerSendEvidenceTransactionCommitted(transactionId: string | undefined): boolean {
  if (!transactionId) return true;
  if (!TX_ID_RE.test(transactionId)) return false;
  try {
    return read(Date.now()).transactions[transactionId]?.state === 'committed';
  } catch {
    return false;
  }
}
