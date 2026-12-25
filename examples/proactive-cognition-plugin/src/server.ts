import { timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import {
  ProactiveCognitionEngine,
  type ProactiveCognitionEngineOptions,
} from '../../../src/core/cognition/runtime.js';
import type {
  PluginMicroFeedbackPayload,
  PluginObservationBatchEnvelope,
} from '../../../src/core/cognition/types.js';

export interface ProactiveCognitionPluginServerOptions {
  engineOptions?: ProactiveCognitionEngineOptions;
  observationsToken: string;
  cardActionsToken: string;
  telemetryToken: string;
  maxBodyBytes?: number;
}

const DEFAULT_MAX_BODY_BYTES = 64 * 1024;

function constantTimeBearerMatch(header: string | undefined, expectedToken: string): boolean {
  if (!header || !expectedToken) return false;
  const prefix = 'Bearer ';
  if (!header.startsWith(prefix)) return false;
  const supplied = Buffer.from(header.slice(prefix.length), 'utf8');
  const expected = Buffer.from(expectedToken, 'utf8');
  if (supplied.length !== expected.length) return false;
  return timingSafeEqual(supplied, expected);
}

async function readJsonBody(req: IncomingMessage, maxBytes: number): Promise<unknown> {
  return new Promise((resolvePromise, rejectPromise) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes) {
        req.destroy();
        rejectPromise(new Error('payload_too_large'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks, total).toString('utf8');
        resolvePromise(raw.trim().length > 0 ? JSON.parse(raw) : {});
      } catch {
        rejectPromise(new Error('invalid_json'));
      }
    });
    req.on('error', rejectPromise);
  });
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload, 'utf8'),
    'cache-control': 'no-store',
  });
  res.end(payload);
}

/**
 * Creates a strict loopback-only HTTP server implementing all 3 Botmux
 * Proactive Cognition plugin contracts (`observations`, `microFeedback`,
 * `cognitionTelemetry`) plus a read-only `/blackboard` endpoint.
 */
export function createProactiveCognitionPluginServer(
  opts: ProactiveCognitionPluginServerOptions,
): { server: Server; engine: ProactiveCognitionEngine } {
  const engine = new ProactiveCognitionEngine(opts.engineOptions);
  const maxBodyBytes = opts.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const auth = typeof req.headers.authorization === 'string' ? req.headers.authorization : undefined;

    if (req.method === 'POST' && url.pathname === '/observations') {
      if (!constantTimeBearerMatch(auth, opts.observationsToken)) {
        sendJson(res, 401, { ok: false, error: 'unauthorized' });
        return;
      }
      try {
        const body = (await readJsonBody(req, maxBodyBytes)) as PluginObservationBatchEnvelope;
        if (!body || typeof body !== 'object' || !Array.isArray(body.events)) {
          sendJson(res, 400, { ok: false, error: 'invalid_observation_batch' });
          return;
        }
        const outcome = engine.ingestObservationBatch(body);
        sendJson(res, 200, { ok: true, ...outcome });
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'bad_request';
        sendJson(res, msg === 'payload_too_large' ? 413 : 400, { ok: false, error: msg });
      }
      return;
    }

    if (req.method === 'POST' && url.pathname === '/card-actions') {
      if (!constantTimeBearerMatch(auth, opts.cardActionsToken)) {
        sendJson(res, 401, { ok: false, error: 'unauthorized' });
        return;
      }
      try {
        const body = (await readJsonBody(req, maxBodyBytes)) as {
          microFeedback?: PluginMicroFeedbackPayload;
        };
        if (!body || typeof body !== 'object' || !body.microFeedback) {
          sendJson(res, 400, { ok: false, error: 'missing_micro_feedback' });
          return;
        }
        const outcome = engine.applyMicroFeedback(body.microFeedback);
        sendJson(res, 200, { ok: true, ...outcome });
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'bad_request';
        sendJson(res, msg === 'payload_too_large' ? 413 : 400, { ok: false, error: msg });
      }
      return;
    }

    if (req.method === 'GET' && url.pathname === '/cognition/health') {
      if (!constantTimeBearerMatch(auth, opts.telemetryToken)) {
        sendJson(res, 401, { ok: false, error: 'unauthorized' });
        return;
      }
      sendJson(res, 200, engine.getHealthSnapshot());
      return;
    }

    if (req.method === 'GET' && url.pathname === '/blackboard') {
      if (!constantTimeBearerMatch(auth, opts.telemetryToken)) {
        sendJson(res, 401, { ok: false, error: 'unauthorized' });
        return;
      }
      sendJson(res, 200, { ok: true, blackboard: engine.readBlackboard() });
      return;
    }

    sendJson(res, 404, { ok: false, error: 'not_found' });
  });

  return { server, engine };
}
