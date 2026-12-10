import type { Brand } from '../im/lark/lark-runtime-hosts.js';

export interface HostedOAuthTokenPayload {
  access_token: string;
  refresh_token: string;
  token_type: string;
  expires_in: number;
  refresh_token_expires_in: number;
  scope: string;
  error?: string;
  error_description?: string;
}

export interface HostedOAuthDevicePayload {
  device_code?: string;
  verification_uri_complete?: string;
  expires_in?: number;
  interval?: number;
  error?: string;
}

export interface HostedOAuthResult<T> {
  ok: boolean;
  status: number;
  body: T;
}

interface OAuthCallBase {
  appId: string;
  brand: Brand;
  openApiBaseUrl?: string;
  signal?: AbortSignal;
}

/** A platform-owned OAuth proxy. No method accepts a Lark client secret. */
export interface HostedOAuthTransport {
  refresh(input: OAuthCallBase & { refreshToken: string }): Promise<HostedOAuthResult<HostedOAuthTokenPayload>>;
  exchangeCode(input: OAuthCallBase & { code: string; redirectUri: string }): Promise<HostedOAuthResult<HostedOAuthTokenPayload>>;
  beginDevice(input: OAuthCallBase & { scopes: readonly string[] }): Promise<HostedOAuthResult<HostedOAuthDevicePayload>>;
  pollDevice(input: OAuthCallBase & { deviceCode: string }): Promise<HostedOAuthResult<HostedOAuthTokenPayload>>;
}

// null is an intentional hosted-but-unavailable marker, not an absent app.
const apps = new Map<string, HostedOAuthTransport | null>();

export function syncHostedOAuthApp(appId: string, hosted: boolean): void {
  if (!hosted) {
    apps.delete(appId);
    return;
  }
  if (!apps.has(appId)) apps.set(appId, null);
}

export function setHostedOAuthTransport(appId: string, transport: HostedOAuthTransport | null): void {
  if (!appId) throw new Error('Hosted OAuth app id is required');
  apps.set(appId, transport);
}

export function hostedOAuthAppMarked(appId: string): boolean {
  return apps.has(appId);
}

export function hostedOAuthTransportFor(appId: string): HostedOAuthTransport | null | undefined {
  return apps.get(appId);
}

export function hostedOAuthUnavailableError(): Error {
  return new Error('托管凭据不可用：当前平台未配置用户 OAuth 代理，已拒绝使用空值或残留 AppSecret 直连飞书');
}
