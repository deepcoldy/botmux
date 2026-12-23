export type SelfContinueArgs =
  | { ok: true; prompt: string; onceKey?: string }
  | { ok: false };

/** 识别 --prompt/--once-key 及各自的独立值，positionals 只收真正的位置参数。 */
export function parseSelfContinueArgs(argv: string[]): SelfContinueArgs {
  const positionals: string[] = [];
  let promptOption: string | undefined;
  let onceKey: string | undefined;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === '--') {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (arg === '--prompt' || arg === '--once-key') {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith('--')) return { ok: false };
      if (arg === '--prompt') promptOption = value;
      else onceKey = value;
      i += 1;
      continue;
    }
    if (arg.startsWith('--prompt=')) {
      promptOption = arg.slice('--prompt='.length);
      continue;
    }
    if (arg.startsWith('--once-key=')) {
      onceKey = arg.slice('--once-key='.length);
      continue;
    }
    if (arg.startsWith('--')) return { ok: false };
    positionals.push(arg);
  }
  const prompt = (promptOption ?? positionals.join(' ')).trim();
  if (!prompt || (onceKey !== undefined && !onceKey.trim())) return { ok: false };
  return { ok: true, prompt, ...(onceKey !== undefined ? { onceKey } : {}) };
}
