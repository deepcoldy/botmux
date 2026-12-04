/** Exit status shared by the gateway and supervisor, not a gateway import. */
export const DINGTALK_GATEWAY_NO_RESTART_EXIT_CODE = 78;
export const DINGTALK_FLEET_MEMBER_ENV = 'BOTMUX_DINGTALK_FLEET_MEMBER';

export function dingtalkFleetMemberName(configId: string): string {
  if (!/^[0-9a-f]{64}$/.test(configId)) throw new Error('dingtalk_invalid_config_id');
  // The fleet composer must reject collisions between these shortened names.
  return `dingtalk-${configId.slice(0, 12)}`;
}

export function isDingtalkFleetMemberName(value: unknown): value is string {
  return typeof value === 'string' && /^dingtalk-[0-9a-f]{12}$/.test(value);
}
