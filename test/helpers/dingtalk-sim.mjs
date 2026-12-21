import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { WebSocketServer } from 'ws';

export const topic = '/v1.0/im/bot/messages/get';
export const paths = { open:'/v1.0/gateway/connections/open', oauth:'/v1.0/oauth2/accessToken', passive:'/robot/sendBySession',
  single:'/v1.0/robot/oToMessages/batchSend', group:'/v1.0/robot/groupMessages/send' };
export const wait = async (label, predicate, budget = 45_000) => {
  const until = performance.now() + budget;
  while (performance.now() < until) { const value = await predicate(); if (value) return value; await delay(70); }
  throw new Error(`DingTalkSim timeout: ${label}`);
};
export class DingTalkSim {
  calls = []; peers = []; acks = []; errors = []; openStatus = 200; openFaults = []; sendFaults = []; passiveStatus = 0; hold = false; sequence = 0;
  async start() {
    this.http = createServer(async (request, response) => {
      try {
        const path = new URL(request.url, 'http://127.0.0.1').pathname;
        // Host-local health probes may inspect the ephemeral listener. Answer
        // their root GET explicitly; every DingTalk business route below still
        // requires POST and contributes to this.errors on any violation.
        if (request.method === 'GET' && path === '/') {
          response.writeHead(200, { 'content-type': 'application/json' });
          response.end('{"ok":true}');
          return;
        }
        // WebSocket handshakes are legitimate GET upgrades, not DingTalk JSON
        // API calls. Bun 1.5 exposes them through the same request listener;
        // leave those to WebSocketServer instead of asserting POST and a body.
        if (request.headers.upgrade?.toLowerCase() === 'websocket') return;
        assert.equal(request.method, 'POST');
        let raw = ''; for await (const chunk of request) { raw += chunk; assert.ok(raw.length < 65536); }
        const body = JSON.parse(raw);
        this.calls.push({path, body});
        let status = 200, result;
        if (path === paths.open) {
          assert.equal(body.clientId,'sim-client'); assert.equal(body.subscriptions[0].topic,topic);
          status = this.openFaults.shift() ?? this.openStatus;
          if (status === 'timeout') return;
          result = { endpoint:'wss://wss-open-connection-cn-hz.dingtalk.com/connect', ticket:`fixture-${this.count(path)}` };
        } else if (path === paths.oauth) {
          assert.equal(body.appKey,'sim-client'); result = {accessToken:'sim-token',expireIn:7200};
        } else if (path === paths.passive) {
          assert.equal(request.headers['x-acs-dingtalk-access-token'], undefined); assert.equal(body.msgtype,'markdown');
          if (this.hold) return;
          result = {errcode:this.passiveStatus};
        } else {
          assert.ok([paths.single,paths.group].includes(path)); assert.equal(request.headers['x-acs-dingtalk-access-token'],'sim-token');
          assert.equal(body.robotCode,'sim-robot');
          if (path === paths.single) assert.deepEqual(body.userIds,['alice']); else assert.equal(body.openConversationId,'sim-group');
          status = this.sendFaults.shift() ?? 403;
          if (status === 'timeout') return;
          result = status === 202 ? {processQueryKey:'accepted'} : status === 200 ? {} : {code:'Forbidden.AccessDenied.AccessTokenPermissionDenied',message:'private-response-marker'};
        }
        response.writeHead(status, {'content-type':'application/json'}); response.end(JSON.stringify(result));
      } catch (error) { this.errors.push(error); response.writeHead(500); response.end(); }
    });
    this.sockets = new WebSocketServer({server:this.http, path:'/connect'});
    this.sockets.on('connection', (peer, request) => {
      const ticket = new URL(request.url, 'http://127.0.0.1').searchParams.get('ticket');
      if (this.peers.some(entry=>entry.ticket === ticket)) this.errors.push(new Error('reused ticket'));
      this.peers.push({peer,ticket});
      peer.on('message', data => { try { this.acks.push({peer,...JSON.parse(data.toString())}); } catch (error) { this.errors.push(error); } });
    });
    this.http.listen(0,'127.0.0.1'); await once(this.http,'listening'); this.base = `http://127.0.0.1:${this.http.address().port}`;
  }
  count(path) { return this.calls.filter(call=>call.path === path).length; }
  get peer() { return this.peers.at(-1).peer; }
  frame(data, custom = {}) {
    const messageId = `sim-wire-${++this.sequence}`;
    this.peer.send(JSON.stringify({type:custom.type ?? 'CALLBACK', headers:{messageId,topic:custom.topic ?? topic},data}));
    return messageId;
  }
  async ack(data, custom) {
    const id = this.frame(data,custom), peer = this.peer;
    return wait('ACK '+id, ()=>this.acks.find(ack=>ack.peer===peer && ack.headers.messageId === id));
  }
  message(id, text, overrides={}) {
    return JSON.stringify({msgId:id,conversationType:'1',conversationId:'sim-group',senderStaffId:'alice',chatbotCorpId:'sim-corp',senderCorpId:'sim-corp',
      robotCode:'sim-robot',isInAtList:true,msgtype:'text',text:{content:text},sessionWebhook:'https://oapi.dingtalk.com/robot/sendBySession?session=sim',
      sessionWebhookExpiredTime:Date.now()+600_000,...overrides});
  }
  async close() {
    for (const {peer} of this.peers) peer.terminate();
    this.sockets.close(); this.http.closeAllConnections(); await new Promise(done=>this.http.close(done));
  }
}
