import { fetchSessionTagReadback } from '../services/session-tag-readback.js';

const USAGE = 'Usage: botmux tag get [--json]';

/** Read-only live sessionTag CLI. Exit 2 is an argument error; exit 1 means the
 * daemon read was unavailable or malformed. */
export async function runTagCommand(argv: string[]): Promise<number> {
  const action = argv[0];
  if (action === '--help' || action === '-h' || argv.includes('--help') || argv.includes('-h')) {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }
  const flags = argv.slice(1);
  if (action !== 'get' || flags.some(flag => flag !== '--json')) {
    process.stderr.write(`${USAGE}\n`);
    return 2;
  }
  const sessionId = process.env.BOTMUX_SESSION_ID?.trim();
  const larkAppId = process.env.BOTMUX_LARK_APP_ID?.trim();
  if (!sessionId || !larkAppId) {
    process.stderr.write('BOTMUX_SESSION_ID and BOTMUX_LARK_APP_ID are required.\n');
    return 1;
  }
  try {
    const result = await fetchSessionTagReadback(sessionId, larkAppId);
    if (flags.includes('--json')) {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      return 0;
    }
    const tag = result.sessionTag;
    if (!tag) {
      process.stdout.write('No session tag.\n');
      return 0;
    }
    const path = tag.selection.path.join(' / ') || '(none)';
    const toggles = Object.entries(tag.selection.toggles).filter(([, on]) => on).map(([key]) => key).join(', ') || '-';
    process.stdout.write(`sessionTag: ${path}\ntoggles: ${toggles}\nsync: ${tag.sync} (seq=${tag.seq}, submittedSeq=${tag.submittedSeq})\ncardExpired=${tag.cardExpired}\nsentAt: ${tag.sentAt}\n`);
    return 0;
  } catch (err) {
    process.stderr.write(`tag get failed: ${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  }
}
