import { parseDingtalkConfig, readDingtalkSecret } from '../config/config.js';
import { DingtalkOutbound } from '../protocol/outbound.js';
import { DingtalkStream, type DingtalkStreamOptions } from '../protocol/transport.js';
import { DingtalkBridge, type DingtalkBridgeOptions } from './bridge.js';

/** Composed native gateway core. CLI/Fleet own locking, dedicated-core launch,
 * credential lifetime, and the call to tick() in the subsequent integration.
 * No implicit process start, intervals, real credentials or network at import. */
export function createDingtalkGateway(options: Omit<DingtalkBridgeOptions, 'reply'> & {
  request?: typeof fetch;
  socketFactory?: DingtalkStreamOptions['socketFactory'];
  secret?: () => string;
  onState?: DingtalkStreamOptions['onState'];
  signal?: AbortSignal;
}): { bridge: DingtalkBridge; stream: DingtalkStream; stop: () => Promise<void> } {
  const config = parseDingtalkConfig(options.config());
  const secret = options.secret ?? (() => readDingtalkSecret(config));
  const outbound = new DingtalkOutbound({
    clientId: config.clientId, secret, request: options.request, now: options.now, signal: options.signal,
    sanitize: text => text,
  });
  const bridge = new DingtalkBridge({ ...options, reply: (target, text) => outbound.reply(target, text) });
  const stream = new DingtalkStream({
    clientId: config.clientId, secret, request: options.request, socketFactory: options.socketFactory,
    onMessage: body => bridge.receive(body), onState: options.onState,
  });
  return { bridge, stream, stop: async () => {
    bridge.quiesce();
    await stream.stop(); // Drain received callbacks while admission is still open.
    await bridge.close(); // Then wait for in-flight remote effects to settle.
  } };
}
