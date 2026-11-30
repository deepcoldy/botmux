/**
 * 服务端 OpenAPI 调用的基址：公网默认值 + 机器级 `feishuOpenApiOrigin` 覆盖。
 *
 * 为什么需要覆盖：有的企业只放行经内网网关发出的自建应用 OpenAPI 调用，
 * 从非企业公网 IP 直连 open.feishu.cn 会被网关以 HTTP 403 拒绝
 * （`x-lsc-decision` 里是 `Risk control blocked`）。此时把
 * `~/.botmux/config.json` 的 `feishuOpenApiOrigin` 设为企业网关 origin，
 * 本机所有 feishu bot 的服务端调用都改走它。未配置时与原行为完全一致。
 *
 * 和 `lark-hosts.ts` 分开放：那个模块是纯函数、会被 Dashboard 浏览器端打包，
 * 不能读配置文件；而控制台链接（给浏览器打开）本来就必须留在公网 origin。
 */
import { readGlobalConfig } from '../../global-config.js';
import { resolveOpenApiOrigin, type Brand } from './lark-hosts.js';

/** 服务端 fetch open-apis 用的 origin（不带结尾斜杠）。 */
export function larkOpenApiOrigin(brand: Brand = 'feishu'): string {
  return resolveOpenApiOrigin(brand, readGlobalConfig().feishuOpenApiOrigin);
}

/**
 * 传给 `new Lark.Client({ domain })` / `new Lark.WSClient({ domain })` 的 domain。
 *
 * SDK 的 `formatDomain` 对已知枚举返回固定 URL，对未知字符串走
 * `default: return domain`——所以直接给 origin 字符串与给 `Domain.Feishu` /
 * `Domain.Lark` 枚举等价。长连接也用它做 `/callback/ws/endpoint` 发现，
 * 网关返回的帧通道地址由飞书下发，不受这里影响。
 */
export function sdkDomain(brand: Brand = 'feishu'): string {
  return larkOpenApiOrigin(brand);
}
