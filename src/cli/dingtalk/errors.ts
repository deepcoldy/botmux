import { hostOnlyCommandMessage } from '../sandbox-host-hint.js';

/** Only known error categories reach the terminal. Raw errors may contain
 * secrets, response bodies or private identity/configuration fields. */
export function dingtalkCliFailure(error: unknown): { exitCode: number; message: string; usage?: boolean } {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  const reason = error instanceof Error ? error.message : '';
  if (reason === 'usage' || code?.startsWith('ERR_PARSE_ARGS_')) {
    return { exitCode: 2, message: '钉钉命令参数不正确。', usage: true };
  }
  if (reason === 'cancelled' || reason === 'dingtalk_identify_cancelled') {
    return { exitCode: 0, message: '已取消，未提交配置或身份结果。' };
  }
  if (code === 'FILE_LOCK_TIMEOUT') {
    return { exitCode: 1, message: '实例或配置正被占用；请先停止该连接的网关/fleet 成员，再重试。不会强杀已有实例。' };
  }
  const messages: Record<string, string> = {
    dingtalk_host_required: hostOnlyCommandMessage('dingtalk'),
    dingtalk_identify_output_exists: '身份输出文件已存在，拒绝覆盖；请用 --output 指定一个尚不存在的新文件。',
    dingtalk_identify_output_failed: '无法安全保存身份结果；请检查输出目录权限和磁盘状态，未确认验证成功。',
    dingtalk_identify_timeout: '身份验证超时；请检查机器人发布与 Stream 配置，然后重新配对。',
    already_configured: '该 Client ID 已配置，首次接入不会覆盖；请使用现有配置启动或 identify 验证其它账号。',
    dingtalk_setup_port_conflict: '专用 core 端口与已登记连接冲突；请重新运行 setup 选择其它端口。',
    dingtalk_setup_registry_unavailable: '无法核验已登记连接的端口；请先修复私有配置，再运行 setup。',
    dingtalk_log_target_invalid: '日志目标必须是当前数据根 connections/<哈希>/config.json 的登记路径。',
    dingtalk_status_unavailable: '无法读取钉钉登记或状态文件，运行状态未知；请在宿主终端运行 botmux dingtalk status 核查，不要据此重启。',
  };
  return { exitCode: 1, message: messages[reason] ?? '钉钉操作未完成：请检查私有配置、权限、磁盘或连接状态；敏感错误详情不会打印。' };
}
