import { InternalTaskRuntimeStore } from '../src/core/internal-task-runtime-store.js';
import { reconcileInternalWorkerExecutions } from '../src/services/internal-task-worker-runtime.js';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { hydrateInternalTaskOffer } from '../src/services/internal-task-artifact-context.js';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { InternalTaskTransport, InternalTaskWorkerInbox, createLarkInternalTaskProvider, type InternalTaskWireProvider, type InternalTaskWireWrite } from '../src/services/internal-task-transport.js';
import { INTERNAL_TASK_PREFIX, internalTaskFingerprint, type InternalTaskEnvelope } from '../src/services/internal-task-protocol.js';
import { InternalTaskInboxStore } from '../src/core/internal-task-inbox-store.js';
import { InternalTaskConsumer } from '../src/services/internal-task-consumer.js';
import { renderInternalTaskCard, readInternalTaskCard } from '../src/im/lark/internal-task-card.js';
import { INTERNAL_TASK_KINDS, admitInternalTaskMessage, validInternalTaskIngressConfig } from '../src/services/internal-task-protocol.js';

const native = vi.hoisted(() => ({ create: vi.fn(), reply: vi.fn(), detail: vi.fn(), uploadImage: vi.fn(), uploadFile: vi.fn(), download: vi.fn(), client: vi.fn() }));
vi.mock('../src/bot-registry.js', () => ({ getBotClient: native.client }));
vi.mock('../src/im/lark/api-gate.js', () => ({ executeWithLarkGate: async (_app: string, _op: string, fn: () => Promise<unknown>) => fn() }));
vi.mock('../src/im/lark/client.js', () => ({ getMessageDetail: native.detail, uploadImage: native.uploadImage, uploadFile: native.uploadFile, downloadMessageResource: native.download }));
const dirs: string[] = [], consumers: InternalTaskConsumer[] = [];
beforeEach(() => { vi.clearAllMocks(); native.client.mockReturnValue({ im: { v1: { message: { create: native.create, reply: native.reply } } } }); });
afterEach(() => { consumers.splice(0).forEach(c => c.stop()); vi.useRealTimers(); dirs.splice(0).forEach(dir => rmSync(dir, { recursive: true, force: true })); });
function directory() { const dir = mkdtempSync(join(tmpdir(), 'internal-transport-')); dirs.push(dir); return dir; }
const config = { appId: 'cli_main', fixedChatId: 'oc_internal', peers: [{ appId: 'cli_remote', openId: 'ou_remote_in_main_domain' }] };
function envelope(kind: InternalTaskEnvelope['kind'] = 'OFFER'): InternalTaskEnvelope {
  return { version: 1, eventId: `event_${kind}`, kind, taskId: 'task', parentTaskId: 'parent', attempt: 1, planRevision: 1, seq: 1,
    sourceAppId: 'cli_main', targetAppId: 'cli_remote', executionChatId: 'oc_internal', executionRootId: 'om_topic',
    payload: { goal: '请 @BotA 确认 <at user_id="ou_evil">x</at>; @_user_1; 日本語 🚀', code: 'const t = "<tag>";' } };
}
function wireProvider() { return { write: vi.fn(async (_input: InternalTaskWireWrite) => 'om_receipt') }; }

describe('fixed-group program transport', () => {
  it('creates one durable independent topic then sends real addressing without body mutation', async () => {
    const provider = wireProvider(), dir = directory();
    const transport = new InternalTaskTransport(dir, config, provider);
    expect(await transport.ensureTopic('parent', 'task', 1, 1)).toBe('om_receipt');
    expect(provider.write.mock.calls[0][0]).toMatchObject({ chatId: 'oc_internal', messageType: 'text' });
    expect(provider.write.mock.calls[0][0].rootId).toBeUndefined();
    await new InternalTaskTransport(dir, config, provider).ensureTopic('parent', 'task', 1, 1);
    expect(provider.write).toHaveBeenCalledTimes(1);
    const e = { ...envelope(), executionRootId: 'om_receipt' };
    await transport.sendEnvelope(e);
    const sent = provider.write.mock.calls[1][0];
    expect(sent.rootId).toBe('om_receipt');
    expect(sent.content.startsWith('<at user_id="ou_remote_in_main_domain"></at> ')).toBe(true);
    const json = sent.content.slice(sent.content.indexOf(INTERNAL_TASK_PREFIX) + INTERNAL_TASK_PREFIX.length);
    expect(json.includes('<at')).toBe(false); expect(JSON.parse(json)).toEqual(e);
  });
  it('separates identical task names in different parent requests', async () => {
    const provider = wireProvider(), transport = new InternalTaskTransport(directory(), config, provider);
    await transport.ensureTopic('parent_one', 'task', 1, 1); await transport.ensureTopic('parent_two', 'task', 1, 1);
    expect(provider.write).toHaveBeenCalledTimes(2);
    expect(provider.write.mock.calls[0][0].uuid).not.toBe(provider.write.mock.calls[1][0].uuid);
  });
  it('supports a physically separate worker returning RESULT to exact root with no dispatch registry', async () => {
    const provider = wireProvider();
    const remote = new InternalTaskTransport(directory(), { appId: 'cli_remote', fixedChatId: 'oc_internal', peers: [{ appId: 'cli_main', openId: 'ou_main_in_remote_domain' }] }, provider);
    await remote.sendEnvelope({ ...envelope('RESULT'), sourceAppId: 'cli_remote', targetAppId: 'cli_main' });
    expect(provider.write.mock.calls[0][0]).toMatchObject({ appId: 'cli_remote', chatId: 'oc_internal', rootId: 'om_topic' });
    expect(native.client).not.toHaveBeenCalled();
  });
  it('keeps the same provider idempotency key after uncertain receipt and refuses unsafe late replay', async () => {
    let now = 1000;
    const provider = wireProvider(); provider.write.mockRejectedValue(new Error('provider receipt lost'));
    const dir = directory(), transport = new InternalTaskTransport(dir, config, provider, () => now);
    await expect(transport.sendEnvelope(envelope())).rejects.toThrow('receipt lost');
    now += 1000;
    await expect(new InternalTaskTransport(dir, config, provider, () => now).sendEnvelope(envelope())).rejects.toThrow('receipt lost');
    expect(provider.write.mock.calls[0][0].uuid).toBe(provider.write.mock.calls[1][0].uuid);
    now += 56 * 60_000;
    await expect(transport.sendEnvelope(envelope())).rejects.toThrow('reconciliation required');
    expect(provider.write).toHaveBeenCalledTimes(2);
  });
  it('fences concurrent senders and conflicting retry content', async () => {
    let resolve!: (value: string) => void;
    const provider: InternalTaskWireProvider = { write: vi.fn(() => new Promise<string>(r => { resolve = r; })) };
    const dir = directory(), first = new InternalTaskTransport(dir, config, provider), second = new InternalTaskTransport(dir, config, provider);
    const pending = first.sendEnvelope(envelope());
    await expect(second.sendEnvelope(envelope())).rejects.toThrow('already claimed');
    resolve('om_sent'); await pending;
    await expect(second.sendEnvelope({ ...envelope(), payload: { goal: 'different' } })).rejects.toThrow('content conflict');
  });
  it('publishes artifacts once and downloads with explicit exact topic reference', async () => {
    const provider = { ...wireProvider(), upload: vi.fn(async () => 'file_key'), download: vi.fn(async () => {}) };
    const transport = new InternalTaskTransport(directory(), config, provider);
    const artifact = await transport.publishArtifact('om_topic', 'input', { type: 'file', name: 'context.md', bytes: Buffer.from('context') });
    await transport.publishArtifact('om_topic', 'input', { type: 'file', name: 'context.md', bytes: Buffer.from('context') });
    expect(provider.upload).toHaveBeenCalledTimes(1); expect(provider.write).toHaveBeenCalledTimes(1);
    await transport.downloadArtifact('om_topic', artifact, '/tmp/worker-context');
    expect(provider.download).toHaveBeenCalledWith(expect.objectContaining({ rootId: 'om_topic', chatId: 'oc_internal', messageId: 'om_receipt' }));
    await expect(transport.publishArtifact('om_topic', 'input', { type: 'file', name: 'context.md', bytes: Buffer.from('changed') })).rejects.toThrow('content conflict');
  });
});

describe('native Lark adapter boundaries', () => {
  it('round trips every kind through collapsed cards without active mentions from task data', async () => {
    const transport = new InternalTaskTransport(directory(), config, createLarkInternalTaskProvider('card'));
    native.detail.mockResolvedValue({ items: [{ message_id: 'om_topic', chat_id: 'oc_internal', deleted: false }] });
    native.reply.mockResolvedValue({ code: 0, data: { message_id: 'om_reply' } });
    for (const kind of INTERNAL_TASK_KINDS) {
      const e = envelope(kind);
      e.payload.spec = { instruction: '乘法 <at id=all></at>\n🚀', input: { x: 317, y: 29 } };
      e.payload.output = { content: '9193 <at id=ou_intruder></at>' };
      e.payload.outcome = 'completed';
      await transport.sendEnvelope(e);
      const sent = native.reply.mock.calls.at(-1)![0];
      expect(sent.path.message_id).toBe(e.executionRootId);
      expect(sent.data).toMatchObject({ msg_type: 'interactive', reply_in_thread: true });
      const card = JSON.parse(sent.data.content);
      const front = card.body.elements.slice(0, -1);
      const details = card.body.elements.at(-1);
      expect(details.expanded).toBe(false);
      expect(JSON.stringify([front, card.config, details.header])).not.toContain(INTERNAL_TASK_PREFIX);
      expect([...front, ...details.elements].filter(x => x.tag === 'markdown').map(x => x.content))
        .toEqual(['<at id=ou_remote_in_main_domain></at>']);
      if (kind === 'RESULT') expect(JSON.stringify(front)).toContain('9193');
      if (kind === 'OFFER') expect(JSON.stringify(front)).toContain('317');
      const read = readInternalTaskCard(JSON.stringify({ user_dsl: sent.data.content }));
      if (read.kind !== 'protocol') throw Error('missing data');
      const host = { senderType: 'bot', verifiedSourceAppId: e.sourceAppId, receiverAppId: e.targetAppId,
        chatId: e.executionChatId, rootId: e.executionRootId, fixedChatId: e.executionChatId,
        allowedAppIds: new Set([e.sourceAppId,e.targetAppId]) };
      expect(admitInternalTaskMessage(read.text, host)).toEqual({kind:'accepted',envelope:e,fingerprint:internalTaskFingerprint(e)});
      expect(admitInternalTaskMessage(read.text, {...host, rootId: 'other'}).kind).toEqual('rejected');
    }
  });
  it('reuses the original text topic and receipt after upgrading, including redelivery', async () => {
    const dir = directory();
    const e = envelope();
    const legacy = new InternalTaskTransport(dir, config, createLarkInternalTaskProvider(), () => 1);
    native.detail.mockResolvedValue({ items: [{ message_id: 'om_topic', chat_id: 'oc_internal', deleted: false }] });
    native.create.mockResolvedValue({ code: 0, data: { message_id: 'om_topic' } });
    native.reply.mockResolvedValue({ code: 0, data: { message_id: 'om_original' } });
    await legacy.ensureTopic('parent','task',1,1);
    await legacy.sendEnvelope(e);
    const card = new InternalTaskTransport(dir, config, createLarkInternalTaskProvider('card'), () => 32_000);
    expect(await card.ensureTopic('parent','task',1,1,{instruction:'核算'})).toBe('om_topic');
    expect(await card.sendEnvelope(e)).toBe('om_original');
    expect(native.create).toHaveBeenCalledOnce();
    expect(native.reply).toHaveBeenCalledOnce();
    expect(await card.retransmitUnconfirmed()).toBe(1);
    const retry = native.reply.mock.calls[1][0].data;
    const first = JSON.parse(native.reply.mock.calls[0][0].data.content).text;
    expect(readInternalTaskCard(retry.content)).toEqual({ kind: 'protocol', text: first.slice(first.indexOf(INTERNAL_TASK_PREFIX)) });
    expect(retry.uuid).not.toEqual(native.reply.mock.calls[0][0].data.uuid);
  });
  it('keeps the seed inert and refuses duplicate slots and ordinary card lookalikes', () => {
    const seed = renderInternalTaskCard(INTERNAL_TASK_PREFIX + JSON.stringify({ kind: 'TOPIC_SEED' }), { instruction:'核算 55' });
    expect(seed).toContain('55');
    expect(seed).not.toContain(INTERNAL_TASK_PREFIX);
    expect(readInternalTaskCard(seed).kind).toBe('consume');
    const wire = INTERNAL_TASK_PREFIX + JSON.stringify(envelope());
    const card = JSON.parse(renderInternalTaskCard('<at user_id="ou_remote"></at> ' + wire));
    const panel = card.body.elements.at(-1);
    panel.elements.push(panel.elements[0]);
    expect(readInternalTaskCard(JSON.stringify(card)).kind).toBe('consume');
    card.body.elements = [{tag:'markdown',content:wire}];
    expect(readInternalTaskCard(JSON.stringify(card)).kind).toBe('ordinary');
    expect(validInternalTaskIngressConfig({...config,enabled:true,presentation:'card'})).toBe(true);
    expect(validInternalTaskIngressConfig({...config,enabled:true,presentation:'wrong'})).toBe(false);
  });
  it.each(['"', '\\'])('budgets the final escaped request and reuses the file after switching formats (%s)', async char => {
    const dir = directory();
    const e = envelope('RESULT');
    e.payload = {outcome:'completed',output:{content:char.repeat(5400)},evidence:['checked'],sideEffect:'none'};
    expect(Buffer.byteLength(JSON.stringify(e))).toBeLessThan(20_000);
    native.detail.mockResolvedValue({ items: [{ message_id: 'om_topic', chat_id: 'oc_internal', deleted: false }] });
    native.uploadFile.mockResolvedValue('file_key');
    native.reply.mockImplementation(async ({data}) => ({code:0,data:{message_id:'om_' + data.msg_type}}));
    const send = (format: 'card'|'text') => new InternalTaskTransport(dir, config, createLarkInternalTaskProvider(format)).sendEnvelope(e);
    expect(await send('card')).toBe('om_interactive');
    expect(await send('text')).toBe('om_interactive');
    const requests = native.reply.mock.calls.map(([arg]) => arg.data);
    expect(requests.map(r => r.msg_type)).toEqual(['file','interactive']);
    for (const req of requests) expect(Buffer.byteLength(JSON.stringify(req))).toBeLessThanOrEqual(30_000);
    const decoded = readInternalTaskCard(requests[1].content);
    if (decoded.kind !== 'protocol') throw Error('missing file wire');
    const ref = JSON.parse(decoded.text.slice(INTERNAL_TASK_PREFIX.length)).payload.contextArtifact;
    expect(ref.messageId).toBe('om_file');
    expect(ref.size).toBe(Buffer.byteLength(JSON.stringify(e.payload)));
  });
  it.each([false,true])('hydrates an escaped legacy OFFER across restart and format change (old upload=%s)', async oldUpload => {
    const dir = directory(), e = envelope();
    e.payload = {instruction:'"'.repeat(5400)};
    expect(Buffer.byteLength(JSON.stringify(e))).toBeLessThan(20_000);
    const upload = vi.fn(async (_app:string,_type:string,_bytes:Buffer) => 'file_key');
    const {write} = wireProvider();
    const provider:InternalTaskWireProvider = {
      requiresArtifact:createLarkInternalTaskProvider('card').requiresArtifact, write, upload,
      download:async ({savePath})=>{writeFileSync(savePath,upload.mock.calls[0][2]);},
    };
    if (oldUpload) {
      const id='context_'+createHash('sha256').update(e.eventId).digest('hex');
      await new InternalTaskTransport(dir,config,provider).publishArtifact(e.executionRootId,id,
        {type:'file',name:'task-context.json',bytes:Buffer.from(JSON.stringify(e.payload))});
    }
    const transport = new InternalTaskTransport(dir,config,provider);
    await transport.sendEnvelope(e);
    await new InternalTaskTransport(dir,config,{...provider,requiresArtifact:()=>false}).sendEnvelope(e);
    expect(upload).toHaveBeenCalledTimes(1);
    expect(write).toHaveBeenCalledTimes(2);
    const expected = {...e.payload,identityMode:'independent_remote'};
    expect(JSON.parse(upload.mock.calls[0][2].toString())).toEqual(oldUpload ? e.payload : expected);
    const outer = JSON.parse(write.mock.calls[1][0].content.split(INTERNAL_TASK_PREFIX)[1]);
    expect(outer.payload.identityMode).toBe('independent_remote');
    expect((await hydrateInternalTaskOffer(outer,transport,directory())).payload).toEqual(expected);
    outer.payload.identityMode='original_local';
    await expect(hydrateInternalTaskOffer(outer,transport,directory())).rejects.toThrow('identity_mismatch');
  });
  it('uses only local app credentials, exact replies, and no top-level fallback', async () => {
    native.detail.mockResolvedValue({ items: [{ message_id: 'om_topic', chat_id: 'oc_internal', deleted: false }] });
    native.reply.mockResolvedValue({ code: 0, data: { message_id: 'om_reply' } });
    const provider = createLarkInternalTaskProvider();
    const input: InternalTaskWireWrite = { appId: 'cli_local', chatId: 'oc_internal', rootId: 'om_topic', uuid: 'stable', messageType: 'text', content: 'unchanged @BotA <tag>' };
    expect(await provider.write(input)).toBe('om_reply');
    expect(native.client).toHaveBeenCalledWith('cli_local');
    expect(native.reply).toHaveBeenCalledWith({ path: { message_id: 'om_topic' }, data: { msg_type: 'text', content: JSON.stringify({ text: input.content }), reply_in_thread: true, uuid: 'stable' } });
    native.detail.mockResolvedValue({ items: [{ message_id: 'om_topic', chat_id: 'oc_other', deleted: false }] });
    await expect(provider.write(input)).rejects.toThrow('mismatched');
    expect(native.create).not.toHaveBeenCalled(); expect(native.reply).toHaveBeenCalledTimes(1);
  });
  it.each(['file', 'image'] as const)('uses the receiving app’s own %s resource key', async type => {
    const content = JSON.stringify({ [type + '_key']: 'receiver_key' });
    native.detail.mockResolvedValue({ items: [{
      message_id: 'om_file', root_id: 'om_topic', chat_id: 'oc_internal', deleted: false,
      msg_type: type, body: { content },
    }] });
    await createLarkInternalTaskProvider().download!({
      appId: 'cli_remote', chatId: 'oc_internal', rootId: 'om_topic', messageId: 'om_file',
      key: 'sender_key', type, savePath: '/tmp/remote-context',
    });
    expect(native.download).toHaveBeenCalledWith('cli_remote', 'om_file', 'receiver_key', type,
      '/tmp/remote-context', undefined, { allowUserTokenFallback: false, quiet: true });
  });
  it.each([
    { msg_type: 'image', body: { content: '{"file_key":"wrong_type"}' } },
    { msg_type: 'file', body: { content: '{}' } },
    { msg_type: 'file', body: { content: 'not json' } },
    { msg_type: 'file', body: { content: '{"file_key":"invalid key"}' } },
    { msg_type: 'file', body: { content: '{"file_key":"valid_key"}' }, root_id: 'om_other' },
  ])('rejects missing, misplaced or corrupt recipient resources before download %#', async detail => {
    native.detail.mockResolvedValue({items:[{
      message_id: 'om_file', root_id: 'om_topic', chat_id: 'oc_internal', deleted: false, ...detail,
    }]});
    await expect(createLarkInternalTaskProvider().download!({
      appId: 'cli_remote', chatId: 'oc_internal', rootId: 'om_topic', messageId: 'om_file',
      key: 'sender_key', type:'file', savePath: '/tmp/remote-context',
    })).rejects.toThrow();
    expect(native.download).not.toHaveBeenCalled();
  });
});

describe('native send-edge cancellation fence',()=>{
 it.each(['initial','redelivery'] as const)('checks cancellation after root verification for %s; guard mutation releases an unsafe wire',async(mode)=>{
  async function scenario(dropFinalGuard:boolean){
   native.reply.mockReset();native.reply.mockResolvedValue({code:0,data:{message_id:'om_sent'}});
   native.detail.mockResolvedValue({items:[{message_id:'om_topic',chat_id:'oc_internal',deleted:false}]});
   const actual=createLarkInternalTaskProvider(),provider=dropFinalGuard?{...actual,write:(input:InternalTaskWireWrite)=>actual.write({...input,isCurrent:undefined})}:actual;
   let current=true,now=0;const transport=new InternalTaskTransport(directory(),config,provider,()=>now);
   const confirmation={...envelope(),kind:'CONFIRMATION' as const,payload:{blockId:'b'.repeat(64),outcome:'approved'}};
   if(mode==='redelivery'){await transport.sendEnvelope(confirmation,{isCurrent:()=>current});native.reply.mockClear();now=30_001;}
   let release!:(detail:unknown)=>void;native.detail.mockImplementationOnce(()=>new Promise(r=>{release=r;}));
   const pending=mode==='initial'?transport.sendEnvelope(confirmation,{isCurrent:()=>current}):transport.retransmitUnconfirmed(16,()=>current);
   await vi.waitFor(()=>expect(release).toBeTypeOf('function'));current=false;
   release({items:[{message_id:'om_topic',chat_id:'oc_internal',deleted:false}]});
   if(dropFinalGuard)await pending;else await expect(pending).rejects.toThrow('cancelled_at_send');
   return native.reply.mock.calls.length;
  }
  expect(await scenario(false)).toBe(0);expect(await scenario(true)).toBe(1);
 });
});

describe('durable worker controls', () => {
  it('receives CANCEL-before-OFFER across restarts and never launches the delayed offer', () => {
    const dir = directory(), controls = new InternalTaskWorkerInbox(dir, 'cli_remote');
    expect(controls.acceptControl(envelope('CANCEL'), 'a'.repeat(64))).toBe('processed');
    const restarted = new InternalTaskWorkerInbox(dir, 'cli_remote');
    expect(restarted.acceptControl(envelope(), 'b'.repeat(64))).toBe('processed');
    expect(restarted.claimOffers()).toEqual([]);
    expect(restarted.hasProcessedControl(envelope(), 'b'.repeat(64))).toBe(true);
  });
  it('fences startup claims, preserves cancellation after start, rejects route substitution', () => {
    const controls = new InternalTaskWorkerInbox(directory(), 'cli_remote');
    controls.acceptControl(envelope(), 'a'.repeat(64));
    const [claim] = controls.claimOffers(1000); expect(controls.claimOffers(1001)).toEqual([]);
    expect(controls.completeStart(claim, claim.sessionId)).toBe(true);
    expect(controls.acceptControl({ ...envelope('CANCEL'), executionRootId: 'om_wrong' }, 'b'.repeat(64))).toBe('rejected');
    controls.acceptControl(envelope('CANCEL'), 'c'.repeat(64));
    expect(controls.cancelledSessions()).toEqual([claim.sessionId]);
    expect(controls.sessionOffer(claim.sessionId)).toEqual(envelope());
    expect(controls.claimOffers(999999)).toEqual([]);
  });
  it('reports startup cancellation race instead of falsely acknowledging a running worker', () => {
    const controls = new InternalTaskWorkerInbox(directory(), 'cli_remote'); controls.acceptControl(envelope(), 'a'.repeat(64));
    const [claim] = controls.claimOffers(); controls.acceptControl(envelope('CANCEL'), 'b'.repeat(64));
    expect(controls.completeStart(claim, claim.sessionId)).toBe(false);
  });
  it('reserves the same worker session across claim expiry and cancellation before startup receipt', () => {
    const dir = directory(), controls = new InternalTaskWorkerInbox(dir, 'cli_remote'); controls.acceptControl(envelope(), 'a'.repeat(64));
    const [first] = controls.claimOffers(1000);
    const restarted = new InternalTaskWorkerInbox(dir, 'cli_remote'), [second] = restarted.claimOffers(121001);
    expect(second.sessionId).toBe(first.sessionId); expect(second.token).not.toBe(first.token);
    expect(restarted.completeStart(first)).toBe(false);
    expect(() => restarted.completeStart(second, 'random-session')).toThrow('reserved session');
    restarted.acceptControl(envelope('CANCEL'), 'b'.repeat(64));
    expect(restarted.cancelledSessions()).toEqual([second.sessionId]);
    expect(restarted.completeStart(second)).toBe(false);
  });
  it('persists worker responses before network and rejects changed terminal reports across restart', () => {
    const dir = directory(), controls = new InternalTaskWorkerInbox(dir,'cli_remote');
    controls.acceptControl(envelope(),'a'.repeat(64)); const [claim] = controls.claimOffers();
    controls.completeStart(claim); controls.queueReport(claim.sessionId,'ACK',{});
    const restarted = new InternalTaskWorkerInbox(dir,'cli_remote');
    restarted.queueReport(claim.sessionId,'ACK',{});
    expect(restarted.pendingReports()).toHaveLength(1);
    expect(restarted.pendingReports()[0]).toMatchObject({sourceAppId:'cli_remote',targetAppId:'cli_main',executionRootId:'om_topic',seq:1});
    restarted.reportSent(restarted.pendingReports()[0].eventId); expect(restarted.pendingReports()).toEqual([]);
    restarted.queueReport(claim.sessionId,'RESULT',{outcome:'completed',evidence:['proof'],output:'done',sideEffect:'none'});
    expect(()=>restarted.queueReport(claim.sessionId,'RESULT',{outcome:'failed'})).toThrow('conflict');
    restarted.acceptControl(envelope('CANCEL'),'b'.repeat(64));
    expect(()=>restarted.queueReport(claim.sessionId,'STARTED',{})).toThrow('unavailable');
  });
  it('program heartbeat waits for native receipt, coalesces by minute and never claims execution from fork admission', () => {
    vi.useFakeTimers();vi.setSystemTime(1100);
    const controls = new InternalTaskWorkerInbox(directory(),'cli_remote');
    controls.acceptControl(envelope(),'a'.repeat(64));const [claim]=controls.claimOffers();controls.completeStart(claim);
    reconcileInternalWorkerExecutions(controls,()=>({live:false,terminal:false,preparing:true}),1000);
    expect(controls.pendingReports().map(r=>r.kind)).toEqual(['ACK']);
    reconcileInternalWorkerExecutions(controls,()=>({live:true,terminal:false}),1000);
    expect(controls.pendingReports().map(r=>r.kind)).toEqual(['ACK']);
    controls.queueReport(claim.sessionId,'STARTED',{});
    for(let i=0;i<100;i++) reconcileInternalWorkerExecutions(controls,()=>({live:true,terminal:false}),1000+i);
    expect(controls.pendingReports().filter(r=>r.kind==='HEARTBEAT')).toHaveLength(1);
    expect(controls.pendingReports().some(r=>r.kind==='RESULT')).toBe(false);
  });
  it('durably reports missing or terminal workers as unknown, never replays and retains later authentic results', () => {
    const dir=directory(), controls=new InternalTaskWorkerInbox(dir,'cli_remote');
    controls.acceptControl(envelope(),'a'.repeat(64));const [claim]=controls.claimOffers();controls.completeStart(claim);
    controls.queueReport(claim.sessionId,'STARTED',{});
    const restarted=new InternalTaskWorkerInbox(dir,'cli_remote');
    reconcileInternalWorkerExecutions(restarted,()=>({live:false,terminal:false}),1000);
    reconcileInternalWorkerExecutions(restarted,()=>({live:false,terminal:false}),2000);
    expect(restarted.claimOffers()).toEqual([]);
    expect(restarted.pendingReports().filter(r=>r.kind==='RESULT')).toHaveLength(1);
    expect(restarted.pendingReports().find(r=>r.kind==='RESULT')?.payload).toMatchObject({outcome:'failed',sideEffect:'unknown'});
    restarted.queueReport(claim.sessionId,'RESULT',{outcome:'completed',evidence:['late write receipt'],output:'written',sideEffect:'confirmed'});
    expect(restarted.pendingReports().filter(r=>r.kind==='RESULT')).toHaveLength(2);
  });
  it('turn terminal without result is unknown even while worker process stays alive', () => {
    const controls=new InternalTaskWorkerInbox(directory(),'cli_remote');controls.acceptControl(envelope(),'a'.repeat(64));
    const [claim]=controls.claimOffers();controls.completeStart(claim);controls.queueReport(claim.sessionId,'STARTED',{});
    reconcileInternalWorkerExecutions(controls,()=>({live:true,terminal:true}),1000);
    expect(controls.pendingReports().find(r=>r.kind==='RESULT')?.payload.sideEffect).toBe('unknown');
  });
  it('100 persistent heartbeat reports update host state without creating parent wake actions', () => {
    vi.useFakeTimers();vi.setSystemTime(0);
    const dir=directory(),controls=new InternalTaskWorkerInbox(dir,'cli_remote'),runtime=new InternalTaskRuntimeStore(dir,'cli_main');
    runtime.transition({kind:'plan',parentTaskId:'parent',planRevision:1,eventId:'plan',tasks:[{taskId:'task',operationId:'read',producerId:'cli_remote',dependencies:[],inputDigest:'i',contractDigest:'c'}]});
    runtime.bindExecutionRoute('parent','task',1,1,{producerId:'cli_remote',chatId:'oc_internal',rootId:'om_topic'});
    controls.acceptControl(envelope(),'a'.repeat(64));const [claim]=controls.claimOffers();controls.completeStart(claim);controls.queueReport(claim.sessionId,'STARTED',{});
    for(let i=0;i<100;i++) {
      vi.setSystemTime(i*60_000);
      reconcileInternalWorkerExecutions(controls,()=>({live:true,terminal:false}),Date.now());
      const reports=controls.pendingReports();expect(reports.filter(r=>r.kind==='HEARTBEAT')).toHaveLength(1);
      for(const report of reports) {
        expect(runtime.acceptReport(report,internalTaskFingerprint(report))).toBe('processed');
        controls.reportSent(report.eventId);
      }
      expect(runtime.expireExecutions('parent')).toBe(0);
    }
    expect(runtime.pendingActions('parent').filter(a=>a.kind==='wake_review')).toEqual([]);
    expect(runtime.snapshot('parent')?.tasks.task.status).toBe('running');
  });
  it('persists peer presence, ignores stale sequence and rejects same-sequence conflicting load', () => {
    vi.useFakeTimers();vi.setSystemTime(120_001);
    const root=directory(),sender=new InternalTaskWorkerInbox(root,'cli_main'),receiver=new InternalTaskWorkerInbox(root,'cli_remote');
    sender.queuePresence('cli_remote','oc_internal','om_presence',0,2,120_000);
    sender.queuePresence('cli_remote','oc_internal','om_presence',2,2,120_001);
    const presence=sender.pendingReports()[0];expect(sender.pendingReports()).toHaveLength(1);expect(presence.payload.running).toBe(0);
    expect(receiver.acceptControl(presence,'a'.repeat(64))).toBe('processed');
    const received=new InternalTaskWorkerInbox(root,'cli_remote').observedPeers()[0];
    expect(received).toMatchObject({appId:'cli_main',presence:{online:true,running:0,capacity:2}});
    expect(receiver.acceptControl({...presence,eventId:'older',seq:1,payload:{online:false,running:1,capacity:2}},'b'.repeat(64))).toBe('processed');
    expect(receiver.observedPeers()[0]).toEqual(received);
    expect(receiver.acceptControl({...presence,eventId:'conflict',payload:{online:true,running:1,capacity:2}},'c'.repeat(64))).toBe('rejected');
    expect(receiver.claimOffers()).toEqual([]);
  });
  it('expires only old samples on restart, preserving receipts and results and bounding presence by sample time', () => {
    vi.useFakeTimers();vi.setSystemTime(120_001);
    const root=directory(),sender=new InternalTaskWorkerInbox(root,'cli_remote'),receiver=new InternalTaskWorkerInbox(root,'cli_main');
    sender.queuePresence('cli_main','oc_internal','om_presence',0,2);
    const [presence] = sender.pendingReports();
    sender.acceptControl(envelope(),internalTaskFingerprint(envelope()));
    const [claim]=sender.claimOffers();sender.completeStart(claim);
    sender.queueReceipt(envelope(),internalTaskFingerprint(envelope()));
    sender.queueReport(claim.sessionId,'ACK',{});
    sender.queueHeartbeat(claim.sessionId);
    sender.queueReport(claim.sessionId,'RESULT',{outcome:'completed',evidence:['done'],output:'ok',sideEffect:'none'});
    expect(sender.pendingReports().map(r=>r.kind)).toContain('HEARTBEAT');
    vi.setSystemTime(7_320_001);
    const restarted = new InternalTaskWorkerInbox(root,'cli_remote');
    expect(restarted.pendingReports().map(r=>r.kind).sort()).toEqual(['ACK','RECEIPT','RESULT']);
    expect(receiver.acceptControl(presence,internalTaskFingerprint(presence))).toBe('processed');
    expect(receiver.observedPeers()).toEqual([]);
    const future={...presence,seq:99999,eventId:'future'};
    receiver.acceptControl(future,internalTaskFingerprint(future));
    expect(receiver.observedPeers()).toEqual([]);
    restarted.queuePresence('cli_main','oc_internal','om_presence',1,2);
    const fresh=restarted.pendingReports().find(r=>r.kind==='PRESENCE')!;
    vi.setSystemTime(7_499_999);
    receiver.acceptControl(fresh,internalTaskFingerprint(fresh));
    expect(receiver.observedPeers()[0].presence.expiresAt).toBe(7_500_000);
    vi.setSystemTime(7_500_000);
    expect(receiver.observedPeers()).toEqual([]);
  });
  it('trusted presence is consumed by host controls without parent runtime or model dispatch', async () => {
    vi.useFakeTimers();const root=directory(),inbox=new InternalTaskInboxStore(root,'cli_remote'),controls=new InternalTaskWorkerInbox(root,'cli_remote');
    const runtime={acceptReport:vi.fn(()=> 'processed' as const)},consumer=new InternalTaskConsumer({getResources:()=>({inbox,runtime,controls})});consumers.push(consumer);consumer.start();
    inbox.accept({...envelope('PRESENCE'),seq:Math.floor(Date.now()/60_000),payload:{online:true,running:0,capacity:1}},'a'.repeat(64));
    await vi.advanceTimersByTimeAsync(1);expect(runtime.acceptReport).not.toHaveBeenCalled();expect(controls.observedPeers()).toHaveLength(1);
  });
  it('redelivers a lost IM event without a new business attempt, stops on durable application receipt, and bounds retry', async () => {
    vi.useFakeTimers();vi.setSystemTime(60_000);const root=directory(),provider=wireProvider();
    const sender=new InternalTaskTransport(root,config,provider),receiver=new InternalTaskWorkerInbox(root,'cli_remote'),sourceControls=new InternalTaskWorkerInbox(root,'cli_main'),offer=envelope();
    await sender.sendEnvelope(offer);expect(await sender.retransmitUnconfirmed()).toBe(0);
    vi.setSystemTime(90_001);expect(await sender.retransmitUnconfirmed()).toBe(1);
    expect(provider.write.mock.calls[1][0].uuid).not.toBe(provider.write.mock.calls[0][0].uuid);
    const replay=JSON.parse(provider.write.mock.calls[1][0].content.split(INTERNAL_TASK_PREFIX)[1]);expect(replay).toEqual(offer);
    const fp=internalTaskFingerprint(replay);receiver.acceptControl(replay,fp);receiver.queueReceipt(replay,fp);
    const receipt=receiver.pendingReports().find(r=>r.kind==='RECEIPT')!;
    expect(sourceControls.acceptControl(receipt,internalTaskFingerprint(receipt))).toBe('processed');
    vi.setSystemTime(900_000);expect(await new InternalTaskTransport(root,config,provider).retransmitUnconfirmed()).toBe(0);
    expect(receiver.claimOffers()).toHaveLength(1);expect(receiver.acceptControl(replay,fp)).toBe('duplicate');expect(receiver.claimOffers()).toEqual([]);
    const unconfirmed={...offer,eventId:'never_received',taskId:'other'};await sender.sendEnvelope(unconfirmed);
    for(let i=0;i<8;i++){vi.setSystemTime(1_000_000+i*600_000);await sender.retransmitUnconfirmed();}
    expect(provider.write.mock.calls.filter(([w])=>w.content.includes('never_received'))).toHaveLength(6);
  });
  it('isolates currentness failures per redelivery without charging unevaluated retry rounds', async () => {
    vi.useFakeTimers();vi.setSystemTime(60_000);const root=directory(),provider=wireProvider();
    const transport=new InternalTaskTransport(root,config,provider);
    const bad={...envelope('CANCEL'),eventId:'bad-cancel'},healthy={...envelope(),eventId:'healthy-offer'};
    await transport.sendEnvelope(bad);await transport.sendEnvelope(healthy);
    let badChecks=0,healthyChecks=0;
    for(let i=0;i<6;i++){
      vi.setSystemTime(90_001+i*300_001);
      await expect(transport.retransmitUnconfirmed(16,e=>{if(e.eventId==='bad-cancel'){badChecks++;throw new Error('read-only recovery');}healthyChecks++;return true;})).rejects.toThrow('read-only recovery');
    }
    expect(badChecks).toBe(6);expect(healthyChecks).toBe(5);
    expect(provider.write.mock.calls.filter(([w])=>w.content.includes('bad-cancel'))).toHaveLength(1);
    expect(provider.write.mock.calls.filter(([w])=>w.content.includes('healthy-offer'))).toHaveLength(6);
    expect(transport.nextRedeliveryAt()).toBeDefined();
  });
  it('bounds permanently stale predicates without charging a physical redelivery', async () => {
    vi.useFakeTimers();vi.setSystemTime(60_000);const root=directory(),provider=wireProvider(),transport=new InternalTaskTransport(root,config,provider);
    await transport.sendEnvelope(envelope());
    for(const at of[90_001,150_002,270_003,510_004,810_005]){vi.setSystemTime(at);await transport.retransmitUnconfirmed(16,()=>false);}
    expect(provider.write).toHaveBeenCalledTimes(1);expect(transport.nextRedeliveryAt()).toBeUndefined();
  });
  it('bounds repeated final-fence false results without writing an unused receipt timestamp', async () => {
    vi.useFakeTimers();vi.setSystemTime(60_000);const root=directory();let providerInvocations=0,physicalSends=0;
    const provider={write:vi.fn(async(input:InternalTaskWireWrite)=>{providerInvocations++;if(input.isCurrent&&!input.isCurrent())throw new Error('internal_envelope_cancelled_at_send');physicalSends++;return'om_receipt';})};
    const transport=new InternalTaskTransport(root,config,provider);await transport.sendEnvelope(envelope());
    let checks=0;const alternating=()=>++checks%2===1;
    for(const at of[90_001,150_002,270_003,510_004,810_005]){vi.setSystemTime(at);await expect(transport.retransmitUnconfirmed(16,alternating)).rejects.toThrow('internal_envelope_cancelled_at_send');}
    expect(providerInvocations).toBe(6);expect(physicalSends).toBe(1);expect(transport.nextRedeliveryAt()).toBeUndefined();
    vi.setSystemTime(900_006);await transport.retransmitUnconfirmed(16,()=>true);
    expect(physicalSends).toBe(1);expect(providerInvocations).toBe(6);
  });
  it('rolls back final predicate exceptions and their unused writes for recovery beyond the receipt window', async () => {
    const errorMessage='read-only recovery required';
    vi.useFakeTimers();vi.setSystemTime(60_000);const root=directory();let providerInvocations=0,physicalSends=0;
    const provider={write:vi.fn(async(input:InternalTaskWireWrite)=>{providerInvocations++;if(input.isCurrent&&!input.isCurrent())throw new Error('internal_envelope_cancelled_at_send');physicalSends++;return'om_receipt';})};
    const transport=new InternalTaskTransport(root,config,provider);await transport.sendEnvelope(envelope());
    let checks=0;const alternating=()=>{if(++checks%2===0)throw new Error(errorMessage);return true;};
    for(let i=0;i<5;i++){vi.setSystemTime(90_001+i*30_001);await expect(transport.retransmitUnconfirmed(16,alternating)).rejects.toThrow(errorMessage);}
    expect(providerInvocations).toBe(6);expect(physicalSends).toBe(1);expect(transport.nextRedeliveryAt()).toBeDefined();
    vi.setSystemTime(4_111_001);await transport.retransmitUnconfirmed(16,()=>true);
    expect(physicalSends).toBe(2);expect(providerInvocations).toBe(7);
  });
  it('uses a fresh monotonic defer timestamp after a slow healthy write and reports the predicate error', async () => {
    let now=60_000,delayHealthy=false;
    const provider={write:vi.fn(async(input:InternalTaskWireWrite)=>{if(delayHealthy&&input.content.includes('healthy-offer'))now+=30_000;return'om_receipt';})};
    const root=directory(),transport=new InternalTaskTransport(root,config,provider,()=>now);
    const healthy={...envelope(),eventId:'healthy-offer'},bad={...envelope('CANCEL'),eventId:'blocked-cancel'};
    await transport.sendEnvelope(healthy);now=61_000;await transport.sendEnvelope(bad);
    delayHealthy=true;now=91_001;
    await expect(transport.retransmitUnconfirmed(16,e=>{if(e.eventId==='blocked-cancel')throw new Error('blocked predicate');return true;})).rejects.toThrow('blocked predicate');
    expect(transport.nextRedeliveryAt()).toBe(151_001);
  });
  it('a lost receipt is regenerated on physical redelivery without receipt loops', () => {
    vi.useFakeTimers();vi.setSystemTime(60_000);const inbox=new InternalTaskWorkerInbox(directory(),'cli_remote'),offer=envelope(),fp=internalTaskFingerprint(offer);
    inbox.queueReceipt(offer,fp);const first=inbox.pendingReports()[0];inbox.reportSent(first.eventId);
    vi.setSystemTime(90_001);inbox.queueReceipt(offer,fp);const second=inbox.pendingReports()[0];expect(second.eventId).not.toBe(first.eventId);
    inbox.queueReceipt(second,internalTaskFingerprint(second));expect(inbox.pendingReports()).toHaveLength(1);
  });
  it('binds remote confirmation to the exact OFFER and preserves an immutable answer across restart',()=>{
    const root=directory(),controls=new InternalTaskWorkerInbox(root,'cli_remote'),offer=envelope();
    controls.acceptControl(offer,'a'.repeat(64));const [claim]=controls.claimOffers();controls.completeStart(claim);
    const approved={...offer,eventId:'confirmed',kind:'CONFIRMATION' as const,payload:{blockId:'b'.repeat(64),outcome:'approved'}};
    expect(controls.acceptControl({...approved,executionRootId:'om_other'},'c'.repeat(64))).toBe('rejected');
    expect(controls.acceptControl(approved,'d'.repeat(64))).toBe('processed');
    expect(new InternalTaskWorkerInbox(root,'cli_remote').confirmation(claim.sessionId,'b'.repeat(64))).toBe('approved');
    expect(controls.acceptControl({...approved,eventId:'changed',payload:{...approved.payload,outcome:'denied'}},'e'.repeat(64))).toBe('rejected');
    controls.acceptControl(envelope('CANCEL'),'f'.repeat(64));
    expect(controls.confirmation(claim.sessionId,'b'.repeat(64))).toBeUndefined();
    expect(controls.acceptControl({...approved,eventId:'late'},'1'.repeat(64))).toBe('rejected');
  });
  it('routes OFFER/CANCEL/RECEIPT through durable controls and ACK through parent runtime without model calls', async () => {
    vi.useFakeTimers();
    const dir = directory(), inbox = new InternalTaskInboxStore(dir, 'cli_remote'), controls = new InternalTaskWorkerInbox(dir, 'cli_remote');
    const runtime = { acceptReport: vi.fn(() => 'processed' as const) }, onControlProcessed = vi.fn();
    const consumer = new InternalTaskConsumer({ getResources: () => ({ inbox, runtime, controls }), onControlProcessed }); consumers.push(consumer); consumer.start();
    for (const kind of ['OFFER', 'CANCEL', 'RECEIPT', 'ACK'] as const) inbox.accept(kind==='RECEIPT'?{...envelope(kind),payload:{eventId:'offer',fingerprint:'a'.repeat(64)}}:envelope(kind), 'a'.repeat(64));
    expect(runtime.acceptReport).not.toHaveBeenCalled(); expect(onControlProcessed).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(runtime.acceptReport).toHaveBeenCalledTimes(1); expect(runtime.acceptReport.mock.calls[0][0].kind).toBe('ACK');
    expect(onControlProcessed).toHaveBeenCalledTimes(3); expect(controls.claimOffers()).toEqual([]);
  });
});
