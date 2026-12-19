import { EventEmitter } from 'node:events';
import type WebSocket from 'ws';
import { WecomTransport } from '../../src/im/wecom/protocol/transport.js';

// Exercise the real ACK queue. undefined means no reply, {} an incomplete reply.
class ScheduleSocket extends EventEmitter {
  messages: unknown[] = [];
  response?: { errcode?: unknown };
  send(data: string) {
    const frame = JSON.parse(data);
    const push = frame.cmd === 'aibot_send_msg' && frame.body.msgtype === 'markdown';
    if (push) this.messages.push(frame.body);
    const ack = push ? this.response : { errcode: 0 };
    if (ack) this.emit('message', Buffer.from(JSON.stringify({ headers: frame.headers, ...ack })));
  }
  terminate() { this.emit('close'); }
}

export async function scheduleTransport(botId: string) {
  const socket = new ScheduleSocket();
  const transport = new WecomTransport({
    botId, secret: 'fixture', ackTimeoutMs: 100, socketFactory: () => socket as unknown as WebSocket,
  });
  const ready = transport.start();
  socket.emit('open');
  await ready;
  return { transport, socket };
}
