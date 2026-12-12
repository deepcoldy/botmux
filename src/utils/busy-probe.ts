import { stripAnsiScreenText } from './idle-detector.js';

/** Tail region of a screen snapshot scanned for a CLI busyPattern.
 *  Strips ANSI FIRST: captureViewport()/captureCurrentScreen() return tmux
 *  `capture-pane -e` output with SGR/control codes at line starts (e.g.
 *  `\x1b[39m  \x1b[38;5;211m⏵⏵ …`). Line-anchored busyPatterns (claude-code's
 *  `^\s*[⏵⏸]…`) never match through that lead-in, so the pre-idle veto
 *  silently never fires. Uses the SAME stripping as the IdleDetector PTY
 *  stream path so both probes see identical text. */
export function busyProbeRegion(content: string, cliId?: string): string {
  const lines = stripAnsiScreenText(content).split(/\r?\n/);
  const tailLineCount = Math.max(12, Math.ceil(lines.length / 3));
  let end = lines.length;
  // tmux 未满屏时，Cursor 输入框和 Pi 忙碌行下方可能全是空行。检测窗口大小仍按屏高计算。
  if (cliId === 'cursor' || cliId === 'pi') {
    while (end > 0 && lines[end - 1]!.trim() === '') end--;
  }
  return lines.slice(Math.max(0, end - tailLineCount), end).join('\n');
}
