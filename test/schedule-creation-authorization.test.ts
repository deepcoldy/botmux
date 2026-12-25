import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { config } from '../src/config.js';
import * as scheduler from '../src/core/scheduler.js';
import * as scheduleStore from '../src/services/schedule-store.js';
import { ScheduleAuthorityStore } from '../src/services/schedule-authority-store.js';
import {
  getBot,
  registerBot,
  __testOnly_resetBotRegistry,
} from '../src/bot-registry.js';
import {
  offerAuthorizationAtCreation,
  scheduleCreationAuthorizationFence,
  __resetUnattendedNoticesForTest,
} from '../src/core/capability-authorization.js';
import { parseTriggerUserAuthConfig } from '../src/services/trigger-user-auth.js';
import * as bytedcliAuth from '../src/services/bytedcli-auth.js';

const APP = 'cli_schedule_creation_fence';
const USER = 'ou_schedule_creator';
const OTHER = 'ou_schedule_replacement';

let root: string;
let store: ScheduleAuthorityStore;
let previousDataDir: string;

beforeEach(() => {
  previousDataDir = config.session.dataDir;
  root = mkdtempSync(join(tmpdir(), 'schedule-creation-fence-'));
  config.session.dataDir = join(root, 'data');
  __testOnly_resetBotRegistry();
  __resetUnattendedNoticesForTest();
  registerBot({
    larkAppId: APP,
    larkAppSecret: 'secret',
    cliId: 'claude-code',
    brand: 'feishu',
    triggerUserAuth: parseTriggerUserAuthConfig({
      enabled: true, capabilities: ['bytecloud'], credentialSource: 'local',
    })!,
  });
  scheduleStore.setScheduleScope(APP);
  store = ScheduleAuthorityStore.open(config.session.dataDir);
  store.initializeApp(APP, []);
  scheduler.setScheduleAuthorityStore(store);
  scheduler.setOwnerFilter(APP, true);
  vi.spyOn(bytedcliAuth, 'describeBytedcliAuth').mockResolvedValue({ state: 'needs-login' });
});

afterEach(() => {
  vi.restoreAllMocks();
  __resetUnattendedNoticesForTest();
  scheduler.stopScheduler();
  scheduler.setScheduleAuthorityStore(null);
  scheduler.setScheduleCreatedObserver(undefined);
  store.close();
  __testOnly_resetBotRegistry();
  config.session.dataDir = previousDataDir;
  rmSync(root, { recursive: true, force: true });
});

type Intervention = 'delete' | 'pause' | 'owner' | 'chat' | 'policy' | 'brand' | 'app';
const TASK_IDS: Record<Intervention, string> = {
  delete: 'fencedel', pause: 'fencepau', owner: 'fenceown', chat: 'fencecha',
  policy: 'fencepol', brand: 'fencebra', app: 'fenceapp',
};

function intervene(intervention: Intervention, taskId: string): void {
  switch (intervention) {
    case 'delete':
      expect(scheduler.removeTask(taskId)).toBe(true);
      return;
    case 'pause':
      expect(scheduler.disableTask(taskId)).toBe(true);
      return;
    case 'owner':
      expect(scheduler.updateTask(taskId, {
        creator: { openId: OTHER, unionId: 'on_schedule_replacement' },
      }).ok).toBe(true);
      return;
    case 'chat':
      expect(scheduler.updateTask(taskId, { chatId: 'oc_retargeted' }).ok).toBe(true);
      return;
    case 'policy':
      getBot(APP).config.triggerUserAuth = parseTriggerUserAuthConfig({
        enabled: true, capabilities: [], credentialSource: 'local',
      })!;
      return;
    case 'brand':
      getBot(APP).config.brand = 'lark';
      return;
    case 'app':
      getBot(APP).config.larkAppId = 'cli_replaced_app';
      return;
  }
}

describe('schedule-created authorization live fence', () => {
  it('delivers the private button card while the captured route remains current', async () => {
    const task = scheduler.addTask({
      id: 'fencecur', name: 'creation fence probe', schedule: 'every 30m', prompt: 'check', workingDir: '/repo',
      chatId: 'oc_original', larkAppId: APP, owner: { kind: 'human', openId: USER },
    });
    const botConfig = getBot(APP).config;
    const isCurrent = scheduleCreationAuthorizationFence({
      appId: APP, task, botConfig, liveBotConfig: () => getBot(APP).config,
    });
    vi.spyOn(bytedcliAuth, 'beginBytedcliLogin').mockResolvedValue({
      authUrl: 'https://cloud.example.test/auth', completeToken: 'challenge',
    });
    const sendDirect = vi.fn(async () => undefined);
    const sendCard = vi.fn(async () => 'om_private_card');
    await offerAuthorizationAtCreation({
      botConfig, openId: USER, locale: 'zh', isCurrent, sendDirect, sendCard, chatId: task.chatId,
    });
    expect(isCurrent()).toBe(true);
    expect(sendCard).toHaveBeenCalledOnce();
    expect(sendDirect).not.toHaveBeenCalled();
  });

  it.each<Intervention>(['delete', 'pause', 'owner', 'chat', 'policy', 'brand', 'app'])(
    '%s during asynchronous link issuance prevents every private card/text write',
    async intervention => {
      const task = scheduler.addTask({
        id: TASK_IDS[intervention],
        name: 'creation fence probe', schedule: 'every 30m', prompt: 'check', workingDir: '/repo',
        chatId: 'oc_original', larkAppId: APP,
        owner: { kind: 'human', openId: USER },
      });
      const botConfig = getBot(APP).config;
      const isCurrent = scheduleCreationAuthorizationFence({
        appId: APP, task, botConfig, liveBotConfig: () => getBot(APP).config,
      });
      expect(isCurrent()).toBe(true);

      let releaseLink!: () => void;
      const linkPending = new Promise<void>(resolve => { releaseLink = resolve; });
      const begin = vi.spyOn(bytedcliAuth, 'beginBytedcliLogin').mockImplementation(async () => {
        await linkPending;
        return { authUrl: 'https://cloud.example.test/auth', completeToken: 'challenge' };
      });
      const sendDirect = vi.fn(async () => undefined);
      const sendCard = vi.fn(async () => 'om_private_card');
      const pending = offerAuthorizationAtCreation({
        botConfig, openId: USER, locale: 'zh', isCurrent,
        sendDirect, sendCard, chatId: task.chatId,
      });
      await vi.waitFor(() => expect(begin).toHaveBeenCalledOnce());
      intervene(intervention, task.id);
      expect(isCurrent()).toBe(false);
      releaseLink();
      await pending;
      expect(sendDirect).not.toHaveBeenCalled();
      expect(sendCard).not.toHaveBeenCalled();
    },
  );

  it('retains the creation claim when an accepted card response and text response are both lost', async () => {
    const task = scheduler.addTask({
      id: 'fenceunk', name: 'creation unknown probe', schedule: 'every 30m', prompt: 'check', workingDir: '/repo',
      chatId: 'oc_original', larkAppId: APP, owner: { kind: 'human', openId: USER },
    });
    const botConfig = getBot(APP).config;
    const isCurrent = scheduleCreationAuthorizationFence({
      appId: APP, task, botConfig, liveBotConfig: () => getBot(APP).config,
    });
    vi.spyOn(bytedcliAuth, 'beginBytedcliLogin').mockResolvedValue({
      authUrl: 'https://cloud.example.test/auth', completeToken: 'challenge',
    });
    const sendCard = vi.fn(async () => { throw new Error('card accepted; response lost'); });
    const sendDirect = vi.fn(async () => { throw new Error('text response lost'); });
    const offer = () => offerAuthorizationAtCreation({
      botConfig, openId: USER, locale: 'zh', isCurrent, sendDirect, sendCard, chatId: task.chatId,
    });
    await offer();
    await offer();
    expect(sendCard).toHaveBeenCalledTimes(1);
    expect(sendDirect).toHaveBeenCalledTimes(1);
  });
});
