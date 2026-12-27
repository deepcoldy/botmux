import {
  createHash,
  createPublicKey,
  timingSafeEqual,
  verify as verifySignature,
  type KeyObject,
} from 'node:crypto';

export const HOSTED_LARK_DELIVERY_PATH = '/__botmux/hosted-lark/v1/deliver';
export const HOSTED_LARK_DELIVERY_IPC_PATH = '/api/hosted-lark/v1/deliver';
export const HOSTED_LARK_IMAGE_UPLOAD_IPC_PATH = '/api/hosted-lark/v1/upload-image';
export const HOSTED_LARK_IDENTITY_HEADER = 'x-botmux-hosted-lark-identity';
export const HOSTED_LARK_TURN_PROOF_INVALID_HEADER = 'x-botmux-hosted-turn-proof-invalid';
export const HOSTED_LARK_CARD_EVENT_TYPE = 'card.action.trigger';

const HOSTED_DELIVERY_TOKEN_TYPE = 'botmux-hosted-delivery+jwt';
const HOSTED_DELIVERY_MAX_TTL_SECONDS = 60;
const HOSTED_DELIVERY_CLOCK_SKEW_SECONDS = 5;
const HOSTED_DELIVERY_MAX_TOKEN_LENGTH = 16_384;
const MAX_JSON_NESTING_DEPTH = 128;
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

export interface HostedLarkEnvelope {
  v: 1;
  requestId: string;
  hostedBotId: string;
  platformId: string;
  machineId: string;
  appId: string;
  generation: number;
  incarnation: number;
  leaseEpoch: number;
  eventId?: string;
  messageId?: string;
  eventType: string;
  receivedAt: number;
  deadlineAt: number;
  bodySha256: string;
  /** Platform-signed source proof and its stable grant reference; memory-only downstream. */
  turnProof?: string;
  turnGrantId?: string;
  event: Record<string, unknown>;
}

export interface ParsedHostedLarkEnvelope {
  envelope: HostedLarkEnvelope;
  /** Exact top-level event value bytes, including its surrounding JSON whitespace. */
  eventBytes: Buffer;
}

export interface HostedLarkDeliveryClaims {
  v: 1;
  iss: string;
  aud: string;
  hostedBotId: string;
  appId: string;
  generation: number;
  incarnation: number;
  leaseEpoch: number;
  requestId: string;
  eventId?: string;
  eventSha256: string;
  requestSha256: string;
  deadlineAt: number;
  iat: number;
  exp: number;
}

export class HostedLarkDeliveryError extends Error {
  constructor(
    message: string,
    readonly statusCode: 400 | 401 | 403 = 400,
    readonly code = 'invalid_hosted_delivery',
  ) {
    super(message);
    this.name = 'HostedLarkDeliveryError';
  }
}

function invalid(message: string): never {
  throw new HostedLarkDeliveryError(message);
}

function invalidAssertion(message: string): never {
  throw new HostedLarkDeliveryError(message, 401, 'invalid_hosted_delivery_assertion');
}

function digestBase64Url(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('base64url');
}

function equalDigest(actual: unknown, expected: string): boolean {
  if (typeof actual !== 'string') return false;
  const left = Buffer.from(actual);
  const right = Buffer.from(expected);
  return left.length === right.length && timingSafeEqual(left, right);
}

function validToken(value: unknown, maxBytes: number): value is string {
  return typeof value === 'string'
    && value.length > 0
    && Buffer.byteLength(value) <= maxBytes
    && !/[\0\r\n]/.test(value);
}

function validPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function validNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isJsonWhitespace(byte: number): boolean {
  return byte === 0x20 || byte === 0x09 || byte === 0x0a || byte === 0x0d;
}

function skipJsonWhitespace(data: Buffer, start: number): number {
  let offset = start;
  while (offset < data.length && isJsonWhitespace(data[offset])) offset += 1;
  return offset;
}

function isHexDigit(byte: number): boolean {
  return (byte >= 0x30 && byte <= 0x39)
    || (byte >= 0x41 && byte <= 0x46)
    || (byte >= 0x61 && byte <= 0x66);
}

function isJsonScalarByte(byte: number): boolean {
  return (byte >= 0x30 && byte <= 0x39)
    || (byte >= 0x41 && byte <= 0x5a)
    || (byte >= 0x61 && byte <= 0x7a)
    || byte === 0x2b
    || byte === 0x2d
    || byte === 0x2e;
}

/** Return the end of one syntactically valid JSON value, excluding trailing whitespace. */
function scanJsonValue(data: Buffer, start: number, maxDepth = MAX_JSON_NESTING_DEPTH): number {
  const containers: Array<0x7d | 0x5d> = [];
  let cursor = start;
  while (true) {
    cursor = skipJsonWhitespace(data, cursor);
    if (cursor >= data.length) invalid('invalid_hosted_envelope');
    const first = data[cursor];
    if (first === 0x7b || first === 0x5b) {
      if (containers.length >= maxDepth) invalid('invalid_hosted_envelope');
      const object = first === 0x7b;
      const close: 0x7d | 0x5d = object ? 0x7d : 0x5d;
      cursor = skipJsonWhitespace(data, cursor + 1);
      if (cursor >= data.length) invalid('invalid_hosted_envelope');
      if (data[cursor] === close) {
        cursor += 1;
      } else {
        containers.push(close);
        if (object) {
          if (data[cursor] !== 0x22) invalid('invalid_hosted_envelope');
          cursor = skipJsonWhitespace(data, scanJsonString(data, cursor));
          if (cursor >= data.length || data[cursor] !== 0x3a) invalid('invalid_hosted_envelope');
          cursor += 1;
        }
        continue;
      }
    } else if (first === 0x22) {
      cursor = scanJsonString(data, cursor);
    } else {
      const tokenStart = cursor;
      while (cursor < data.length && isJsonScalarByte(data[cursor])) cursor += 1;
      if (cursor === tokenStart) invalid('invalid_hosted_envelope');
    }

    while (containers.length > 0) {
      cursor = skipJsonWhitespace(data, cursor);
      if (cursor >= data.length) invalid('invalid_hosted_envelope');
      const close = containers[containers.length - 1];
      if (data[cursor] === close) {
        containers.pop();
        cursor += 1;
        continue;
      }
      if (data[cursor] !== 0x2c) invalid('invalid_hosted_envelope');
      cursor = skipJsonWhitespace(data, cursor + 1);
      if (cursor >= data.length) invalid('invalid_hosted_envelope');
      if (close === 0x7d) {
        if (data[cursor] !== 0x22) invalid('invalid_hosted_envelope');
        cursor = skipJsonWhitespace(data, scanJsonString(data, cursor));
        if (cursor >= data.length || data[cursor] !== 0x3a) invalid('invalid_hosted_envelope');
        cursor += 1;
      }
      break;
    }
    if (containers.length === 0) return cursor;
  }
}

function scanJsonString(data: Buffer, start: number): number {
  if (start >= data.length || data[start] !== 0x22) invalid('invalid_hosted_envelope');
  let cursor = start + 1;
  while (cursor < data.length) {
    const byte = data[cursor];
    if (byte === 0x22) return cursor + 1;
    if (byte < 0x20) invalid('invalid_hosted_envelope');
    if (byte === 0x5c) {
      if (cursor + 1 >= data.length) invalid('invalid_hosted_envelope');
      const escaped = data[cursor + 1];
      if (escaped === 0x75) {
        if (cursor + 6 > data.length
          || !isHexDigit(data[cursor + 2])
          || !isHexDigit(data[cursor + 3])
          || !isHexDigit(data[cursor + 4])
          || !isHexDigit(data[cursor + 5])) {
          invalid('invalid_hosted_envelope');
        }
        cursor += 6;
      } else if (escaped === 0x22
        || escaped === 0x5c
        || escaped === 0x2f
        || escaped === 0x62
        || escaped === 0x66
        || escaped === 0x6e
        || escaped === 0x72
        || escaped === 0x74) {
        cursor += 2;
      } else {
        invalid('invalid_hosted_envelope');
      }
    } else {
      cursor += 1;
    }
  }
  invalid('invalid_hosted_envelope');
}

/** Locate the exact event bytes while rejecting deep nesting and duplicate top-level keys. */
function rawHostedEventSlice(data: Buffer): Buffer {
  let cursor = skipJsonWhitespace(data, 0);
  if (cursor >= data.length || data[cursor] !== 0x7b) invalid('invalid_hosted_envelope');
  cursor = skipJsonWhitespace(data, cursor + 1);
  let candidate: Buffer | undefined;
  const seenKeys = new Set<string>();
  if (cursor >= data.length || data[cursor] === 0x7d) invalid('invalid_hosted_envelope');
  while (cursor < data.length) {
    if (data[cursor] !== 0x22) invalid('invalid_hosted_envelope');
    const keyEnd = scanJsonString(data, cursor);
    const key = parseJson(data.subarray(cursor, keyEnd), 'invalid_hosted_envelope');
    if (typeof key !== 'string' || seenKeys.has(key)) invalid('invalid_hosted_envelope');
    seenKeys.add(key);
    cursor = skipJsonWhitespace(data, keyEnd);
    if (cursor >= data.length || data[cursor] !== 0x3a) invalid('invalid_hosted_envelope');
    const colon = cursor;
    const valueEnd = scanJsonValue(data, cursor + 1, MAX_JSON_NESTING_DEPTH - 1);
    const end = skipJsonWhitespace(data, valueEnd);
    if (key === 'event') candidate = data.subarray(colon + 1, end);
    cursor = end;
    if (cursor < data.length && data[cursor] === 0x7d) {
      if (skipJsonWhitespace(data, cursor + 1) !== data.length) invalid('invalid_hosted_envelope');
      if (!candidate) invalid('invalid_hosted_envelope');
      return candidate;
    }
    if (cursor >= data.length || data[cursor] !== 0x2c) invalid('invalid_hosted_envelope');
    cursor = skipJsonWhitespace(data, cursor + 1);
  }
  invalid('invalid_hosted_envelope');
}

function parseJson(data: Buffer, message: string): unknown {
  try {
    return JSON.parse(data.toString('utf8')) as unknown;
  } catch {
    return invalid(message);
  }
}

export function parseHostedLarkEnvelope(body: Buffer): ParsedHostedLarkEnvelope {
  const eventBytes = rawHostedEventSlice(body);
  const decoded = parseJson(body, 'invalid_hosted_envelope');
  if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) invalid('invalid_hosted_envelope');
  const value = decoded as Record<string, unknown>;
  const requiredStrings = ['requestId', 'hostedBotId', 'platformId', 'machineId', 'appId', 'eventType', 'bodySha256'] as const;
  for (const key of requiredStrings) {
    if (!validToken(value[key], key === 'bodySha256' ? 64 : 128)) invalid('invalid_hosted_envelope');
  }
  if (value.v !== 1
    || !validPositiveInteger(value.generation)
    || !validPositiveInteger(value.incarnation)
    || !validPositiveInteger(value.leaseEpoch)
    || !validPositiveInteger(value.receivedAt)
    || !validNonNegativeInteger(value.deadlineAt)) invalid('invalid_hosted_envelope');
  for (const key of ['eventId', 'messageId'] as const) {
    if (value[key] !== undefined && !validToken(value[key], 128)) invalid('invalid_hosted_envelope');
  }
  if ((value.turnProof === undefined) !== (value.turnGrantId === undefined)
    || (value.turnProof !== undefined && !validToken(value.turnProof, 16_384))
    || (value.turnGrantId !== undefined && !validToken(value.turnGrantId, 200))) {
    invalid('invalid_hosted_turn_source');
  }
  const event = parseJson(eventBytes, 'invalid_hosted_envelope');
  if (!event || typeof event !== 'object' || Array.isArray(event)) invalid('invalid_hosted_envelope');
  if (!equalDigest(value.bodySha256, digestBase64Url(eventBytes))) {
    invalidAssertion('invalid_hosted_event_digest');
  }
  if (value.eventType === HOSTED_LARK_CARD_EVENT_TYPE) {
    if ((value.deadlineAt as number) <= (value.receivedAt as number)) invalid('invalid_hosted_envelope');
  } else if (value.deadlineAt !== 0) {
    invalid('invalid_hosted_envelope');
  }
  const envelope = {
    ...value,
    event,
  } as unknown as HostedLarkEnvelope;
  return { envelope, eventBytes };
}

function hostedPublicKey(raw: string): { key: KeyObject; keyId: string } {
  let bytes: Buffer;
  try {
    bytes = Buffer.from(raw, 'base64url');
  } catch {
    return invalidAssertion('invalid_hosted_identity_key');
  }
  if (bytes.length !== 32 || bytes.toString('base64url') !== raw) {
    invalidAssertion('invalid_hosted_identity_key');
  }
  return {
    key: createPublicKey({
      key: Buffer.concat([ED25519_SPKI_PREFIX, bytes]),
      format: 'der',
      type: 'spki',
    }),
    keyId: createHash('sha256').update(bytes).digest().subarray(0, 12).toString('base64url'),
  };
}

function decodeBase64UrlJson(part: string): unknown {
  if (!/^[A-Za-z0-9_-]+$/.test(part)) invalidAssertion('invalid_hosted_delivery_assertion');
  let bytes: Buffer;
  try {
    bytes = Buffer.from(part, 'base64url');
  } catch {
    return invalidAssertion('invalid_hosted_delivery_assertion');
  }
  if (bytes.toString('base64url') !== part) invalidAssertion('invalid_hosted_delivery_assertion');
  return parseJson(bytes, 'invalid_hosted_delivery_assertion');
}

export function verifyHostedLarkDelivery(input: {
  token: string;
  identityKey: string;
  expectedMachineId: string;
  expectedPlatformId?: string;
  body: Buffer;
  now?: Date;
}): ParsedHostedLarkEnvelope & { claims: HostedLarkDeliveryClaims } {
  const { token, body } = input;
  if (!token || token.length > HOSTED_DELIVERY_MAX_TOKEN_LENGTH) invalidAssertion('invalid_hosted_delivery_assertion');
  const parts = token.split('.');
  if (parts.length !== 3) invalidAssertion('invalid_hosted_delivery_assertion');
  const { key, keyId } = hostedPublicKey(input.identityKey);
  const header = decodeBase64UrlJson(parts[0]);
  if (!header || typeof header !== 'object' || Array.isArray(header)) invalidAssertion('invalid_hosted_delivery_assertion');
  const headerRecord = header as Record<string, unknown>;
  if (headerRecord.alg !== 'EdDSA'
    || headerRecord.typ !== HOSTED_DELIVERY_TOKEN_TYPE
    || headerRecord.kid !== keyId) invalidAssertion('invalid_hosted_delivery_assertion');
  let signature: Buffer;
  try {
    signature = Buffer.from(parts[2], 'base64url');
  } catch {
    return invalidAssertion('invalid_hosted_delivery_assertion');
  }
  if (signature.length !== 64
    || signature.toString('base64url') !== parts[2]
    || !verifySignature(null, Buffer.from(`${parts[0]}.${parts[1]}`), key, signature)) {
    invalidAssertion('invalid_hosted_delivery_assertion');
  }
  const decodedClaims = decodeBase64UrlJson(parts[1]);
  if (!decodedClaims || typeof decodedClaims !== 'object' || Array.isArray(decodedClaims)) {
    invalidAssertion('invalid_hosted_delivery_assertion');
  }
  const claims = decodedClaims as unknown as HostedLarkDeliveryClaims;
  const { envelope, eventBytes } = parseHostedLarkEnvelope(body);
  const now = input.now ?? new Date();
  const nowSeconds = Math.floor(now.getTime() / 1000);
  const sharedFields = [
    'v', 'hostedBotId', 'appId', 'generation', 'incarnation', 'leaseEpoch', 'requestId', 'eventId', 'deadlineAt',
  ] as const;
  const envelopeClaims: Record<(typeof sharedFields)[number], unknown> = {
    v: envelope.v,
    hostedBotId: envelope.hostedBotId,
    appId: envelope.appId,
    generation: envelope.generation,
    incarnation: envelope.incarnation,
    leaseEpoch: envelope.leaseEpoch,
    requestId: envelope.requestId,
    eventId: envelope.eventId,
    deadlineAt: envelope.deadlineAt,
  };
  if (claims.iss !== envelope.platformId
    || claims.aud !== envelope.machineId
    || claims.aud !== input.expectedMachineId
    || (input.expectedPlatformId !== undefined && claims.iss !== input.expectedPlatformId)
    || sharedFields.some((field) => claims[field] !== envelopeClaims[field])
    || claims.eventSha256 !== envelope.bodySha256
    || !Number.isSafeInteger(claims.iat)
    || !Number.isSafeInteger(claims.exp)
    || claims.exp <= nowSeconds
    || claims.iat > nowSeconds + HOSTED_DELIVERY_CLOCK_SKEW_SECONDS
    || claims.exp <= claims.iat
    || claims.exp - claims.iat > HOSTED_DELIVERY_MAX_TTL_SECONDS) {
    invalidAssertion('invalid_hosted_delivery_assertion');
  }
  if (!equalDigest(claims.requestSha256, digestBase64Url(body))) {
    invalidAssertion('invalid_hosted_request_digest');
  }
  if (envelope.deadlineAt !== 0 && envelope.deadlineAt <= now.getTime()) {
    invalidAssertion('hosted_delivery_expired');
  }
  return { envelope, eventBytes, claims };
}

export function hostedCardResponse(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}
