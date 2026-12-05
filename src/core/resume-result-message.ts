import { t, type Locale } from '../i18n/index.js';
import { resumeStartsFresh } from '../services/resume-fresh-policy.js';

type ResumeSuccessResult = {
  recoveryPending?: true;
  ds: {
    session: Parameters<typeof resumeStartsFresh>[0];
  };
};

/** Render the user-facing receipt for a successful session resume.
 *
 *  `dshRuntime` is the LIVE bot toggle (see `dshRuntimeForSession`): a `dsh`
 *  session whose bot selected the TUI resumes through the dsh-tui adapter,
 *  which never records a native id. Callers must pass it or the receipt
 *  describes the headless dsh adapter and claims a restored history the TUI
 *  cannot deliver.
 *
 *  `probeEnv` is the session-composed effective env the worker's resume probe
 *  and CLI spawn use (see `resumeProbeEnvForSession`). It is required for
 *  adapters whose session store follows a bot-configured home variable (Kimi
 *  `KIMI_CODE_HOME`); without it the receipt can contradict the actual resume.
 *
 *  `probeWorkingDir` is the session's EFFECTIVE working directory
 *  (`getSessionWorkingDir(ds)`, including the bot-default fallback for unpinned
 *  sessions). The persisted `session.workingDir` may be empty or stale after a
 *  bot default-dir change; the worker probes/spawns with the resolved dir, so
 *  the receipt must use the same base for workdir filtering and relative
 *  session-home resolution.
 */
export function resumeSuccessMessage(
  result: ResumeSuccessResult,
  cliName: string,
  locale: Locale,
  dshRuntime?: 'official' | 'tui',
  probeEnv?: NodeJS.ProcessEnv,
  probeWorkingDir?: string,
  suppressSuccessNotice = false,
): string | undefined {
  if (result.recoveryPending) {
    return t('card.action.resume_started_remote', { cliName }, locale);
  }
  if (resumeStartsFresh({
    ...result.ds.session,
    dshRuntime,
    ...(probeEnv ? { env: probeEnv } : {}),
    workingDir: probeWorkingDir ?? result.ds.session.workingDir,
  })) {
    return t('card.action.resume_success_fresh', { cliName }, locale);
  }
  if (!suppressSuccessNotice) return t('card.action.resume_success', { cliName }, locale);
}
