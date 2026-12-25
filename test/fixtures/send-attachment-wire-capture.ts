import { Writable } from 'node:stream';
import { defaultHttpInstance } from '@larksuiteoapi/node-sdk';

let fileSeq = 0;
let messageSeq = 0;

async function readBodyBuffer(data: unknown): Promise<Buffer> {
  if (Buffer.isBuffer(data)) return data;
  if (typeof data === 'string') return Buffer.from(data, 'utf8');
  if (data && typeof data === 'object' && typeof (data as { pipe?: unknown }).pipe === 'function') {
    return await new Promise<Buffer>((resolve, reject) => {
      const chunks: Buffer[] = [];
      const sink = new Writable({
        write(chunk, _encoding, cb) {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
          cb();
        },
      });
      sink.on('finish', () => resolve(Buffer.concat(chunks)));
      sink.on('error', reject);
      const stream = data as {
        on?: (event: string, fn: (err: unknown) => void) => void;
        pipe: (dest: Writable) => unknown;
      };
      stream.on?.('error', reject);
      stream.pipe(sink);
    });
  }
  return Buffer.alloc(0);
}

function extractMultipartField(raw: string, name: string): string | undefined {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = raw.match(new RegExp(`name="${escaped}"\\r\\n\\r\\n([^\\r\\n]*)\\r\\n`));
  return match?.[1];
}

(defaultHttpInstance as any).defaults.adapter = async (config: any) => {
  const url = new URL(config.url, 'https://open.feishu.cn');
  const method = String(config.method ?? 'GET').toUpperCase();
  let data: unknown;

  if (url.pathname.includes('/auth/')) {
    data = { code: 0, tenant_access_token: 'test-token', expire: 7200 };
  } else if (url.pathname.includes('/im/v1/files')) {
    const raw = (await readBodyBuffer(config.data)).toString('latin1');
    const fileKey = `file_wire_${++fileSeq}`;
    console.log('CAPTURE_FILE_UPLOAD=' + JSON.stringify({
      fileKey,
      fileType: extractMultipartField(raw, 'file_type'),
      fileName: extractMultipartField(raw, 'file_name'),
      duration: extractMultipartField(raw, 'duration'),
    }));
    data = { code: 0, data: { file_key: fileKey } };
  } else if (url.pathname.includes('/im/v1/images')) {
    // Drain multipart stream cleanly so file handles close promptly.
    await readBodyBuffer(config.data);
    data = { code: 0, data: { image_key: 'img_wire_1' } };
  } else if (url.pathname.includes('/im/v1/messages') && ['POST', 'PATCH'].includes(method)) {
    const body = typeof config.data === 'string' ? JSON.parse(config.data) : config.data;
    const messageId = `om_wire_${++messageSeq}`;
    console.log('CAPTURE_MESSAGE=' + JSON.stringify({
      messageId,
      method,
      path: url.pathname,
      msgType: body?.msg_type,
      content: typeof body?.content === 'string' ? JSON.parse(body.content) : body?.content,
    }));
    data = { code: 0, data: { message_id: messageId } };
  } else if (url.pathname.includes('/members/bots')) {
    data = { code: 0, data: { items: [] } };
  } else if (url.pathname.includes('/im/v1/chats/')) {
    data = { code: 0, data: { chat_mode: 'group', chat_type: 'private' } };
  } else {
    throw new Error(`Unexpected test HTTP request: ${method} ${url.pathname}`);
  }

  return { data, status: 200, statusText: 'OK', headers: {}, config };
};

globalThis.fetch = async (input) => {
  if (String(input) === 'https://tts.example.test/v1/audio/speech') {
    // Minimal 16kHz mono 16-bit PCM sample (~200ms) for opusenc voice fixture.
    return new Response(new Uint8Array(6400), { status: 200 });
  }
  throw new Error(`Unexpected test fetch: ${String(input)}`);
};

process.argv = [process.execPath, './src/cli.ts', ...process.argv.slice(2)];
await import('../../src/cli.js');
