import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { z } from 'zod';
import { isDingtalkId } from '../protocol/messages.js';

export const dingtalkIdSchema = z.string().refine(isDingtalkId).refine(value => value !== '*');
export const dingtalkConfigSchema = z.object({
  version: z.literal(1),
  clientId: dingtalkIdSchema,
  corpId: dingtalkIdSchema,
  robotCode: dingtalkIdSchema,
  allowedUsers: z.array(dingtalkIdSchema),
  admins: z.array(dingtalkIdSchema),
  groupSessionMode: z.enum(['per_user', 'shared']).default('per_user'),
  hideLocalAddresses: z.boolean().optional(),
  secretFile: z.string().refine(isAbsolute).optional(),
  secretEnv: z.string().regex(/^DINGTALK_[A-Z0-9_]+$/).optional(),
}).strict().superRefine((config, context) => {
  if (Boolean(config.secretFile) === Boolean(config.secretEnv)) {
    context.addIssue({ code: 'custom', message: 'one credential reference required' });
  }
  if (config.admins.some(user => !config.allowedUsers.includes(user))) {
    context.addIssue({ code: 'custom', message: 'administrators must be allowed' });
  }
});
export type DingtalkConfig = z.infer<typeof dingtalkConfigSchema>;

export function parseDingtalkConfig(value: unknown): DingtalkConfig {
  const result = dingtalkConfigSchema.safeParse(value);
  if (!result.success) throw new Error('dingtalk_invalid_configuration');
  return result.data;
}

/** Read only the open descriptor; never stat then follow a replaced symlink.
 * Onboarding writes this immutable credential separately from config.json. */
export function readDingtalkSecret(
  config: Pick<DingtalkConfig, 'secretFile' | 'secretEnv'>,
  env: NodeJS.ProcessEnv = process.env,
): string {
  let secret: string | undefined;
  try {
    if (config.secretEnv) secret = env[config.secretEnv];
    else {
      const fd = openSync(config.secretFile!, constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        const stat = fstatSync(fd);
        if (!stat.isFile() || stat.size > 8192 || (stat.mode & 0o777) !== 0o600
          || (process.getuid && stat.uid !== process.getuid())) throw new Error();
        const buffer = Buffer.alloc(8193);
        const length = readSync(fd, buffer, 0, buffer.length, 0);
        if (length > 8192) throw new Error();
        secret = buffer.subarray(0, length).toString('utf8').replace(/\r?\n$/, '');
      } finally { closeSync(fd); }
    }
    if (!secret || Buffer.byteLength(secret) > 8192 || /[\s\u0000-\u001f\u007f]/.test(secret)) throw new Error();
    return secret;
  } catch { throw new Error('dingtalk_credential_unavailable'); }
}
