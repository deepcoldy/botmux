import { fetchDaemonIpc } from '../core/daemon-ipc-auth.js';
import { HOSTED_LARK_IMAGE_UPLOAD_IPC_PATH } from '../im/lark/hosted/hosted-delivery.js';

const HOSTED_IMAGE_UPLOAD_TIMEOUT_MS = 30_000;

/** Worker-side narrow host RPC: PNG bytes in, an opaque Lark image key out. */
export async function uploadHostedImageBuffer(
  png: Buffer,
  options: {
    port?: number;
    fetchIpc?: typeof fetchDaemonIpc;
  } = {},
): Promise<string> {
  const rawPort = options.port ?? Number(process.env.BOTMUX_DAEMON_IPC_PORT);
  if (!Number.isSafeInteger(rawPort) || rawPort <= 0 || rawPort > 65_535) {
    throw new Error('托管截图上传不可用：缺少 daemon 认证 IPC 回路');
  }
  const post = options.fetchIpc ?? fetchDaemonIpc;
  let response: Response;
  try {
    response = await post(rawPort, HOSTED_LARK_IMAGE_UPLOAD_IPC_PATH, {
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream' },
      body: new Uint8Array(png),
      signal: AbortSignal.timeout(HOSTED_IMAGE_UPLOAD_TIMEOUT_MS),
    });
  } catch {
    throw new Error('托管截图上传失败：daemon 认证 IPC 不可用');
  }
  let body: unknown;
  try { body = await response.json(); } catch { body = undefined; }
  const imageKey = (body as { imageKey?: unknown } | undefined)?.imageKey;
  if (!response.ok || typeof imageKey !== 'string' || !/^[A-Za-z0-9_-]{1,256}$/.test(imageKey)) {
    throw new Error(`托管截图上传失败：daemon 返回 HTTP ${response.status}`);
  }
  return imageKey;
}
