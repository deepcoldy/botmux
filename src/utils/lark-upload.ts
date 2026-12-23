/**
 * Minimal Lark image uploader callable from worker process.
 * It authenticates with the app credentials and brand from the daemon's
 * init message (see worker-pool.ts forkWorker / worker.ts init).
 */
import { larkSdk } from '../im/lark/lark-sdk.js';
import { type Brand, sdkDomain } from '../im/lark/lark-runtime-hosts.js';
import { larkCredentialParams, type LarkClientAssertionConfig } from '../im/lark/client-assertion.js';
import {
  createLarkUploadHttpPool,
  isLarkTransportError,
  type LarkUploadHttpPool,
} from './lark-http-pool.js';

/** Bound both tenant-token acquisition and image upload so a stalled Lark
 * request cannot occupy the worker's screenshot single-flight indefinitely. */
const UPLOAD_TIMEOUT_MS = 30_000;

let cachedPool: LarkUploadHttpPool | null | undefined;
let cached: { client: any; appId: string; domain: string; assertionKey: string } | null = null;

function getClient(
  appId: string,
  secret: string,
  brand: Brand,
  openApiBaseUrl?: string,
  clientAssertion?: LarkClientAssertionConfig,
) {
  const domain = sdkDomain(brand, openApiBaseUrl);
  const assertionKey = JSON.stringify(clientAssertion ?? null);
  // Cache the fully resolved domain so an environment/config hot switch cannot
  // leave the worker uploading through its previous gateway.
  if (cached && cached.appId === appId && cached.domain === domain && cached.assertionKey === assertionKey) {
    return cached.client;
  }
  const sdk = larkSdk();
  if (cachedPool === undefined) {
    cachedPool = createLarkUploadHttpPool(
      sdk as unknown as { defaultHttpInstance?: any },
      { timeoutMs: UPLOAD_TIMEOUT_MS },
    );
  }
  cached = {
    appId,
    domain,
    assertionKey,
    // brand → 域名。Lark bot 截图上传必须打 larksuite.com，否则 image.create 失败。
    // cachedPool 为 null（SDK 改了导出形态）时回落共享实例。
    client: new sdk.Client({
      appId,
      ...larkCredentialParams({ appId, larkAppSecret: secret, clientAssertion }),
      ...(clientAssertion?.oauthBaseUrl ? { oauthBaseUrl: clientAssertion.oauthBaseUrl } : {}),
      domain,
      loggerLevel: sdk.LoggerLevel.error,
      ...(cachedPool ? { httpInstance: cachedPool.instance } : {}),
    }),
  };
  return cached.client;
}

export async function uploadImageBuffer(
  appId: string,
  secret: string,
  buf: Buffer,
  brand: Brand = 'feishu',
  openApiBaseUrl?: string,
  hosted = false,
  clientAssertion?: LarkClientAssertionConfig,
): Promise<string> {
  if (hosted) {
    // Keep the daemon IPC credential out of this legacy direct client path too.
    const { uploadHostedImageBuffer } = await import('./hosted-lark-upload.js');
    return uploadHostedImageBuffer(buf);
  }
  const c = getClient(appId, secret, brand, openApiBaseUrl, clientAssertion);
  try {
    const res = await c.im.v1.image.create({
      data: { image_type: 'message', image: buf },
    });
    const key = res?.image_key;
    if (!key) throw new Error(`upload failed: ${JSON.stringify(res)}`);
    return key;
  } catch (err) {
    // Drop the pool after a transport-level failure so a wedged keep-alive
    // socket is never reused by the next screenshot upload. See
    // lark-http-pool.ts for the production failure this guards against.
    if (isLarkTransportError(err)) {
      try {
        cachedPool?.httpAgent.destroy();
      } catch {
        // best effort
      }
      try {
        cachedPool?.httpsAgent.destroy();
      } catch {
        // best effort
      }
      cachedPool = undefined;
      cached = null;
    }
    throw err;
  }
}
