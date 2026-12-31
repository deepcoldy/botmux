import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

vi.mock('@larksuiteoapi/node-sdk', () => ({
  Client: class { constructor(public opts: Record<string, unknown>) {} },
}));

import { __testOnly_resetBotRegistry, getBot, registerBot, resolveEffectiveGuestToolPolicy } from '../src/bot-registry.js';
import type { GuestToolPolicy } from '../src/core/guest-tool-policy.js';
import { hasVisitorPolicy } from '../src/core/guest-guard/visitor-policy-switch.js';
import {
  insertCardElements, patchCardStreamElement, prepareClickedCard, replaceCardElement, replyMessage, sendEphemeralCard,
  sendMessage, sendUserMessage, updateCardJson, updateCardStreamElementContent, updateCardStreamingSettings, updateMessage,
} from '../src/im/lark/client.js';

const secret = 'q7Zr2Kd9Xw4Tn8Bv5Lc3';
const leak = `password=${secret}`;
const element = { tag: 'markdown', element_id: 'body', content: leak };
const card = JSON.stringify({ schema: '2.0', body: { elements: [element] } });
let nextApp = 0;

function bot(guestToolPolicy?: GuestToolPolicy, sandbox?: 'readonly') {
  const app = `cli_egress_${nextApp++}`;
  registerBot({ larkAppId: app, larkAppSecret: 's', cliId: 'claude-code', ...(guestToolPolicy ? { guestToolPolicy } : {}), ...(sandbox ? { sandbox } : {}) });
  const writes: unknown[] = [];
  const write = async (args: unknown) => {
    writes.push(args);
    return { code: 0, data: { message_id: 'om_written' } };
  };
  getBot(app).client = {
    im: { v1: { message: { create: write, reply: write, patch: write } } },
    cardkit: { v1: { card: { settings: write, update: write }, cardElement: { content: write, patch: write, create: write, update: write } } },
    request: write,
  } as never;
  return { app, sent: () => JSON.stringify(writes) };
}

const surfaces: Record<string, (app: string) => unknown> = {
  text: app => sendMessage(app, 'oc_chat', leak),
  card: app => sendMessage(app, 'oc_chat', card, 'interactive'),
  reply: app => replyMessage(app, 'om_parent', card, 'interactive'),
  dm: app => sendUserMessage(app, 'ou_visitor', leak),
  ephemeral: app => sendEphemeralCard(app, 'oc_chat', 'ou_visitor', card),
  update: app => updateMessage(app, 'om_card', card),
  'card json': app => updateCardJson(app, 'card', 'om_card', card, 1, 'u'),
  'stream frame': app => updateCardStreamElementContent(app, 'card', 'body', leak, 1, 'u'),
  'patched element': app => patchCardStreamElement(app, 'card', 'body', { content: leak }, 1, 'u'),
  'stream summary': app => updateCardStreamingSettings(app, 'card', { streamingMode: false, sequence: 1, uuid: 'u', summary: leak }),
  'inserted element': app => insertCardElements(app, 'card', { type: 'append' }, [element], 1, 'u'),
  'replaced element': app => replaceCardElement(app, 'card', 'body', element, 1, 'u'),
};

afterEach(() => __testOnly_resetBotRegistry());

describe('credentials at the Lark write boundary', () => {
  it.each(Object.keys(surfaces))('are removed from a %s of a Bot with a visitor policy, and only there', async surface => {
    for (const policy of ['guarded', 'readonly'] as const) {
      const guarded = bot(policy);
      await surfaces[surface]!(guarded.app);
      expect(guarded.sent()).toContain('password=');
      expect(guarded.sent()).not.toContain(secret);
    }
    const open = bot();
    await surfaces[surface]!(open.app);
    expect(open.sent()).toContain(secret);
  });

  it('are removed from a card returned by a click', () => {
    const { app } = bot('guarded');
    expect(JSON.stringify(prepareClickedCard(app, JSON.parse(card)))).not.toContain(secret);
  });

  it('keeps redaction active when an explicit off policy still has a readonly sandbox', async () => {
    const restricted = bot('off', 'readonly');
    await sendMessage(restricted.app, 'oc_chat', leak);
    expect(restricted.sent()).not.toContain(secret);

    const unrestricted = bot('off');
    await sendMessage(unrestricted.app, 'oc_chat', leak);
    expect(unrestricted.sent()).toContain(secret);
  });

  it('reach the owner, who decides on the exact command, and text the owner already approved', async () => {
    const owner = bot('guarded');
    await sendUserMessage(owner.app, 'ou_owner', card, 'interactive', undefined, undefined, { toOwner: true });
    expect(owner.sent()).toContain(secret);
    const approved = bot('guarded');
    await sendMessage(approved.app, 'oc_chat', leak, 'text', undefined, undefined, { requireExactText: true });
    expect(approved.sent()).toContain(secret);
  });
});

describe('the visitor policy a process sees', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'botmux-visitor-policy-'));
    vi.stubEnv('BOTS_CONFIG', join(dir, 'bots.json'));
    vi.stubEnv('BOTMUX_GLOBAL_CONFIG_FILE', join(dir, 'config.json'));
    vi.stubEnv('BOTMUX_LARK_APP_ID', 'cli_disk');
    vi.stubEnv('BOTMUX_BOT_INDEX', undefined);
  });
  afterEach(() => { vi.unstubAllEnvs(); rmSync(dir, { recursive: true, force: true }); });
  const onDisk = (row: object) => writeFileSync(join(dir, 'bots.json'),
    JSON.stringify([{ larkAppId: 'cli_disk', larkAppSecret: 's', cliId: 'claude-code', ...row }]));

  it.each([
    [{ guestToolPolicy: 'guarded' }, 'off', 'guarded'],
    [{ guestToolPolicy: 'off' }, 'guarded', 'off'],
    [{ guestToolPolicy: 'tiered' }, 'off', 'readonly'],
    [{ sandbox: 'readonly' }, 'off', 'readonly'],
    [{}, 'guarded', 'off'],
  ] as const)('comes from bots.json %j before the spawn snapshot %s', (row, snapshot, expected) => {
    onDisk(row);
    vi.stubEnv('BOTMUX_GUEST_TOOL_POLICY', snapshot);
    expect(resolveEffectiveGuestToolPolicy('cli_disk')).toBe(expected);
  });

  it('keeps the readonly-sandbox restriction when an explicit off policy is read from disk', () => {
    onDisk({ guestToolPolicy: 'off', sandbox: 'readonly' });
    vi.stubEnv('BOTMUX_GUEST_TOOL_POLICY', 'off');
    expect(resolveEffectiveGuestToolPolicy('cli_disk')).toBe('off');
    expect(hasVisitorPolicy('cli_disk')).toBe(true);
  });

  it('falls back to this session\'s own snapshot when bots.json is out of reach', () => {
    mkdirSync(join(dir, 'bots.json'));
    vi.stubEnv('BOTMUX_GUEST_TOOL_POLICY', 'guarded');
    expect(hasVisitorPolicy('cli_disk')).toBe(true);
    expect(hasVisitorPolicy('cli_other')).toBe(false);
    vi.stubEnv('BOTMUX_GUEST_TOOL_POLICY', 'nonsense');
    expect(hasVisitorPolicy('cli_disk')).toBe(false);
  });
});
