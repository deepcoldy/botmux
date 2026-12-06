/**
 * 自限时读完 stdin（原始字节）。Claude 写完 hook / statusline payload 会关 stdin，
 * 正常情况下立即结束；万一上游不关管道，也不能挂住子进程（settings.json 里的 hook
 * timeout 是第二道）。超时 / 读不到 ⇒ 返回已收到的部分（可能为空），从不抛错。
 */
export async function readStdinWithTimeout(ms: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  try {
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; try { process.stdin.destroy(); } catch { /* */ } }, ms);
    if (typeof timer.unref === 'function') timer.unref();
    for await (const chunk of process.stdin) {
      if (timedOut) break;
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    clearTimeout(timer);
  } catch { /* stdin 读不到 → 返回已收到的部分 */ }
  return Buffer.concat(chunks);
}
