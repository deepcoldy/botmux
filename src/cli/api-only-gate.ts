/**
 * The `botmux` CLI process's transport-capability verdict for the running bot.
 *
 * Extracted from the `cli.ts` entry module so the total verdict is unit-testable
 * directly; `cli.ts` imports and calls it unchanged. It must stay read-only and
 * TOTAL (never throws, never calls `process.exit`): every Feishu-touching CLI
 * command consults it before doing anything, and an unreadable registry must
 * degrade to "unknown" so the downstream transport boundary can fail closed.
 */

import { readFileSync } from 'node:fs';
import { resolveBotsConfigFile } from '../core/config-dir.js';
import { parseBotConfigsJson } from '../setup/bot-config-editor.js';
import {
  readSendCredJsonWithRetry,
  sendCredFilePath,
  underReadIsolation,
} from '../adapters/cli/read-isolation.js';

/**
 * Read the RAW bot identity entries from the registry path the CLI is allowed
 * to consult: `BOTS_CONFIG` (exact file, top of the precedence chain) else
 * `~/.botmux/bots.json` — the same precedence as the registry loader.
 *
 * This is deliberately LENIENT (JSON array shape only, no per-bot validation),
 * unlike {@link import('../bot-registry.js').loadBotConfigs}: the gate answers
 * one question — "does this appId's entry carry `apiOnly: true`?" — from a
 * session that may have been handed a HOST-SANITIZED registry (secrets redacted
 * by an external sandbox). The strict parser rejects a redacted non-hosted
 * entry missing `larkAppSecret` (and any sibling that fails full validation),
 * which would throw away the WHOLE file and make this gate answer "not
 * apiOnly" for the very bot it exists to catch. Reading raw entries keeps the
 * verdict available in exactly that deployment shape. The strict loader remains
 * the authority for building real clients; this is only the early gate.
 *
 * Unlike `loadBotsJson()` in `cli.ts`, this THROWS on a missing/unreadable/
 * malformed file instead of calling `process.exit(1)` — the caller wraps it so
 * a denied read degrades to `false` rather than killing `botmux send`.
 */
export function readBotIdentityEntries(): Array<Record<string, any>> {
  const filePath = resolveBotsConfigFile();
  const revision = readFileSync(filePath, 'utf-8');
  return parseBotConfigsJson<Record<string, any>>(revision, filePath);
}

/** True if the running bot (by daemon-injected larkAppId) is core-only
 *  (apiOnly). Read-only + never throws: used by `botmux send` to refuse early
 *  with a clear message. Reads the registry best-effort; an apiOnly bot runs
 *  non-isolated (no Feishu secret to protect), so the registry is readable in
 *  the normal deployment. */
export function currentBotIsApiOnly(larkAppId: string): boolean {
  // Host-owned verdict for THIS process's own bot, authoritative in EVERY read
  // mode. The worker sets BOTMUX_API_ONLY=1 exactly for an apiOnly spawn (and
  // deletes it otherwise); its own invariant is that forging it can only make a
  // turn MORE restricted, never less. Honoring it here also closes the #5372
  // shape where the non-isolated registry read is denied and the config path
  // below can only answer "unknown". The appId match is essential: a
  // target-session verdict for a SIBLING app must never be answered by this
  // process's own env (assertSessionTransportOrExit calls us with other ids).
  if (process.env.BOTMUX_LARK_APP_ID === larkAppId && process.env.BOTMUX_API_ONLY === '1') {
    return true;
  }
  // Under read isolation bots.json is denied ON PURPOSE, so reading it here can
  // only ever answer "no bots at all". Letting that stand would silently turn
  // this check into a no-op for EVERY sandboxed bot — including the apiOnly
  // ones it exists to catch — and resolveManagedOriginTransport() (which
  // advertises itself as tamper-resistant) delegates its verdict here.
  //
  // The worker already hands this bot its OWN config through the designed private
  // channel: <BOT_HOME>/send-cred.json, written host-side, carrying apiOnly.
  // Take the verdict from there instead of degrading it away. Only valid for our
  // own appId — a sandboxed bot cannot see (and must not answer for) its siblings.
  // Absent key = not apiOnly: JSON.stringify drops `apiOnly: undefined`, which is
  // exactly what the worker writes for a normal transport-enabled bot.
  if (underReadIsolation()) {
    if (process.env.BOTMUX_LARK_APP_ID !== larkAppId) return false; // can't see siblings
    // BOTMUX_API_ONLY=1 for our own appId already returned true at the top.
    try {
      const credPath = sendCredFilePath(process.env.SESSION_DATA_DIR as string, larkAppId);
      return readSendCredJsonWithRetry(credPath)?.apiOnly === true;
    } catch {
      // No readable cred file: we cannot tell. Say "not apiOnly" rather than
      // crash — the transport boundary still fail-closes downstream
      // (getBotClient throws for apiOnly, and an apiOnly bot has no secret to
      // talk to Feishu with in the first place).
      return false;
    }
  }
  // Non-isolated path: a throwing, BOTS_CONFIG-aware, lenient read. The old
  // loadBotsJson() wrapper printed the read error and process.exit(1)ed, which
  // defeated this try/catch — an external sandbox denying ~/.botmux/bots.json
  // killed `botmux send` with exit 1 before the gate could answer. Any failure
  // here means "cannot tell"; return false and let the downstream transport
  // boundary fail closed.
  try {
    return readBotIdentityEntries().some(
      (b: Record<string, any>) => b?.larkAppId === larkAppId && b?.apiOnly === true,
    );
  } catch {
    return false;
  }
}
