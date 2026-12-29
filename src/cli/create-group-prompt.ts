/** Read and validate the long-form kickoff accepted by `create-group`. */
import { readFileSync } from 'node:fs';
import { TextDecoder } from 'node:util';

/** Leave room below Feishu's message envelope limit for JSON escaping and an
 * optional mention. The limit is measured on the wire, not UTF-16 code units. */
export const CREATE_GROUP_KICKOFF_MAX_BYTES = 128 * 1024;

export type CreateGroupKickoffInput =
  | { ok: true; prompt?: string }
  | { ok: false; error: string };

interface ReadPromptDeps {
  readFile(path: string | number): Buffer;
  stdinIsTTY(): boolean;
}

const defaultDeps: ReadPromptDeps = {
  readFile: path => readFileSync(path),
  stdinIsTTY: () => process.stdin.isTTY === true,
};

/** `--kickoff-prompt-file -` reads UTF-8 bytes from stdin. Both input forms
 * reject blank and oversized content before any group/worktree side effect. */
export function readCreateGroupKickoffPrompt(
  input: { prompt?: string; promptFile?: string },
  deps: ReadPromptDeps = defaultDeps,
): CreateGroupKickoffInput {
  const source = input.prompt !== undefined
    ? { label: '--kickoff-prompt', bytes: Buffer.from(input.prompt, 'utf8') }
    : input.promptFile !== undefined
      ? { label: input.promptFile === '-' ? 'stdin' : `--kickoff-prompt-file ${input.promptFile}`, bytes: undefined }
      : undefined;
  if (!source) return { ok: true };

  let bytes: Buffer;
  if (source.bytes) {
    bytes = source.bytes;
  } else {
    const file = input.promptFile!;
    try {
      if (file === '-' && deps.stdinIsTTY()) {
        return { ok: false, error: '--kickoff-prompt-file - 需要通过管道或重定向提供 UTF-8 任务正文。' };
      }
      bytes = deps.readFile(file === '-' ? 0 : file);
    } catch (error) {
      return {
        ok: false,
        error: `读取 ${source.label} 失败: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }

  if (bytes.byteLength > CREATE_GROUP_KICKOFF_MAX_BYTES) {
    return {
      ok: false,
      error: `${source.label} 为 ${bytes.byteLength} 字节，超过 kickoff 上限 ${CREATE_GROUP_KICKOFF_MAX_BYTES} 字节（UTF-8）。`,
    };
  }

  let prompt: string;
  try {
    prompt = new TextDecoder('utf-8', { fatal: true }).decode(bytes).trim();
  } catch {
    return { ok: false, error: `${source.label} 不是有效的 UTF-8 文本。` };
  }
  if (!prompt) return { ok: false, error: `${source.label} 的任务正文为空或只含空白字符。` };
  return { ok: true, prompt };
}
