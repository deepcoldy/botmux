/**
 * Group mentions between same-host WeCom bots (gateway/mention-relay.ts,
 * bridge/mention-delivery.ts, bridge/peer.ts `mention`): the pure rules, then
 * real bridges with real configuration files and an in-process peer channel
 * between them. The platform delivers neither a bot's mention nor a bot's
 * message to another bot, so a reply that mentions a peer is handed over here.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { wecomPeerAccepts } from '../src/im/wecom/config/peer-trust.js';
import { wecomConfigId } from '../src/im/wecom/config/discovery.js';
import { wecomBotRoot, wecomMentionGroupKey, WECOM_RUNTIME_EVIDENCE_MS } from '../src/im/wecom/config/runtime.js';
import { parseWecomConfig } from '../src/im/wecom/config/config.js';
import { WecomBridge, type WecomBridgePolicy } from '../src/im/wecom/gateway/bridge.js';
import {
  findWecomMentions,
  splitWecomMentionBudget,
  wecomMentionAck,
  wecomMentionNotice,
  wecomMentionPeersLine,
  wecomMentionRelayLine,
  wecomMentionReplyPrefix,
  WECOM_MENTION_BUSY_RETRY_DELAYS_MS,
  WECOM_MENTION_CHAIN_BUDGET,
  WECOM_MENTION_DEADLINE_MS,
  WECOM_MENTION_RETRY_DELAYS_MS,
  WECOM_MENTION_TEXT_MAX,
} from '../src/im/wecom/gateway/mention-relay.js';
import { pruneWecomState, WECOM_DEDUPE_RETENTION_MS, WECOM_TASK_RETENTION_MS } from '../src/im/wecom/gateway/bridge/prune.js';
import { WECOM_SILENT_TURN_CLOSE } from '../src/im/wecom/gateway/bridge/answer-delivery.js';
import { wecomPeerControl, type NativePeerRequest } from '../src/im/wecom/gateway/native-peers.js';
import { CoreRejectedError } from '../src/im/wecom/gateway/core-client.js';
import { invalidateCustomizationCache, setPromptOverride } from '../src/services/customization-store.js';
import { blockWecomStateWrites } from './helpers/wecom-state-writes.js';
import type { WecomInboundMessage } from '../src/im/wecom/protocol/types.js';
import type { TriggerRequest, TriggerResponse } from '../src/services/trigger-types.js';
import type { NativeGatewaySendKind, NativeGatewaySendSnapshot } from '../src/core/native-gateway-contract.js';

describe('which peers a reply mentions', () => {
  const names = ['评审机器人', '测试机器人', '评审机器人二号'];

  it('takes a mention at the start of a line, in order, once each', () => {
    const text = '已修复。\n@评审机器人 请看一下\n  @测试机器人，补一条用例\n@评审机器人 再看一次';
    expect(findWecomMentions(text, names)).toEqual(['评审机器人', '测试机器人']);
  });

  it('takes several mentions in a row at the start of a line', () => {
    expect(findWecomMentions('@评审机器人 @测试机器人 一起看看', names)).toEqual(['评审机器人', '测试机器人']);
  });

  // Mutation: dropping the longest-first order turns this red (the shorter name would match the prefix).
  // Mutation: trying the names in their given order instead of the longest first turns this red.
  it('takes the longer of two names where the shorter one is followed by a space', () => {
    expect(findWecomMentions('@Code Bot Pro 请看', ['Code Bot', 'Code Bot Pro'])).toEqual(['Code Bot Pro']);
  });

  it('prefers the longer name, and needs a space, punctuation or the end after a name', () => {
    expect(findWecomMentions('@评审机器人二号 你来', names)).toEqual(['评审机器人二号']);
    expect(findWecomMentions('@评审机器人请看', names)).toEqual([]);
    expect(findWecomMentions('@评审机器人', names)).toEqual(['评审机器人']);
  });

  it('ignores a mention inside a sentence, in inline code or in a fenced code block', () => {
    const text = '我已经 @评审机器人 过了\n`@测试机器人 x`\n```\n@测试机器人 不算\n```\n~~~\n@评审机器人 也不算\n~~~';
    expect(findWecomMentions(text, names)).toEqual([]);
  });

  it('never returns this bot itself, and still sees the mentions after it', () => {
    expect(findWecomMentions('@编码机器人 @评审机器人 看看', names, '编码机器人')).toEqual(['评审机器人']);
  });
});

describe('how a chain\'s budget is split', () => {
  it('hands over as many targets as the budget allows, each taking one, and splits the rest', () => {
    expect(splitWecomMentionBudget(5, 1)).toEqual([4]);
    expect(splitWecomMentionBudget(5, 2)).toEqual([2, 1]);
    expect(splitWecomMentionBudget(2, 3)).toEqual([0, 0]);
    expect(splitWecomMentionBudget(0, 2)).toEqual([]);
  });

  // The property the chain limit rests on: a chain never makes more hand-overs than its budget, however it branches.
  it('never lets a chain make more hand-overs than its budget, whatever each reply mentions', () => {
    const handOvers = (budget: number, fanOut: number[]): number => {
      const shares = splitWecomMentionBudget(budget, fanOut[0] ?? 0);
      return shares.length + shares.reduce((sum, share) => sum + handOvers(share, fanOut.slice(1)), 0);
    };
    for (const fanOut of [[1, 1, 1, 1, 1, 1, 1], [3, 3, 3, 3], [2, 2, 2, 2, 2], [5, 5], [1, 4, 2, 3]]) {
      expect(handOvers(WECOM_MENTION_CHAIN_BUDGET, fanOut)).toBeLessThanOrEqual(WECOM_MENTION_CHAIN_BUDGET);
    }
    expect(handOvers(WECOM_MENTION_CHAIN_BUDGET, [1, 1, 1, 1, 1, 1, 1])).toBe(WECOM_MENTION_CHAIN_BUDGET);
  });
});

describe('the same-host trust rule for mentions', () => {
  // Mutation: dropping the botToBotMention check (or applying it to every operation) turns this red.
  it('requires both sides to switch botToBotMention explicitly on; unset is off', () => {
    const source = { allowedUsers: ['alice'], botToBotMention: true as const };
    // Either side explicitly off refuses mention, but leaves other operations alone.
    expect(wecomPeerAccepts({ target: { allowedUsers: ['alice'], botToBotMention: false }, source, sameConnection: false, operation: 'mention' })).toBe(false);
    expect(wecomPeerAccepts({ target: { allowedUsers: ['alice'], botToBotMention: true }, source: { ...source, botToBotMention: false }, sameConnection: false, operation: 'mention' })).toBe(false);
    expect(wecomPeerAccepts({ target: { allowedUsers: ['alice'], botToBotMention: false }, source, sameConnection: false, operation: 'fallback' })).toBe(true);
    // Unset on either side is the default-off state.
    expect(wecomPeerAccepts({ target: { allowedUsers: ['alice'] }, source, sameConnection: false, operation: 'mention' })).toBe(false);
    expect(wecomPeerAccepts({ target: { allowedUsers: ['alice'], botToBotMention: true }, source: { allowedUsers: ['alice'] }, sameConnection: false, operation: 'mention' })).toBe(false);
    // Both explicitly on accepts.
    expect(wecomPeerAccepts({ target: { allowedUsers: ['alice'], botToBotMention: true }, source, sameConnection: false, operation: 'mention' })).toBe(true);
    // The directory switch is independent of the mention switch.
    expect(wecomPeerAccepts({ target: { allowedUsers: ['alice'], botToBotMention: true }, source, sameConnection: false, operation: 'directory' })).toBe(true);
  });
});

// ── Real bridges on one host ──────────────────────────────────────────────

const dirs: string[] = [];
afterEach(() => {
  vi.useRealTimers();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

interface Connection {
  id: string;
  name: string;
  file: string;
  write(native: Record<string, unknown>, allowedUsers?: string[]): void;
  policy(): WecomBridgePolicy;
  /** Settings this bot's gateway runs with on top of its configuration file. */
  override(extra: Partial<WecomBridgePolicy>): void;
  online(phase?: string): string;
  groups(): Record<string, number> | undefined;
}

function host() {
  const root = mkdtempSync(join(tmpdir(), 'wecom-mention-'));
  dirs.push(root);
  const files: string[] = [];
  const connection = (key: string, port: number, allowedUsers: string[]): Connection => {
    const file = join(root, `${key}.json`);
    const name = `${key} bot`;
    files.push(file);
    writeFileSync(join(root, 'config-registry.json'), JSON.stringify({ version: 1, paths: files }));
    let users = allowedUsers;
    const write = (native: Record<string, unknown>, next = users) => {
      users = next;
      writeFileSync(file, JSON.stringify({ botId: `${key}-bot`, displayName: name, secretEnv: 'FAKE_WECOM_SECRET', coreUrl: `http://127.0.0.1:${port}`, allowedUsers: users, native }));
    };
    write({ botToBotMention: true });
    const id = wecomConfigId(file);
    let extra: Partial<WecomBridgePolicy> = {};
    return {
      id,
      name,
      file,
      write,
      groups: () => undefined,
      override: next => { extra = next; },
      online(phase = 'running') {
        const dir = wecomBotRoot(`${key}-bot`, root);
        mkdirSync(dir, { recursive: true });
        const record = join(dir, 'runtime.json');
        writeFileSync(record, JSON.stringify({
          version: 1, configId: id, pid: process.pid, processStart: 'fixture', instanceId: 'fixture',
          control: { port: port + 100, instanceId: 'fixture' }, connection: 'connected', phase, updatedAt: Date.now(),
          mentionGroups: Object.fromEntries(Object.entries(this.groups() ?? {})
            .map(([group, at]) => [wecomMentionGroupKey(id, group), at])),
        }));
        return record;
      },
      policy: () => {
        const config = parseWecomConfig(JSON.parse(readFileSync(file, 'utf8')));
        return { ...config.native, sessionMode: config.sessionMode, sessionModeEpoch: config.sessionModeEpoch, allowedUsers: config.allowedUsers, blockedUsers: config.blockedUsers, workingDirectory: root, disableStreamingCard: true, ...extra };
      },
    };
  };
  return { root, connection };
}

const groupMessage = (id: string, text = 'question', userId = 'alice', conversationId = 'room'): WecomInboundMessage =>
  ({ messageId: id, userId, conversationId, chatType: 'group', text, attachments: [], replyContext: { requestId: id } });

type Event =
  | { bot: string; kind: 'reply'; text: string }
  | { bot: string; kind: 'send'; to: string; text: string }
  | { bot: string; kind: 'peer'; to: string; body: NativePeerRequest };

/**
 * A fake core whose turns answer with the next queued reply (or stay running
 * while none is queued). Every request it was asked to run is kept. Its latest
 * turn's model can also send messages itself (`botmux send`), which the
 * gateway takes while the turn runs.
 */
function fakeCore() {
  const requests: TriggerRequest[] = [];
  const answers: string[] = [];
  const done = new Map<string, string>();
  const pendingSends = new Map<string, NativeGatewaySendSnapshot[]>();
  let turns = 0;
  let sendIds = 0;
  return {
    requests,
    answer: (text: string) => { answers.push(text); },
    modelSend: (kind: NativeGatewaySendKind, text: string) => {
      const queue = pendingSends.get(`turn-${turns}`) ?? [];
      queue.push({ id: `send-${++sendIds}`, kind, text });
      pendingSends.set(`turn-${turns}`, queue);
    },
    core: {
      sends: vi.fn(async (_sid: string, triggerId: string) => [...(pendingSends.get(triggerId) ?? [])]),
      settleSend: vi.fn(async (_sid: string, settlement: { triggerId: string; id: string }) => {
        const queue = pendingSends.get(settlement.triggerId) ?? [];
        const index = queue.findIndex(send => send.id === settlement.id);
        if (index >= 0) queue.splice(index, 1);
        return index >= 0;
      }),
      trigger: vi.fn(async (request: TriggerRequest): Promise<TriggerResponse> => {
        requests.push(request);
        turns += 1;
        return { ok: true, triggerId: `turn-${turns}`, target: { kind: 'turn', sessionId: request.target.sessionId ?? `sid-${turns}` } };
      }),
      result: vi.fn(async (_sid: string, triggerId: string): Promise<TriggerResponse> => {
        if (!done.has(triggerId) && answers.length) {
          done.set(triggerId, answers.shift()!);
        }
        const content = done.get(triggerId);
        return content === undefined ? { ok: true, state: 'running' } : { ok: true, state: 'completed', output: { content } };
      }),
      interrupt: vi.fn(async () => {}),
    },
  };
}

function network(count = 2) {
  const h = host();
  const keys = ['source', 'target', 'third'].slice(0, count);
  const connections = keys.map((key, index) => h.connection(key, 19700 + index * 10, ['alice', 'bob']));
  const events: Event[] = [];
  const bridges = new Map<string, WecomBridge>();
  /** Per target bot: replace how its peer channel answers (default: the real bridge). */
  const channel = new Map<string, (body: NativePeerRequest) => Promise<Record<string, unknown>>>();
  const cores = new Map<string, ReturnType<typeof fakeCore>>();
  const make = (connection: Connection): WecomBridge => {
    const key = connection.name;
    const core = cores.get(key) ?? fakeCore();
    cores.set(key, core);
    const bridge = new WecomBridge({
      botId: `${connection.name.split(' ')[0]}-bot`, connectionId: connection.id, allowedUsers: ['alice', 'bob'],
      policy: connection.policy, peerRoot: h.root,
      onGroupInput: () => { connection.online(); },
      stateFile: join(h.root, `${connection.name.split(' ')[0]}-state.json`),
      transport: {
        reply: async (_message, text) => { events.push({ bot: key, kind: 'reply', text }); },
        send: async (to, text) => { events.push({ bot: key, kind: 'send', to, text }); },
      },
      core: core.core,
      peerRequest: async (peerId, body) => {
        const target = connections.find(c => c.id === peerId)!;
        if (body.operation === 'mention') {
          events.push({ bot: key, kind: 'peer', to: target.name, body });
        }
        // As the real channel: a peer whose gateway is not running is not asked.
        wecomPeerControl(peerId, h.root);
        const custom = channel.get(target.name);
        return custom ? custom(body) : bridges.get(target.name)!.receivePeer(body);
      },
    });
    connection.groups = () => bridge.state.native?.seenGroups;
    bridges.set(key, bridge);
    return bridge;
  };
  for (const connection of connections) {
    connection.online();
    make(connection);
  }
  const bot = (index: number) => bridges.get(connections[index].name)!;
  const state = (index: number) => JSON.parse(readFileSync(join(h.root, `${keys[index]}-state.json`), 'utf8'));
  const tasks = (index: number) => Object.values(state(index).tasks) as any[];
  /** Somebody writes to the bot in the group (a gateway command, so no task stays open). */
  const greet = async (index: number, conversationId = 'room') => bot(index).receive(groupMessage(`hello-${index}-${conversationId}`, '/help', 'alice', conversationId));
  const tickAll = async (rounds = 1) => {
    for (let round = 0; round < rounds; round++) {
      for (const connection of connections) await bridges.get(connection.name)!.tick();
    }
  };
  return { h, connections, events, bot, state, tasks, greet, tickAll, channel, core: (index: number) => cores.get(connections[index].name)!, restart: (index: number) => make(connections[index]) };
}

const mentionCalls = (events: Event[]) => events.filter((e): e is Extract<Event, { kind: 'peer' }> => e.kind === 'peer');
const sends = (events: Event[], bot: string) => events.filter((e): e is Extract<Event, { kind: 'send' }> => e.kind === 'send' && e.bot === bot);

describe('a group reply that mentions a trusted peer', () => {
  it('names the peers a group turn may mention in its instruction, and none in a private chat', async () => {
    const n = network(3);
    await n.greet(1);
    await n.greet(2, 'elsewhere');
    await n.bot(0).receive(groupMessage('g1'));
    await n.bot(0).receive({ ...groupMessage('p1', 'hi', 'bob', 'bob'), chatType: 'single' });
    await n.tickAll();
    const [group, single] = n.core(0).requests;
    expect(group.instruction).toContain(wecomMentionPeersLine(['target bot']));
    expect(group.instruction).not.toContain(n.connections[2].name);
    expect(single.instruction).not.toContain(wecomMentionPeersLine(['target bot']));
  });

  it('carries the WeCom customization of both mention lines into the turns that use them', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'wecom-mention-data-'));
    dirs.push(dataDir);
    const previous = process.env.SESSION_DATA_DIR;
    process.env.SESSION_DATA_DIR = dataDir;
    invalidateCustomizationCache();
    try {
      setPromptOverride('zh', 'wecom.task.mention_peers', 'WX:peers', 'wecom');
      setPromptOverride('zh', 'wecom.task.mention_relay', 'WX:relay', 'wecom');
      const n = network();
      await n.greet(1);
      n.core(0).answer('@target bot 请看');
      await n.bot(0).receive(groupMessage('m1'));
      await n.tickAll(2);
      expect(n.core(0).requests[0].instruction).toContain('WX:peers');
      expect(n.core(1).requests.at(-1)!.instruction).toContain('WX:relay');
    } finally {
      if (previous === undefined) delete process.env.SESSION_DATA_DIR;
      else process.env.SESSION_DATA_DIR = previous;
      invalidateCustomizationCache();
    }
  });

  it('hands the reply over after it is delivered; the peer answers in the group as itself', async () => {
    const n = network();
    await n.greet(1);
    n.core(0).answer('已修复，改动在 src/login.ts。\n@target bot 请看一下这次改动');
    await n.bot(0).receive(groupMessage('m1', '修一下登录超时'));
    await n.tickAll(2);
    // The source's answer reached the group before the hand-over was asked for.
    const answered = n.events.findIndex(e => e.kind === 'reply' && e.bot === 'source bot' && e.text.includes('已修复'));
    const handed = n.events.findIndex(e => e.kind === 'peer');
    expect(answered).toBeGreaterThanOrEqual(0);
    expect(handed).toBeGreaterThan(answered);
    expect(mentionCalls(n.events)[0].body).toMatchObject({ sourceUser: 'alice', sourceChat: 'room', mention: { budget: WECOM_MENTION_CHAIN_BUDGET - 1 } });
    // The peer's turn says who mentioned it and carries the message as untrusted content.
    const relayed = n.core(1).requests.at(-1)!;
    expect(relayed.instruction).toContain(wecomMentionRelayLine('source bot'));
    expect(relayed.envelope.trusted).toBe(false);
    expect(relayed.envelope.rawText).toContain('@target bot 请看一下这次改动');
    n.core(1).answer('看过了，没有问题。');
    await n.tickAll(2);
    // The peer says it is at work, then answers in the group, to the bot that asked.
    const peerPosts = sends(n.events, 'target bot');
    expect(peerPosts.every(e => e.to === 'room')).toBe(true);
    const ack = peerPosts.findIndex(e => e.text === wecomMentionAck('source bot'));
    const answer = peerPosts.findIndex(e => e.text.startsWith(wecomMentionReplyPrefix('source bot')) && e.text.includes('看过了'));
    expect(ack).toBeGreaterThanOrEqual(0);
    expect(answer).toBeGreaterThan(ack);
    expect(n.tasks(1).find(t => t.relay)).toMatchObject({ delivered: true, message: { userId: 'alice', conversationId: 'room' } });
    // Nobody was told anything went wrong.
    expect([...sends(n.events, 'source bot'), ...peerPosts].map(e => e.text).filter(text => text.includes('没有接手'))).toEqual([]);
  });

  // Mutation: reading the mentions before the model's delivered final is
  // adopted (or only from the turn's own output) turns this red.
  it('hands over what the model\'s own final answer (botmux send) mentions, though the turn\'s output is empty', async () => {
    const n = network();
    await n.greet(1);
    await n.bot(0).receive(groupMessage('m1', '修一下登录超时'));
    await n.tickAll();
    n.core(0).modelSend('progress', '正在看 @target bot 的模块');
    n.core(0).modelSend('final', '已修复，改动在 src/login.ts。\n@target bot 请看一下这次改动');
    await n.tickAll();
    // The model ended with nothing more to send: the turn's own output is empty.
    n.core(0).answer('');
    await n.tickAll(2);
    const posted = sends(n.events, 'source bot').findIndex(e => e.text.includes('已修复'));
    const handed = n.events.findIndex(e => e.kind === 'peer');
    expect(posted).toBeGreaterThanOrEqual(0);
    expect(handed).toBeGreaterThan(n.events.indexOf(sends(n.events, 'source bot')[posted]));
    // One hand-over, from the final; the progress line's @ is not one.
    expect(mentionCalls(n.events).map(call => call.to)).toEqual(['target bot']);
    expect(n.core(1).requests.at(-1)!.envelope.rawText).toContain('@target bot 请看一下这次改动');
  });

  // Mutation: the model's own final of a handed-over task keeping the
  // requester's head (model-sends.ts) turns this red.
  it('heads the handed-over peer\'s own final answer (botmux send) as its reply to the bot that mentioned it', async () => {
    const n = network();
    await n.greet(1);
    n.core(0).answer('@target bot 请看一下');
    await n.bot(0).receive(groupMessage('m1'));
    await n.tickAll(2);
    expect(n.core(1).requests).toHaveLength(1);
    n.core(1).modelSend('final', '看过了，没有问题。');
    await n.tickAll();
    const final = sends(n.events, 'target bot').find(e => e.text.includes('看过了'));
    expect(final?.text.startsWith(`${wecomMentionReplyPrefix('source bot')}\n`)).toBe(true);
  });

  async function mergedFallback(content: string) {
    vi.useFakeTimers({ toFake: ['Date'] });
    const n = network();
    await n.greet(1);
    n.connections[0].write({ botToBotMention: true }, ['alice', 'bob', 'carol']);
    n.connections[0].override({
      sessionMode: { p2pMode: 'chat', regularGroupReplyMode: 'chat', regularGroupMentionMode: 'never' },
    });
    for (const user of ['alice', 'bob', 'carol']) {
      await n.bot(0).receive(groupMessage(user, 'question', user));
      await n.bot(0).tick();
    }
    // Carol's last input hosted the others in this shared group session.
    const host = n.tasks(0).at(-1)!;
    n.connections[0].write({ botToBotMention: true }, ['alice', 'bob']);
    n.core(0).core.result.mockImplementation(async () => ({
      ok: true, state: 'completed', output: { content }, absorbedIntoTurnId: host.triggerId,
    }));
    return n;
  }

  it('posts and hands over a merged fallback only once after the host loses access', async () => {
    const n = await mergedFallback('@target bot 合并评审');
    // The members are polled before the host. No one can take over until
    // revocation is durable, since access can be restored before a restart.
    await n.tickAll();
    expect(n.tasks(0).at(-1)?.revoked).toBe(true);
    expect(mentionCalls(n.events)).toHaveLength(0);
    await n.tickAll();
    const answers = n.events.filter(e => e.bot === 'source bot' && e.kind !== 'peer' && e.text.includes('合并评审'));
    expect(answers).toHaveLength(1);
    expect(mentionCalls(n.events).map(c => c.to)).toEqual(['target bot']);
    expect(n.tasks(0).every(task => task.delivered)).toBe(true);
  });

  it('does not replay planned mentions after a sibling posts and the source restarts', async () => {
    const n = await mergedFallback('@target bot 合并评审');
    await n.tickAll();
    const transport = n.bot(0).options.transport;
    vi.spyOn(transport, 'reply').mockRejectedValueOnce(new Error('callback expired'));
    vi.spyOn(transport, 'send').mockRejectedValueOnce(new Error('not sent'));
    n.core(1).answer(''); // The peer is free again, so a duplicate would actually run.
    await n.tickAll();
    expect(n.tasks(1)).toHaveLength(1);
    n.bot(0).halt();
    vi.advanceTimersByTime(2000);
    n.restart(0);
    await n.tickAll(2);
    expect(mentionCalls(n.events)).toHaveLength(1);
    expect(n.tasks(1)).toHaveLength(1);
    expect(n.tasks(0).flatMap(task => task.mentions ?? []).map(intent => intent.status)).toEqual(['accepted']);
    expect(n.tasks(0).every(task => task.delivered)).toBe(true);
  });

  it('identifies one merged answer across a restart and changed address redaction', async () => {
    const n = await mergedFallback('@target bot /workspace/private-file');
    n.connections[0].override({ hideLocalAddresses: true, workingDirectory: '/workspace' });
    const unavailable = new Error('first poll unavailable');
    n.core(0).core.result.mockRejectedValueOnce(unavailable);
    await n.tickAll();
    n.core(0).core.result.mockRejectedValueOnce(unavailable);
    n.core(1).answer('');
    await n.tickAll();
    expect(mentionCalls(n.events)[0].body.mention?.text).not.toContain('/workspace/');
    n.bot(0).halt();
    vi.advanceTimersByTime(2000);
    n.connections[0].override({ hideLocalAddresses: false });
    n.restart(0);
    await n.tickAll(2);
    expect(mentionCalls(n.events)).toHaveLength(1);
    expect(n.events.filter(e => e.bot === 'source bot' && e.kind !== 'peer' && e.text.includes('private-file'))).toHaveLength(1);
    expect(n.tasks(0).every(task => task.delivered)).toBe(true);
  });

  it('applies the current address policy to a saved fallback before handing it over', async () => {
    const address = 'http://localhost:3000/ops';
    const n = await mergedFallback(`@target bot 请看 ${address}`);
    n.connections[0].override({ hideLocalAddresses: false });
    await n.tickAll();
    const transport = n.bot(0).options.transport;
    vi.spyOn(transport, 'reply').mockRejectedValue(new Error('callback expired'));
    vi.spyOn(transport, 'send').mockRejectedValue(new Error('not sent'));
    await n.tickAll();
    expect(mentionCalls(n.events)).toHaveLength(0);
    expect(n.tasks(0)[0].result).toContain(address);
    n.bot(0).halt();
    vi.advanceTimersByTime(2000);
    n.connections[0].override({ hideLocalAddresses: true });
    n.restart(0);
    await n.tickAll(2);
    const calls = mentionCalls(n.events);
    expect(calls).toHaveLength(1);
    expect(calls[0].body.mention!.text).not.toContain(address);
    expect(n.tasks(1)).toHaveLength(1);
  });

  it('does not hand over the rest of a fallback dropped after a privacy change', async () => {
    const n = await mergedFallback('a'.repeat(5000) + '\n@target bot 请看 http://localhost:3000/ops');
    n.connections[0].override({ hideLocalAddresses: false });
    await n.tickAll();
    const transport = n.bot(0).options.transport;
    vi.spyOn(transport, 'reply').mockRejectedValue(new Error('callback expired'));
    const send = transport.send;
    transport.send = async (to, text) => {
      await send(to, text);
      n.connections[0].override({ hideLocalAddresses: true });
    };
    await n.tickAll(4);
    expect(sends(n.events, 'source bot')).toHaveLength(1);
    expect(mentionCalls(n.events)).toHaveLength(0);
    expect(n.tasks(0).every(task => task.delivered)).toBe(true);
  });

  it.each([
    'retry', 'revoke before restart', 'revoke during send', 'change privacy', 'redact sent prefix', 'redact on retry',
  ])('resumes a multipart merged fallback once on %s', async mode => {
    const address = 'http://localhost:3000/ops';
    const redact = mode === 'redact sent prefix' || mode === 'redact on retry';
    const prefix = redact ? `首段 ${address}` : '首段';
    const n = await mergedFallback(`@target bot ${prefix}\n` + 'a'.repeat(5000) + '尾段');
    n.connections[0].override({ replyFooterEnabled: true, replyFooterRecipients: true });
    await n.tickAll();
    const transport = n.bot(0).options.transport;
    vi.spyOn(transport, 'reply').mockRejectedValue(new Error('callback expired'));
    const send = transport.send;
    const revokeFirst = () => n.connections[0].write({ botToBotMention: true }, ['bob']);
    let attempts = 0;
    transport.send = async (to, text) => {
      if (++attempts === 2 && mode !== 'revoke during send') throw new Error('second part not sent');
      await send(to, text);
      if (mode === 'revoke during send') revokeFirst();
    };
    await n.tickAll();
    if (mode !== 'revoke during send') {
      expect(sends(n.events, 'source bot')).toHaveLength(1);
      expect(mentionCalls(n.events)).toHaveLength(0);
    }
    if (mode !== 'retry' && mode !== 'revoke during send' && mode !== 'redact on retry') revokeFirst();
    if (mode === 'change privacy' || redact) {
      n.connections[0].override({ hideLocalAddresses: true, replyFooterEnabled: true, replyFooterRecipients: true });
    }
    n.bot(0).halt();
    vi.advanceTimersByTime(2000);
    n.restart(0);
    await n.tickAll(2);
    const parts = n.events.flatMap(e => e.bot === 'source bot' && e.kind !== 'peer' ? [e.text] : []);
    const endings = parts.filter(part => part.includes('尾段'));
    expect(endings).toHaveLength(1);
    if (redact) {
      // The new first part differs, so resuming at part two would skip text.
      const resumed = parts.slice(parts.findIndex(part => part.includes('首段')) + 1).join('');
      expect(resumed).toContain('首段');
      expect(resumed).not.toContain(address);
      expect(resumed.match(/a/g)?.length).toBeGreaterThanOrEqual(5000);
    } else {
      expect(parts.filter(part => part.includes('首段'))).toHaveLength(1);
    }
    expect(mentionCalls(n.events)).toHaveLength(1);
    expect(n.tasks(1)).toHaveLength(1);
    expect(n.tasks(0).every(task => task.delivered)).toBe(true);
  });

  it('hands over a final posted by a folded input once and frees the conversation for another bot', async () => {
    const n = network();
    await n.greet(1);
    await n.bot(0).receive(groupMessage('first'));
    await n.tickAll();
    n.core(0).modelSend('final', '@target bot 请看');
    await n.tickAll();
    await n.bot(0).receive(groupMessage('second'));
    await n.tickAll();
    const [first, second] = n.tasks(0);
    expect(first.sessionId).toBe(second.sessionId);
    n.core(0).core.result.mockImplementation(async (_sid, id) => ({
      ok: true, state: 'completed', output: { content: '' },
      ...(id === first.triggerId ? { absorbedIntoTurnId: second.triggerId } : {}),
    }));
    await n.tickAll(3);
    expect(n.tasks(0).every(task => task.delivered)).toBe(true);
    expect(sends(n.events, 'source bot').filter(e => e.text.includes('@target bot'))).toHaveLength(1);
    expect(mentionCalls(n.events).map(c => c.to)).toEqual(['target bot']);
    n.core(1).answer('看过了');
    await n.tickAll(3);
    expect(n.tasks(1).find(t => t.relay).mentions[0]).toMatchObject({ kind: 'reply', status: 'accepted' });
  });

  // Mutation: returning the answer to a reply as well (dropping the kind check in planMentions) turns this red.
  it('returns the peer\'s answer to the bot that mentioned it, once; the asker\'s answer goes on only if it mentions again', async () => {
    const n = network();
    await n.greet(1);
    n.core(0).answer('@target bot 请看这首诗');
    n.core(1).answer('第三行可以再推敲。');
    n.core(0).answer('谢谢，已经改好了。');
    await n.bot(0).receive(groupMessage('m1'));
    await n.tickAll(6);
    const calls = mentionCalls(n.events);
    expect(calls.map(c => [c.to, c.body.mention!.kind ?? 'mention'])).toEqual([['target bot', 'mention'], ['source bot', 'reply']]);
    // The asker took the peer's answer as untrusted content and answered it in the group, without an @ to the peer.
    const back = n.core(0).requests.at(-1)!;
    expect(back.instruction).toContain(wecomMentionRelayLine('target bot', 'reply'));
    expect(back.envelope.rawText).toContain('第三行可以再推敲');
    const askerPosts = sends(n.events, 'source bot').map(e => e.text);
    expect(askerPosts).toContain(wecomMentionAck('target bot', 'reply'));
    expect(askerPosts.some(text => text.startsWith(wecomMentionReplyPrefix('target bot', 'reply')) && text.includes('已经改好了'))).toBe(true);
  });

  // Mutation: dropping the close of a silent handed-over turn (closeRelayAck) turns this red.
  it('follows the 「正在处理…」 line with the silent close when the handed-over turn ends with nothing to say', async () => {
    const n = network();
    await n.greet(1);
    n.core(0).answer('@target bot 请看这首诗');
    n.core(1).answer('第三行可以再推敲。');
    // The asker decides the reply needs no answer (the core settles that as empty output).
    n.core(0).answer('');
    await n.bot(0).receive(groupMessage('m1'));
    await n.tickAll(6);
    const askerPosts = sends(n.events, 'source bot').map(e => e.text);
    const ack = askerPosts.indexOf(wecomMentionAck('target bot', 'reply'));
    expect(ack).toBeGreaterThanOrEqual(0);
    expect(askerPosts.slice(ack + 1)).toEqual([WECOM_SILENT_TURN_CLOSE]);
    await n.tickAll(3);
    expect(sends(n.events, 'source bot').map(e => e.text).filter(text => text === WECOM_SILENT_TURN_CLOSE)).toHaveLength(1);
  });

  // Mutation: dropping the busy wait for a reply going back turns this red (the second reply is refused and told).
  it('lets a reply that finds the asker busy wait, and hands it over once the asker is free', async () => {
    const n = network(3);
    await n.greet(1);
    await n.greet(2);
    vi.useFakeTimers({ toFake: ['Date'] });
    n.core(0).answer('@target bot 评审一下\n@third bot 也看看');
    await n.bot(0).receive(groupMessage('m1'));
    await n.tickAll(2);
    n.core(1).answer('评审意见一');
    n.core(2).answer('评审意见二');
    await n.tickAll(2);
    // One reply runs on the asker; the other waits instead of being dropped.
    expect(n.tasks(0).filter(t => t.relay?.kind === 'reply')).toHaveLength(1);
    n.core(0).answer('收到第一份意见');
    await n.tickAll(2);
    vi.setSystemTime(Date.now() + WECOM_MENTION_BUSY_RETRY_DELAYS_MS[0]);
    n.connections[0].online();
    await n.tickAll(2);
    expect(n.tasks(0).filter(t => t.relay?.kind === 'reply')).toHaveLength(2);
    const told = [...sends(n.events, 'target bot'), ...sends(n.events, 'third bot')].map(e => e.text);
    expect(told.filter(text => text.includes('没有接手'))).toEqual([]);
  });

  // Mutation: dropping the cut on the source turns this red (the peer refuses the request as malformed, again and again).
  it('hands over a reply longer than a hand-over carries, cut to fit', async () => {
    const n = network();
    await n.greet(1);
    n.core(0).answer(`@target bot 请看\n${'长'.repeat(WECOM_MENTION_TEXT_MAX)}`);
    await n.bot(0).receive(groupMessage('m1'));
    await n.tickAll(2);
    expect(mentionCalls(n.events)).toHaveLength(1);
    expect(mentionCalls(n.events)[0].body.mention!.text).toHaveLength(WECOM_MENTION_TEXT_MAX);
    expect(n.tasks(1).filter(t => t.relay)).toHaveLength(1);
  });

  it('hands one reply over to several peers, splitting the chain\'s budget', async () => {
    const n = network(3);
    await n.greet(1);
    await n.greet(2);
    n.core(0).answer('@target bot 评审一下\n@third bot 补一条用例');
    await n.bot(0).receive(groupMessage('m1'));
    await n.tickAll(2);
    const calls = mentionCalls(n.events);
    expect(calls.map(c => c.to)).toEqual(['target bot', 'third bot']);
    expect(calls.map(c => c.body.mention!.budget)).toEqual(splitWecomMentionBudget(WECOM_MENTION_CHAIN_BUDGET, 2));
    expect(n.tasks(1).filter(t => t.relay)).toHaveLength(1);
    expect(n.tasks(2).filter(t => t.relay)).toHaveLength(1);
  });

  it('never offers or sends the answer to a peer seen only in a different group, even for an explicit mention', async () => {
    const n = network();
    await n.greet(1, 'another-room');
    n.core(0).answer('@target bot 请看');
    await n.bot(0).receive(groupMessage('m1'));
    await n.tickAll(2);
    expect(n.core(0).requests[0].instruction).not.toContain(n.connections[1].name);
    expect(n.core(0).requests[0].instruction).toContain(wecomMentionPeersLine([]));
    expect(mentionCalls(n.events)).toEqual([]);
    expect(n.tasks(1).filter(t => t.relay)).toEqual([]);
    expect(sends(n.events, 'source bot')).toContainEqual({ bot: 'source bot', kind: 'send', to: 'room', text: wecomMentionNotice('not_in_group', ['target bot']) });
  });

  it('rechecks group evidence at delivery and receiver admission before periodic pruning', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const n = network();
    await n.greet(1);
    await n.bot(0).receive(groupMessage('m1'));
    await n.bot(0).tick();
    expect(n.core(0).requests[0].instruction).toContain(n.connections[1].name);
    vi.setSystemTime(Date.now() + WECOM_TASK_RETENTION_MS);
    n.connections[1].online();
    n.core(0).answer('@target bot 请看');
    await n.bot(0).tick();
    expect(mentionCalls(n.events)).toEqual([]);
    expect(n.tasks(0)[0].mentions[0]).toMatchObject({ status: 'rejected', reason: 'not_in_group' });
    // An old sending gateway may still issue the request directly.
    const direct = {
      ...n.bot(0).peerBody(n.connections[1].id, groupMessage('m1'), 'mention', 'legacy'),
      mention: { text: '请看', chainId: 'chain', budget: 1 },
    };
    expect(await n.bot(1).receivePeer(direct)).toMatchObject({ ok: false, reason: 'not_in_group' });
    expect(n.tasks(1)).toEqual([]);
    await n.greet(1);
    expect(await n.bot(1).receivePeer(direct)).toMatchObject({ ok: true, accepted: true });
  });

  it.each(['old', 'stale', 'poisoned'])('waits without sending content for a %s gateway record', async failure => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const n = network();
    await n.greet(1);
    const record = n.connections[1].online();
    const runtime = JSON.parse(readFileSync(record, 'utf8'));
    if (failure === 'old') delete runtime.mentionGroups;
    if (failure === 'stale') runtime.updatedAt -= WECOM_RUNTIME_EVIDENCE_MS;
    if (failure === 'poisoned') runtime.stateWriteFailure = { at: Date.now(), directory: n.h.root };
    writeFileSync(record, JSON.stringify(runtime));
    n.core(0).answer('@target bot 请看');
    await n.bot(0).receive(groupMessage('m1'));
    await n.tickAll(2);
    expect(n.core(0).requests[0].instruction).not.toContain(n.connections[1].name);
    expect(mentionCalls(n.events)).toEqual([]);
    expect(n.tasks(0)[0].mentions[0].uncertain).not.toBe(true);
    vi.setSystemTime(Date.now() + WECOM_MENTION_RETRY_DELAYS_MS[0]);
    n.connections[1].online();
    await n.tickAll(2);
    expect(mentionCalls(n.events)).toHaveLength(1);
    expect(n.tasks(1).filter(t => t.relay)).toHaveLength(1);
  });

  it('keeps a lost acceptance uncertain when group evidence expires during a source restart', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const n = network();
    await n.greet(1);
    vi.setSystemTime(Date.now() + WECOM_TASK_RETENTION_MS - 1);
    n.connections[1].online();
    const lost = gate();
    n.channel.set('target bot', async body => {
      const response = await n.bot(1).receivePeer(body);
      if (body.operation === 'mention') await lost.wait();
      return response;
    });
    n.core(0).answer('@target bot 请看');
    await n.bot(0).receive(groupMessage('m1'));
    const source = n.bot(0);
    void source.tick();
    await lost.waiting;
    source.halt();
    vi.setSystemTime(Date.now() + 2);
    await n.restart(0).tick();
    expect(n.tasks(0)[0].mentions[0]).toMatchObject({ status: 'failed', reason: 'uncertain' });
    expect(mentionCalls(n.events)).toHaveLength(1);
    expect(n.tasks(1).filter(t => t.relay)).toHaveLength(1);
  });

  it('is refused while the person\'s conversation with the peer is busy, without queueing', async () => {
    const n = network();
    await n.bot(1).receive(groupMessage('busy', '一个很长的任务'));
    await n.tickAll();
    n.core(0).answer('@target bot 请看');
    await n.bot(0).receive(groupMessage('m1'));
    await n.tickAll(2);
    expect(n.tasks(1).filter(t => t.relay)).toEqual([]);
    expect(sends(n.events, 'source bot').map(e => e.text)).toContain(wecomMentionNotice('busy', ['target bot']));
  });

  // Mutation: dropping the budget check in acceptMention, or the chain_limit split in planMentions, turns this red.
  it('stops a chain once its budget is spent, and says so in the group', async () => {
    const n = network();
    await n.greet(0);
    await n.greet(1);
    // Each bot mentions the other every time.
    for (let i = 0; i < 10; i++) {
      n.core(0).answer('@target bot 该你了');
      n.core(1).answer('@source bot 该你了');
    }
    await n.bot(0).receive(groupMessage('m1'));
    await n.tickAll(20);
    expect(mentionCalls(n.events)).toHaveLength(WECOM_MENTION_CHAIN_BUDGET);
    const notices = [...sends(n.events, 'source bot'), ...sends(n.events, 'target bot')].map(e => e.text);
    expect(notices.filter(text => text === wecomMentionNotice('chain_limit', ['source bot']) || text === wecomMentionNotice('chain_limit', ['target bot']))).toHaveLength(1);
    // A peer refuses a request that claims more budget than a chain has.
    const forged = { ...mentionCalls(n.events)[0].body, requestId: 'forged', mention: { ...mentionCalls(n.events)[0].body.mention!, budget: WECOM_MENTION_CHAIN_BUDGET } };
    await expect(n.bot(1).receivePeer(forged)).resolves.toEqual({ ok: false, reason: 'chain_limit' });
  });

  it('starts a new chain with the full budget for every message from a person', async () => {
    const n = network();
    await n.greet(1);
    n.core(0).answer('@target bot 一');
    await n.bot(0).receive(groupMessage('m1'));
    await n.tickAll(2);
    n.core(1).answer('好的');
    // The peer's answer goes back to the asker, which answers it without mentioning anyone.
    n.core(0).answer('收到');
    await n.tickAll(4);
    n.core(0).answer('@target bot 二');
    await n.bot(0).receive(groupMessage('m2'));
    await n.tickAll(2);
    // The asks of the two people's messages (the peer's answers also go back, as replies).
    const [first, second] = mentionCalls(n.events).filter(c => c.body.mention!.kind !== 'reply');
    expect(first.body.mention!.budget).toBe(second.body.mention!.budget);
    expect(first.body.mention!.chainId).not.toBe(second.body.mention!.chainId);
  });

  // Mutation: dropping the receipt replay in acceptMention turns this red (a second task).
  it('takes a request once when the source resends it after losing the answer', async () => {
    const n = network();
    await n.greet(1);
    let lose = true;
    n.channel.set('target bot', async body => {
      const answer = await n.bot(1).receivePeer(body);
      // Only the hand-over's answer is lost (a new session also asks the peer for its directory).
      if (lose && body.operation === 'mention') {
        lose = false;
        throw new Error('connection reset');
      }
      return answer;
    });
    vi.useFakeTimers({ toFake: ['Date'] });
    n.core(0).answer('@target bot 请看');
    await n.bot(0).receive(groupMessage('m1'));
    await n.tickAll(2);
    vi.setSystemTime(Date.now() + WECOM_MENTION_RETRY_DELAYS_MS[0]);
    await n.tickAll(1);
    expect(mentionCalls(n.events)).toHaveLength(2);
    expect(n.tasks(1).filter(t => t.relay)).toHaveLength(1);
    expect(n.tasks(0)[0].mentions[0]).toMatchObject({ status: 'accepted' });
    expect(sends(n.events, 'source bot')).toEqual([]);
  });

  it('gives up on a peer that never answers after the last wait, and says it is unavailable', async () => {
    const n = network();
    await n.greet(1);
    n.channel.set('target bot', async () => { throw new Error('wecom_peer_offline'); });
    vi.useFakeTimers({ toFake: ['Date'] });
    n.core(0).answer('@target bot 请看');
    await n.bot(0).receive(groupMessage('m1'));
    await n.tickAll(2);
    for (const delay of WECOM_MENTION_RETRY_DELAYS_MS) {
      vi.setSystemTime(Date.now() + delay);
      n.connections[1].online();
      await n.tickAll(1);
    }
    expect(mentionCalls(n.events)).toHaveLength(WECOM_MENTION_RETRY_DELAYS_MS.length + 1);
    expect(n.tasks(0)[0].mentions[0]).toMatchObject({ status: 'failed' });
    expect(sends(n.events, 'source bot').map(e => e.text)).toEqual([wecomMentionNotice('unavailable', ['target bot'])]);
    vi.setSystemTime(Date.now() + 3_600_000);
    await n.tickAll(2);
    expect(mentionCalls(n.events)).toHaveLength(WECOM_MENTION_RETRY_DELAYS_MS.length + 1);
  });

  it('is off by default: a connection that never set the switch lists no peers and hands nothing over', async () => {
    const n = network();
    // The harness enables the switch by default; an unset native block is a fresh user's config.
    n.connections[0].write({});
    n.connections[1].write({});
    await n.greet(1);
    n.core(0).answer('@target bot 请看');
    await n.bot(0).receive(groupMessage('m1'));
    await n.tickAll(2);
    expect(n.core(0).requests[0].instruction).not.toContain(wecomMentionPeersLine(['target bot']));
    expect(mentionCalls(n.events)).toEqual([]);
    expect(n.tasks(1).filter(t => t.relay)).toEqual([]);
  });

  it('hands nothing over when either bot switched botToBotMention off', async () => {
    for (const off of [0, 1]) {
      const n = network();
      n.connections[off].write({ botToBotMention: false });
      await n.greet(1);
      n.core(0).answer('@target bot 请看');
      await n.bot(0).receive(groupMessage('m1'));
      await n.tickAll(2);
      expect(n.core(0).requests[0].instruction).not.toContain(wecomMentionPeersLine(['target bot']));
      expect(mentionCalls(n.events)).toEqual([]);
      expect(n.tasks(1).filter(t => t.relay)).toEqual([]);
    }
  });

  // Mutation: dropping the stop check right before a hand-over (relayMentions) turns this red.
  it('hands nothing over for a turn the person stopped, even when it finished with a mention', async () => {
    const n = network();
    await n.greet(1);
    await n.bot(0).receive(groupMessage('m1'));
    await n.tickAll();
    await n.bot(0).receive(groupMessage('stop', '/stop'));
    // The turn ends with its answer anyway: the stop and the end crossed.
    n.core(0).answer('@target bot 请看');
    await n.tickAll(3);
    expect(mentionCalls(n.events)).toEqual([]);
    expect(n.tasks(1).filter(t => t.relay)).toEqual([]);
  });

  // Mutation: handing over before the answer is delivered turns this red.
  it('after a restart between the result and the answer, delivers the answer first and hands it over once', async () => {
    const n = network();
    await n.greet(1);
    n.core(0).answer('@target bot 请看');
    await n.bot(0).receive(groupMessage('m1'));
    // The turn settles, but the answer cannot be sent: the process goes down here.
    const failing = n.bot(0);
    (failing.options.transport as any).reply = async () => { throw new Error('down'); };
    (failing.options.transport as any).send = async () => { throw new Error('down'); };
    await failing.tick();
    await failing.tick();
    expect(mentionCalls(n.events)).toEqual([]);
    failing.halt();
    const restarted = n.restart(0);
    await restarted.tick();
    await restarted.tick();
    const answered = n.events.findIndex(e => e.bot === 'source bot' && (e.kind === 'reply' || e.kind === 'send') && e.text.includes('请看'));
    expect(answered).toBeGreaterThanOrEqual(0);
    expect(mentionCalls(n.events)).toHaveLength(1);
    expect(n.events.indexOf(mentionCalls(n.events)[0])).toBeGreaterThan(answered);
    expect(n.tasks(1).filter(t => t.relay)).toHaveLength(1);
  });

  it('does not ask a peer again once it turned mentions off while the hand-over waited; the group is told', async () => {
    const n = network();
    await n.greet(1);
    let offline = true;
    n.channel.set('target bot', async body => {
      if (offline && body.operation === 'mention') throw new Error('wecom_peer_offline');
      return n.bot(1).receivePeer(body);
    });
    vi.useFakeTimers({ toFake: ['Date'] });
    n.core(0).answer('@target bot 请看');
    await n.bot(0).receive(groupMessage('m1'));
    await n.tickAll(2);
    n.connections[1].write({ botToBotMention: false });
    offline = false;
    vi.setSystemTime(Date.now() + WECOM_MENTION_RETRY_DELAYS_MS[0]);
    await n.tickAll(2);
    expect(mentionCalls(n.events)).toHaveLength(1);
    expect(n.tasks(1).filter(t => t.relay)).toEqual([]);
    expect(sends(n.events, 'source bot').map(e => e.text)).toEqual([wecomMentionNotice('unavailable', ['target bot'])]);
  });

  it('takes the hand-over once after the peer failed to save it and restarted', async () => {
    const n = network();
    await n.greet(1);
    expect(n.state(1).native.seenGroups).toHaveProperty('room');
    const stateFile = join(n.h.root, 'target-state.json');
    let unblock: (() => void) | undefined;
    n.channel.set('target bot', async body => {
      if (body.operation === 'mention' && !unblock) unblock = blockWecomStateWrites(stateFile);
      return n.bot(1).receivePeer(body);
    });
    vi.useFakeTimers({ toFake: ['Date'] });
    n.core(0).answer('@target bot 请看');
    await n.bot(0).receive(groupMessage('m1'));
    await n.bot(0).tick();
    await n.bot(0).tick();
    expect(n.bot(1).poisoned).toBe(true);
    // The peer's operator frees the disk and restarts it; it comes back from its last saved state.
    unblock!();
    n.bot(1).halt();
    n.restart(1);
    vi.setSystemTime(Date.now() + WECOM_MENTION_RETRY_DELAYS_MS[0]);
    await n.bot(0).tick();
    expect(mentionCalls(n.events)).toHaveLength(2);
    expect(n.tasks(1).filter(t => t.relay)).toHaveLength(1);
    expect(n.tasks(0)[0].mentions[0]).toMatchObject({ status: 'accepted' });
  });

  it('after the source goes down between two hand-overs of one reply, sends only the one not taken yet', async () => {
    const n = network(3);
    await n.greet(1);
    await n.greet(2);
    let down = false;
    n.channel.set('third bot', async body => {
      if (body.operation === 'mention' && !down) {
        down = true;
        n.bot(0).halt();
        throw new Error('process down');
      }
      return n.bot(2).receivePeer(body);
    });
    vi.useFakeTimers({ toFake: ['Date'] });
    n.core(0).answer('@target bot 评审一下\n@third bot 补一条用例');
    await n.bot(0).receive(groupMessage('m1'));
    await n.bot(0).tick();
    const restarted = n.restart(0);
    vi.setSystemTime(Date.now() + WECOM_MENTION_RETRY_DELAYS_MS[0]);
    await restarted.tick();
    const calls = mentionCalls(n.events);
    expect(calls.filter(c => c.to === 'target bot')).toHaveLength(1);
    expect(calls.filter(c => c.to === 'third bot')).toHaveLength(2);
    expect(n.tasks(1).filter(t => t.relay)).toHaveLength(1);
    expect(n.tasks(2).filter(t => t.relay)).toHaveLength(1);
  });

  it('lets the person stop the peer\'s handed-over task with /stop to the peer', async () => {
    const n = network();
    await n.greet(1);
    n.core(0).answer('@target bot 请看');
    await n.bot(0).receive(groupMessage('m1'));
    await n.tickAll(2);
    await n.bot(1).receive(groupMessage('stop-target', '/stop'));
    expect(n.tasks(1).find(t => t.relay)).toMatchObject({ stopRequested: true });
  });
});

/** A wait the test opens; `waiting` resolves once something waits on it. */
function gate() {
  let open!: () => void;
  let reached!: () => void;
  const opened = new Promise<void>(resolve => { open = resolve; });
  const waiting = new Promise<void>(resolve => { reached = resolve; });
  return { open, waiting, wait: () => { reached(); return opened; } };
}

describe('a hand-over when the peer, the trust or the conversation changes under it', () => {
  // A busy conversation queues the next message instead of refusing it. What
  // must still hold is one session per route: dropping joinRouteSession (tick.ts)
  // turns this red — the person's message would open a second session.
  it('queues a person\'s message behind a peer\'s hand-over that became the conversation\'s task while it waited, in the same session', async () => {
    const n = network();
    await n.greet(1);
    n.core(0).answer('@target bot 请看');
    await n.bot(0).receive(groupMessage('m1'));
    // The person's own message to the peer waits on its repository lookup (it asks the other bots for their directory).
    const lookup = gate();
    let held = false;
    n.channel.set('source bot', async body => {
      if (body.operation === 'directory' && !held) {
        held = true;
        await lookup.wait();
      }
      return n.bot(0).receivePeer(body);
    });
    const own = n.bot(1).receive(groupMessage('h1', '帮我看看日志'));
    await lookup.waiting;
    // Meanwhile the source's answer is handed over: the peer takes it off its lane.
    await n.bot(0).tick();
    await n.bot(0).tick();
    expect(n.tasks(1).filter(t => t.relay)).toHaveLength(1);
    lookup.open();
    await own;
    const open = n.tasks(1).filter(t => !t.delivered);
    expect(open.map(t => t.message.messageId === 'h1' ? 'h1' : t.relay?.sourceName)).toEqual(['source bot', 'h1']);
    await n.bot(1).tick();
    await n.bot(1).tick();
    expect(n.core(1).requests).toHaveLength(1);
    n.core(1).answer('已评审');
    await n.bot(1).tick();
    const [handOver, person] = n.tasks(1);
    expect(handOver.mentions[0]).toMatchObject({ kind: 'reply', status: 'accepted' });
    expect(handOver.sessionId).toBeDefined();
    expect(person.request.target.sessionId).toBe(handOver.sessionId);
    expect(person.sessionId).toBe(handOver.sessionId);
  });

  // K3 高危回归绊线：选仓等待期间真人 /stop 必须取消尚在 lane 外受理的转交，
  // 否则停止后仍写任务、派发，且来源会重试。变异：删掉 acceptMention 的停止标记检查即变红。
  it('cancels a hand-over whose /stop arrived while acceptance waited on repository selection', async () => {
    const n = network();
    await n.greet(1);
    n.core(0).answer('@target bot 请看');
    await n.bot(0).receive(groupMessage('m1'));
    const lookup = gate();
    let held = false;
    n.channel.set('source bot', async body => {
      if (body.operation === 'directory' && !held) {
        held = true;
        await lookup.wait();
      }
      return n.bot(0).receivePeer(body);
    });
    // Drive the source into the parked peer acceptance; do not await it (it is blocked on the gate).
    const relay = n.bot(0).tick();
    await lookup.waiting;
    // The initiator stops the target while the admission is parked before its task exists.
    await n.bot(1).receive(groupMessage('stop-during-wait', '/stop', 'alice', 'room'));
    lookup.open();
    await relay;
    await n.tickAll(2);
    expect(n.tasks(1).filter(t => t.relay)).toEqual([]);
    // The cancellation is persisted as the request id's terminal receipt (durable across replay/restart).
    const cancelledReceipts = Object.values(n.state(1).native.peerReceipts ?? {}).filter(r => r.operation === 'mention');
    expect(cancelledReceipts).toHaveLength(1);
    expect(cancelledReceipts[0]).toMatchObject({ status: 'cancelled' });
    expect(n.core(1).requests).toHaveLength(0);
    // The source got a definite cancellation and does not retry the request.
    expect(mentionCalls(n.events)).toHaveLength(1);
    const intent = n.tasks(0).flatMap(t => t.mentions ?? [])[0];
    expect(intent).toMatchObject({ status: 'rejected', reason: 'cancelled' });
    // Mutation: dropping the cancelled-hand-over branch of the /stop command
    // answers 「当前没有运行中的任务。」 here, as before.
    const stopAnswers = n.events.filter(e => e.kind === 'reply' && e.bot === 'target bot').map(e => e.text);
    expect(stopAnswers).toContain('已停止其他机器人转交过来的请求。');
    expect(stopAnswers).not.toContain('当前没有运行中的任务。');
    // Nothing about the stop or the hand-over outlives them.
    expect(n.bot(1).mentionAdmissions.size).toBe(0);
    expect(n.bot(1).stopCancelledMentions.size).toBe(0);
  });

  // K3：cancelled 必须是 requestId 的持久幂等终态——响应丢失后同 id 重试、
  // 以及取消回执落盘后的重启重放，都不得重新受理。变异：取消不落回执即变红。
  it('keeps a cancellation durable across a lost response, retry and restart', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const n = network();
    await n.greet(1);
    n.core(0).answer('@target bot 请看');
    await n.bot(0).receive(groupMessage('m1'));
    const lookup = gate();
    let held = false;
    n.channel.set('source bot', async body => {
      if (body.operation === 'directory' && !held) {
        held = true;
        await lookup.wait();
      }
      return n.bot(0).receivePeer(body);
    });
    // The first cancelled answer is produced and persisted, then its HTTP response is lost.
    let loseFirst = true;
    n.channel.set('target bot', async body => {
      const result = await n.bot(1).receivePeer(body);
      if (loseFirst && body.operation === 'mention') {
        loseFirst = false;
        throw new Error('socket hang up');
      }
      return result;
    });
    const relay = n.bot(0).tick();
    await lookup.waiting;
    await n.bot(1).receive(groupMessage('stop-durable', '/stop', 'alice', 'room'));
    lookup.open();
    await relay;
    // The source retries the same request id after the first backoff.
    vi.setSystemTime(Date.now() + WECOM_MENTION_RETRY_DELAYS_MS[0]);
    await n.bot(0).tick();
    const calls = mentionCalls(n.events);
    expect(calls).toHaveLength(2);
    expect(n.tasks(1).filter(t => t.relay)).toEqual([]);
    const receipts = Object.values(n.state(1).native.peerReceipts ?? {}).filter(r => r.operation === 'mention');
    expect(receipts).toHaveLength(1);
    expect(receipts[0]).toMatchObject({ status: 'cancelled' });
    expect(n.core(1).requests).toHaveLength(0);
    expect(n.tasks(0).flatMap(t => t.mentions ?? [])[0]).toMatchObject({ status: 'rejected', reason: 'cancelled' });
    // Restart from the persisted state: the replay still answers cancelled.
    const restarted = n.restart(1);
    const replay = await restarted.receivePeer(calls[0].body);
    expect(replay).toMatchObject({ ok: false, reason: 'cancelled' });
    expect(n.tasks(1).filter(t => t.relay)).toEqual([]);
  });

  // The stop identity must be the stable chat+user tuple, not the mode/epoch-derived route.
  const SHARED_MODE = {
    p2pMode: 'chat' as const,
    regularGroupReplyMode: 'chat' as const,
    regularGroupMentionMode: 'never' as const,
  };
  const EPOCH_A = '00000000-0000-4000-8000-00000000000a';
  const EPOCH_B = '00000000-0000-4000-8000-00000000000b';
  const setGroupMode = (net: ReturnType<typeof network>, index: number, shared: boolean, epoch: string): void => {
    const conn = net.connections[index];
    const cfg = JSON.parse(readFileSync(conn.file, 'utf8'));
    if (shared) {
      cfg.sessionMode = SHARED_MODE;
      cfg.sessionModeEpoch = epoch;
    } else {
      delete cfg.sessionMode;
      delete cfg.sessionModeEpoch;
    }
    writeFileSync(conn.file, JSON.stringify(cfg));
  };
  async function stopDuringSessionModeSwitch(startShared: boolean): Promise<void> {
    const n = network();
    await n.greet(1);
    if (startShared) {
      setGroupMode(n, 1, true, EPOCH_A);
    }
    n.core(0).answer('@target bot 请看');
    await n.bot(0).receive(groupMessage('m1'));
    const lookup = gate();
    let held = false;
    n.channel.set('source bot', async body => {
      if (body.operation === 'directory' && !held) {
        held = true;
        await lookup.wait();
      }
      return n.bot(0).receivePeer(body);
    });
    const relay = n.bot(0).tick();
    await lookup.waiting;
    // Switch the group session mode (and epoch) while acceptance is parked.
    setGroupMode(n, 1, !startShared, EPOCH_B);
    await n.bot(1).receive(groupMessage('stop-mode-switch', '/stop', 'alice', 'room'));
    lookup.open();
    await relay;
    await n.tickAll(2);
    expect(n.tasks(1).filter(t => t.relay)).toEqual([]);
  }
  it('still cancels when the group mode switches per-user to shared during the wait', () => stopDuringSessionModeSwitch(false));
  it('still cancels when the group mode switches shared to per-user during the wait', () => stopDuringSessionModeSwitch(true));

  // Only the person the hand-over acts for can stop it while it is parked.
  // Mutation: marking every parked hand-over of the group, whoever sent the /stop, turns this red.
  it('does not cancel a parked hand-over on someone else\'s /stop in the same group', async () => {
    const n = network();
    await n.greet(1);
    n.core(0).answer('@target bot 请看');
    await n.bot(0).receive(groupMessage('m1'));
    const lookup = gate();
    let held = false;
    n.channel.set('source bot', async body => {
      if (body.operation === 'directory' && !held) {
        held = true;
        await lookup.wait();
      }
      return n.bot(0).receivePeer(body);
    });
    const relay = n.bot(0).tick();
    await lookup.waiting;
    await n.bot(1).receive(groupMessage('stop-bob', '/stop', 'bob', 'room'));
    lookup.open();
    await relay;
    await n.tickAll(2);
    expect(n.tasks(1).filter(t => t.relay)).toHaveLength(1);
    expect(n.tasks(0).flatMap(t => t.mentions ?? [])[0]).toMatchObject({ status: 'accepted' });
    const stopAnswers = n.events.filter(e => e.kind === 'reply' && e.bot === 'target bot').map(e => e.text);
    expect(stopAnswers).toContain('当前没有运行中的任务。');
    expect(n.bot(1).stopCancelledMentions.size).toBe(0);
  });

  // A /stop that cancels the requester's own parked hand-over while someone
  // else's task holds the shared group route: that task is not stopped, the
  // stop is answered as before, and the hand-over is cancelled all the same.
  // Mutation: dropping the settle-time cleanup in receive() leaves the receipt
  // of this /stop behind (the /stop command never ran to consume it).
  it('cancels the hand-over but not the other member\'s task holding the shared route, leaving nothing behind', async () => {
    const n = network();
    setGroupMode(n, 1, true, EPOCH_A);
    await n.greet(1);
    n.core(0).answer('@target bot 请看');
    await n.bot(0).receive(groupMessage('m1'));
    const lookup = gate();
    let held = false;
    n.channel.set('source bot', async body => {
      if (body.operation === 'directory' && !held) {
        held = true;
        await lookup.wait();
      }
      return n.bot(0).receivePeer(body);
    });
    const relay = n.bot(0).tick();
    await lookup.waiting;
    // Bob's own message takes the shared route while alice's hand-over is parked.
    await n.bot(1).receive(groupMessage('bob-1', '帮我看看日志', 'bob', 'room'));
    const bobTask = () => n.tasks(1).find(t => t.message.messageId === 'bob-1');
    expect(bobTask()).toBeDefined();
    await n.bot(1).receive(groupMessage('stop-other', '/stop', 'alice', 'room'));
    lookup.open();
    await relay;
    await n.tickAll(2);
    expect(n.tasks(1).filter(t => t.relay)).toEqual([]);
    const receipts = Object.values(n.state(1).native.peerReceipts ?? {}).filter(r => r.operation === 'mention');
    expect(receipts).toEqual([expect.objectContaining({ status: 'cancelled' })]);
    expect(bobTask()!.stopRequested).toBeFalsy();
    expect(n.core(1).core.interrupt).not.toHaveBeenCalled();
    const stopAnswers = n.events.filter(e => e.kind === 'reply' && e.bot === 'target bot').map(e => e.text);
    // The other member's task is not stopped, and the same /stop also cancels
    // alice's parked hand-over: one reply states both facts.
    expect(stopAnswers).toContain('当前任务由其他成员发起，请由发起人停止任务。已停止其他机器人转交过来的请求。');
    expect(n.bot(1).mentionAdmissions.size).toBe(0);
    expect(n.bot(1).stopCancelledMentions.size).toBe(0);
  });

  // The false arm of the merged guard reply: with no parked hand-over cancelled,
  // the answer stays the original one-member sentence and gains no 转交 clause.
  // Mutation: making the guard always append the clause turns this red.
  it('keeps the plain other-member stop reply when no hand-over was cancelled', async () => {
    const n = network();
    setGroupMode(n, 1, true, EPOCH_A);
    await n.greet(1);
    await n.bot(1).receive(groupMessage('bob-plain', '帮我看看日志', 'bob', 'room'));
    const bobTask = () => n.tasks(1).find(t => t.message.messageId === 'bob-plain');
    expect(bobTask()).toBeDefined();
    await n.bot(1).receive(groupMessage('stop-other-plain', '/stop', 'alice', 'room'));
    await n.tickAll(2);
    const stopAnswers = n.events.filter(e => e.kind === 'reply' && e.bot === 'target bot').map(e => e.text);
    expect(stopAnswers).toContain('当前任务由其他成员发起，请由发起人停止任务。');
    expect(stopAnswers.some(text => text.includes('已停止其他机器人转交过来的请求'))).toBe(false);
    expect(bobTask()!.stopRequested).toBeFalsy();
    expect(n.core(1).core.interrupt).not.toHaveBeenCalled();
  });

  // A /stop that cancels the requester's own parked hand-over while her own
  // task holds the route: the task stop and the hand-over cancellation are both
  // stated in the one reply. The source side treats `cancelled` as silent, so
  // this reply is the only confirmation the initiator gets.
  // Mutation: dropping the cancelledMention composition in the active branch turns this red.
  it('states both the task stop and the parked hand-over cancellation when the same user owns the active task', async () => {
    const n = network();
    await n.greet(1);
    n.core(0).answer('@target bot 请看');
    await n.bot(0).receive(groupMessage('m1'));
    const lookup = gate();
    let held = false;
    n.channel.set('source bot', async body => {
      if (body.operation === 'directory' && !held) {
        held = true;
        await lookup.wait();
      }
      return n.bot(0).receivePeer(body);
    });
    const relay = n.bot(0).tick();
    await lookup.waiting;
    // alice starts her own task while her hand-over acceptance is parked.
    await n.bot(1).receive(groupMessage('alice-own-task', '先处理自己的任务', 'alice', 'room'));
    expect(n.tasks(1).find(t => t.message.messageId === 'alice-own-task')).toBeDefined();
    await n.bot(1).receive(groupMessage('stop-own-active', '/stop', 'alice', 'room'));
    const stopAnswers = n.events.filter(e => e.kind === 'reply' && e.bot === 'target bot').map(e => e.text);
    expect(stopAnswers).toContain('已请求停止当前任务，也停止了其他机器人转交过来的请求。');
    expect(stopAnswers).not.toContain('已请求停止当前任务。');
    expect(n.tasks(1).find(t => t.message.messageId === 'alice-own-task')).toMatchObject({ stopRequested: true });
    expect(Object.values(n.state(1).native.peerReceipts ?? {}).filter(r => r.operation === 'mention'))
      .toEqual([expect.objectContaining({ status: 'cancelled' })]);
    lookup.open();
    await relay;
    await n.tickAll(2);
    expect(n.tasks(1).filter(t => t.relay)).toEqual([]);
    expect(n.bot(1).mentionAdmissions.size).toBe(0);
    expect(n.bot(1).stopCancelledMentions.size).toBe(0);
  });

  // The fast task-stop branch must use the same /stop command gate as the lane:
  // a talk user whose command list excludes /stop gets 「需要管理权限」 and the
  // fast path must not mark (let alone interrupt) her own task before that refusal.
  // Mutation: restoring the weak allowed()-only task gate turns this red.
  it('does not stop the own task on the fast path when talk lacks /stop in its command list', async () => {
    const n = network();
    n.connections[0].write({ botToBotMention: true }, ['bob']);
    n.connections[1].write({ botToBotMention: true }, ['bob']);
    n.connections[1].override({ canTalkDaemonCommands: ['/status'] });
    await n.greet(1);
    await n.bot(0).receive(groupMessage('grant-0', '/grant alice talk', 'bob', 'room'));
    await n.bot(1).receive(groupMessage('grant-1', '/grant alice talk', 'bob', 'room'));
    await n.bot(1).receive(groupMessage('alice-task-perm', '帮我看看日志', 'alice', 'room'));
    expect(n.tasks(1).find(t => t.message.messageId === 'alice-task-perm')).toBeDefined();
    await n.bot(1).receive(groupMessage('stop-perm', '/stop', 'alice', 'room'));
    expect(n.tasks(1).find(t => t.message.messageId === 'alice-task-perm')?.stopRequested).toBeFalsy();
    const stopAnswers = n.events.filter(e => e.kind === 'reply' && e.bot === 'target bot').map(e => e.text);
    expect(stopAnswers).toContain('此操作需要管理权限。');
    await n.tickAll(2);
    expect(n.core(1).core.interrupt).not.toHaveBeenCalled();
  });

  // K3：/stop 一回复「已停止…」，取消就必须已经落盘。回复之后、受理醒来之前
  // 网关重启，来源用同一个请求重试时不得被接手。
  // 变异：/stop 快速路径不写 cancelled 回执（只留受理醒来时补写）即变红。
  it('keeps the stop it already answered when the gateway restarts before the parked hand-over wakes', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const n = network();
    await n.greet(1);
    n.core(0).answer('@target bot 请看');
    await n.bot(0).receive(groupMessage('m1'));
    const lookup = gate();
    let held = false;
    n.channel.set('source bot', async body => {
      if (body.operation === 'directory' && !held) {
        held = true;
        await lookup.wait();
      }
      return n.bot(0).receivePeer(body);
    });
    const relay = n.bot(0).tick();
    await lookup.waiting;
    await n.bot(1).receive(groupMessage('stop-restart', '/stop', 'alice', 'room'));
    expect(n.events.filter(e => e.kind === 'reply' && e.bot === 'target bot').map(e => e.text))
      .toContain('已停止其他机器人转交过来的请求。');
    // The target restarts on the same state file before the parked admission wakes.
    const old = n.bot(1);
    old.halt();
    n.restart(1);
    lookup.open();
    await relay;
    vi.setSystemTime(Date.now() + WECOM_MENTION_RETRY_DELAYS_MS[0] + 1);
    await n.bot(0).tick();
    await n.tickAll(2);
    expect(mentionCalls(n.events).length).toBeGreaterThanOrEqual(2);
    expect(n.tasks(1).filter(t => t.relay)).toEqual([]);
    expect(n.core(1).requests).toHaveLength(0);
    expect(n.tasks(0).flatMap(t => t.mentions ?? [])[0]).toMatchObject({ status: 'rejected', reason: 'cancelled' });
    const receipts = Object.values(n.state(1).native.peerReceipts ?? {}).filter(r => r.operation === 'mention');
    expect(receipts).toEqual([expect.objectContaining({ status: 'cancelled' })]);
  });

  // A /stop the lane refuses (talk permission without /stop) cancels nothing.
  // Mutation: marking the parked hand-over before the talk-command gate turns this red.
  it('leaves the hand-over alone when the requester may talk but not /stop', async () => {
    const n = network();
    // Only bob may operate; alice talks in this group by a grant on both bots.
    n.connections[0].write({ botToBotMention: true }, ['bob']);
    n.connections[1].write({ botToBotMention: true }, ['bob']);
    n.connections[1].override({ canTalkDaemonCommands: ['/status'] });
    await n.greet(1);
    await n.bot(0).receive(groupMessage('grant-0', '/grant alice talk', 'bob', 'room'));
    await n.bot(1).receive(groupMessage('grant-1', '/grant alice talk', 'bob', 'room'));
    n.core(0).answer('@target bot 请看');
    await n.bot(0).receive(groupMessage('m1'));
    const lookup = gate();
    let held = false;
    n.channel.set('source bot', async body => {
      if (body.operation === 'directory' && !held) {
        held = true;
        await lookup.wait();
      }
      return n.bot(0).receivePeer(body);
    });
    const relay = n.bot(0).tick();
    await lookup.waiting;
    await n.bot(1).receive(groupMessage('stop-talk', '/stop', 'alice', 'room'));
    lookup.open();
    await relay;
    await n.tickAll(2);
    const stopAnswers = n.events.filter(e => e.kind === 'reply' && e.bot === 'target bot').map(e => e.text);
    expect(stopAnswers).toContain('此操作需要管理权限。');
    expect(n.tasks(1).filter(t => t.relay)).toHaveLength(1);
    expect(n.tasks(0).flatMap(t => t.mentions ?? [])[0]).toMatchObject({ status: 'accepted' });
    expect(n.bot(1).stopCancelledMentions.size).toBe(0);
  });

  // Mutation: handing over only to the peers running when the reply is read (mentionablePeers) turns this red.
  it('hands over to a peer that was restarting when the reply named it, once it is back', async () => {
    const n = network();
    await n.greet(1);
    n.connections[1].online('starting');
    vi.useFakeTimers({ toFake: ['Date'] });
    n.core(0).answer('@target bot 请看');
    await n.bot(0).receive(groupMessage('m1'));
    await n.tickAll(2);
    // The turn was not offered the peer that is not running; its reply is still read for it.
    expect(n.core(0).requests[0].instruction).not.toContain(wecomMentionPeersLine(['target bot']));
    expect(mentionCalls(n.events)).toHaveLength(0);
    expect(n.tasks(1).filter(t => t.relay)).toEqual([]);
    n.connections[1].online();
    vi.setSystemTime(Date.now() + WECOM_MENTION_RETRY_DELAYS_MS[0]);
    await n.tickAll(2);
    expect(mentionCalls(n.events)).toHaveLength(1);
    expect(n.tasks(1).filter(t => t.relay)).toHaveLength(1);
    expect(n.tasks(0)[0].mentions[0]).toMatchObject({ status: 'accepted' });
    expect(sends(n.events, 'source bot')).toEqual([]);
  });

  // Mutation: telling every handed-over turn that its answer goes back (no noReturn in acceptMention) turns this red.
  it('tells the peer its answer will not go back when it may not hand over to the bot that mentioned it, and heads it so', async () => {
    const n = network();
    // The source lets fewer people talk than the peer: the peer takes its mentions, not the other way round.
    n.connections[0].write({ botToBotMention: true }, ['alice']);
    await n.greet(1);
    n.core(0).answer('@target bot 请看');
    await n.bot(0).receive(groupMessage('m1'));
    await n.tickAll(2);
    expect(n.core(1).requests.at(-1)!.instruction).toContain(wecomMentionRelayLine('source bot', 'mention', false));
    n.core(1).answer('看过了，没有问题。');
    await n.tickAll(3);
    // The peer says it is at work, then answers without an @ to the source; nothing goes back, and nothing is said about that.
    const peerPosts = sends(n.events, 'target bot').map(e => e.text);
    expect(peerPosts).toHaveLength(2);
    expect(peerPosts[0]).toBe(wecomMentionAck('source bot'));
    expect(peerPosts[1].startsWith(wecomMentionReplyPrefix('source bot', 'mention', false))).toBe(true);
    expect(peerPosts[1]).toContain('看过了');
    expect(mentionCalls(n.events).map(c => c.to)).toEqual(['target bot']);
  });

  // Mutation: dropping a reply whose source can no longer be handed over to (planMentions, `gone`) turns this red.
  it('tells the group when the answer cannot go back because trust changed after the peer took the mention', async () => {
    const n = network();
    await n.greet(1);
    n.core(0).answer('@target bot 请看');
    await n.bot(0).receive(groupMessage('m1'));
    await n.tickAll(2);
    expect(n.core(1).requests.at(-1)!.instruction).toContain(wecomMentionRelayLine('source bot'));
    // The source now lets fewer people talk: it no longer takes the peer's hand-overs.
    n.connections[0].write({ botToBotMention: true }, ['alice']);
    n.core(1).answer('看过了。');
    await n.tickAll(3);
    expect(mentionCalls(n.events).map(c => c.to)).toEqual(['target bot']);
    expect(sends(n.events, 'target bot').map(e => e.text)).toContain(wecomMentionNotice('unavailable', ['source bot']));
  });

  // Mutation: dropping the proactive check in emitProgressFrame turns this red.
  it('does not stream progress on a handed-over task, which has no platform callback to stream on', async () => {
    const n = network();
    n.connections[1].override({ disableStreamingCard: false });
    (n.core(1).core as any).progress = vi.fn(async (_sid: string, turnId: string) => ({ turnId, workerGeneration: 1, entries: [{ kind: 'text', text: '正在读代码' }] }));
    await n.greet(1);
    const start = n.events.length;
    n.core(0).answer('@target bot 请看');
    await n.bot(0).receive(groupMessage('m1'));
    await n.tickAll(3);
    expect(n.tasks(1).filter(t => t.relay && !t.delivered)).toHaveLength(1);
    expect((n.core(1).core as any).progress).toHaveBeenCalled();
    n.core(1).answer('看过了。');
    await n.tickAll(2);
    expect(n.events.slice(start).filter(e => e.bot === 'target bot' && e.kind === 'reply')).toEqual([]);
    expect(sends(n.events, 'target bot').some(e => e.text.includes('看过了'))).toBe(true);
  });

  // Mutation: telling every last failure as unavailable (no `uncertain` in relayMentions) turns this red.
  it('says it is not known whether the peer took it when the hand-over reached it but no answer ever came back', async () => {
    const n = network();
    await n.greet(1);
    n.channel.set('target bot', async body => {
      const answer = await n.bot(1).receivePeer(body);
      if (body.operation === 'mention') throw new Error('socket hang up');
      return answer;
    });
    vi.useFakeTimers({ toFake: ['Date'] });
    n.core(0).answer('@target bot 请看');
    await n.bot(0).receive(groupMessage('m1'));
    await n.bot(0).tick();
    await n.bot(0).tick();
    for (const delay of WECOM_MENTION_RETRY_DELAYS_MS) {
      vi.setSystemTime(Date.now() + delay);
      n.connections[1].online();
      await n.bot(0).tick();
    }
    expect(mentionCalls(n.events)).toHaveLength(WECOM_MENTION_RETRY_DELAYS_MS.length + 1);
    expect(n.tasks(1).filter(t => t.relay)).toHaveLength(1);
    expect(n.tasks(0)[0].mentions[0]).toMatchObject({ status: 'failed', reason: 'uncertain' });
    expect(sends(n.events, 'source bot').map(e => e.text)).toEqual([wecomMentionNotice('uncertain', ['target bot'])]);
  });

  // Mutation: keeping the doubt of an unanswered attempt after the peer answered busy (relayMentions) turns this red.
  it('once the asker answered busy, no longer doubts an earlier unanswered attempt of the reply going back', async () => {
    const n = network();
    await n.greet(1);
    let calls = 0;
    n.channel.set('source bot', async body => {
      if (body.operation !== 'mention') return n.bot(0).receivePeer(body);
      calls += 1;
      if (calls === 1) throw new Error('socket hang up');
      if (calls === 2) return { ok: false, reason: 'busy' };
      throw new Error('wecom_peer_offline');
    });
    vi.useFakeTimers({ toFake: ['Date'] });
    n.core(0).answer('@target bot 请看');
    n.core(1).answer('看过了。');
    await n.bot(0).receive(groupMessage('m1'));
    await n.tickAll(4);
    expect(calls).toBe(1);
    vi.setSystemTime(Date.now() + WECOM_MENTION_RETRY_DELAYS_MS[0]);
    await n.bot(1).tick();
    expect(calls).toBe(2);
    for (const delay of [WECOM_MENTION_BUSY_RETRY_DELAYS_MS[0], ...WECOM_MENTION_RETRY_DELAYS_MS]) {
      vi.setSystemTime(Date.now() + delay);
      n.connections[0].online();
      await n.bot(1).tick();
    }
    expect(calls).toBe(2 + WECOM_MENTION_RETRY_DELAYS_MS.length + 1);
    expect(n.tasks(1).find(t => t.relay)!.mentions[0]).toMatchObject({ kind: 'reply', status: 'failed', reason: 'unavailable' });
    expect(sends(n.events, 'target bot').map(e => e.text)).toContain(wecomMentionNotice('unavailable', ['source bot']));
  });

  // Mutation: rebuilding a handed-over turn for a new session without noReturn (tick.ts renewSession) turns this red.
  it('keeps telling a handed-over turn its answer will not go back when its session is renewed', async () => {
    const n = network();
    n.connections[0].write({ botToBotMention: true }, ['alice']);
    // The person already has a session with the peer; the core has lost it by the time the hand-over runs.
    n.core(1).answer('你好');
    await n.bot(1).receive(groupMessage('h0', '你好'));
    await n.tickAll(2);
    const trigger = n.core(1).core.trigger;
    let lost = true;
    n.core(1).core.trigger = vi.fn(async (request: TriggerRequest) => {
      if (lost && request.target.sessionId) {
        lost = false;
        throw new CoreRejectedError('session not found', 404, 'session_not_found');
      }
      return trigger(request);
    });
    n.core(0).answer('@target bot 请看');
    await n.bot(0).receive(groupMessage('m1'));
    await n.tickAll(2);
    expect(lost).toBe(false);
    const renewed = n.core(1).requests.at(-1)!;
    expect(renewed.target.sessionId).toBeUndefined();
    expect(renewed.instruction).toContain(wecomMentionRelayLine('source bot', 'mention', false));
  });

  // Mutation: dropping the attempts cap before a request (relayMentions) turns this red (a seventh request).
  it('after the source went down during its last attempt, does not ask again and says it is not known whether the peer took it', async () => {
    const n = network();
    await n.greet(1);
    n.connections[1].online('starting');
    vi.useFakeTimers({ toFake: ['Date'] });
    n.core(0).answer('@target bot 请看');
    await n.bot(0).receive(groupMessage('m1'));
    await n.bot(0).tick();
    await n.bot(0).tick();
    for (const delay of WECOM_MENTION_RETRY_DELAYS_MS.slice(0, -1)) {
      vi.setSystemTime(Date.now() + delay);
      await n.bot(0).tick();
    }
    expect(mentionCalls(n.events)).toHaveLength(0);
    expect(n.tasks(0)[0].mentions[0].attempts).toBe(WECOM_MENTION_RETRY_DELAYS_MS.length);
    // The peer is back; the source goes down while its last request is out.
    const out = gate();
    n.channel.set('target bot', async () => out.wait().then(() => ({})));
    vi.setSystemTime(Date.now() + WECOM_MENTION_RETRY_DELAYS_MS.at(-1)!);
    n.connections[1].online();
    void n.bot(0).tick();
    await out.waiting;
    n.bot(0).halt();
    n.channel.delete('target bot');
    const restarted = n.restart(0);
    vi.setSystemTime(Date.now() + 60_000);
    await restarted.tick();
    await restarted.tick();
    expect(mentionCalls(n.events)).toHaveLength(1);
    expect(n.tasks(0)[0].mentions[0]).toMatchObject({ status: 'failed', reason: 'uncertain' });
    expect(sends(n.events, 'source bot').map(e => e.text)).toEqual([wecomMentionNotice('uncertain', ['target bot'])]);
  });

  // Mutation: dropping the deadline check in relayMentions turns this red (handed over long after the reply).
  it('gives a hand-over up, and tells the group, when the source comes back past its deadline', async () => {
    const n = network();
    await n.greet(1);
    n.connections[1].online('starting');
    vi.useFakeTimers({ toFake: ['Date'] });
    n.core(0).answer('@target bot 请看');
    await n.bot(0).receive(groupMessage('m1'));
    await n.bot(0).tick();
    await n.bot(0).tick();
    expect(mentionCalls(n.events)).toHaveLength(0);
    // The source is down past the deadline; meanwhile the peer is back.
    n.bot(0).halt();
    n.connections[1].online();
    vi.setSystemTime(Date.now() + WECOM_MENTION_DEADLINE_MS + 1000);
    const restarted = n.restart(0);
    await restarted.tick();
    await restarted.tick();
    expect(mentionCalls(n.events)).toHaveLength(0);
    expect(n.tasks(1).filter(t => t.relay)).toEqual([]);
    expect(sends(n.events, 'source bot').map(e => e.text)).toEqual([wecomMentionNotice('expired', ['target bot'])]);
  });

  // Mutation: dropping the in-progress check of a request id in acceptMention turns this red (the copy answers busy).
  it('answers a second copy of a request still being taken as not known yet, so the source asks again', async () => {
    const n = network();
    await n.greet(1);
    let captured: NativePeerRequest | undefined;
    n.channel.set('target bot', async body => {
      if (body.operation === 'mention') {
        captured = body;
        throw new Error('socket hang up');
      }
      return n.bot(1).receivePeer(body);
    });
    n.core(0).answer('@target bot 请看');
    await n.bot(0).receive(groupMessage('m1'));
    await n.bot(0).tick();
    await n.bot(0).tick();
    expect(captured).toBeDefined();
    // The peer's taking of the first copy waits on its repository lookup.
    const lookup = gate();
    n.channel.set('source bot', async body => {
      if (body.operation === 'directory') await lookup.wait();
      return n.bot(0).receivePeer(body);
    });
    const first = n.bot(1).receivePeer(captured!);
    await lookup.waiting;
    const second = n.bot(1).receivePeer(captured!);
    lookup.open();
    const [a, b] = await Promise.allSettled([first, second]);
    expect(a).toEqual({ status: 'fulfilled', value: { ok: true, accepted: true } });
    expect(b).toMatchObject({ status: 'rejected', reason: { message: 'wecom_peer_dispatch_uncertain' } });
    expect(n.tasks(1).filter(t => t.relay)).toHaveLength(1);
  });

  // Mutation: dropping the second refusal check after the repository lookup (acceptMention) turns this red (two tasks).
  it('takes one of two bots\' hand-overs to the same conversation arriving together, and refuses the other as busy', async () => {
    const n = network(3);
    await n.greet(1);
    const captured: NativePeerRequest[] = [];
    n.channel.set('target bot', async body => {
      if (body.operation === 'mention') {
        captured.push(body);
        throw new Error('socket hang up');
      }
      return n.bot(1).receivePeer(body);
    });
    n.core(0).answer('@target bot 一');
    n.core(2).answer('@target bot 二');
    await n.bot(0).receive(groupMessage('m1'));
    await n.bot(2).receive(groupMessage('m2'));
    await n.bot(0).tick();
    await n.bot(0).tick();
    await n.bot(2).tick();
    await n.bot(2).tick();
    expect(captured.map(body => body.sourceId)).toEqual([n.connections[0].id, n.connections[2].id]);
    // Both wait on the peer's repository lookup, which asks the other two bots.
    const lookup = gate();
    for (const index of [0, 2]) {
      n.channel.set(n.connections[index].name, async body => {
        if (body.operation === 'directory') await lookup.wait();
        return n.bot(index).receivePeer(body);
      });
    }
    const answers = Promise.all(captured.map(body => n.bot(1).receivePeer(body)));
    await lookup.waiting;
    await new Promise(resolve => setImmediate(resolve));
    lookup.open();
    expect(await answers).toEqual([{ ok: true, accepted: true }, { ok: false, reason: 'busy' }]);
    expect(n.tasks(1).filter(t => t.relay)).toHaveLength(1);
  });
});

describe('pruning what group mentions keep', () => {
  it('forgets a group nobody wrote in for a task retention period, and a hand-over receipt whose task is gone', () => {
    const now = 10 * WECOM_TASK_RETENTION_MS;
    const state: any = {
      version: 1, botId: 'b', routes: {}, seen: {}, tasks: { kept: { delivered: false, createdAt: now } },
      native: {
        grants: {}, requests: {}, receipts: {}, privateUsers: {}, selectedRepos: {}, actions: {}, epoch: 0,
        seenGroups: { fresh: now - 1000, stale: now - WECOM_TASK_RETENTION_MS - 1 },
        peerReceipts: {
          live: { hash: 'h', sourceId: 's', sourceUser: 'u', status: 'accepted', operation: 'mention', taskKey: 'kept', at: now - WECOM_DEDUPE_RETENTION_MS - 1 },
          gone: { hash: 'h', sourceId: 's', sourceUser: 'u', status: 'accepted', operation: 'mention', taskKey: 'missing', at: now - WECOM_DEDUPE_RETENTION_MS - 1 },
          recent: { hash: 'h', sourceId: 's', sourceUser: 'u', status: 'accepted', operation: 'mention', taskKey: 'missing', at: now - 1000 },
          fallback: { hash: 'h', sourceId: 's', sourceUser: 'u', status: 'accepted' },
        },
      },
    };
    pruneWecomState(state, now, WECOM_TASK_RETENTION_MS);
    expect(Object.keys(state.native.seenGroups)).toEqual(['fresh']);
    expect(Object.keys(state.native.peerReceipts).sort()).toEqual(['fallback', 'live', 'recent']);
  });
});
