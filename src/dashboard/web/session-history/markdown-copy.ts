import { copyText } from '../clipboard.js';
import { t } from '../ui.js';

export async function copyMarkdownFence(target: HTMLElement | null): Promise<void> {
  if (!target?.matches('button[data-fh-copy-fence]')) return;
  const code = target.closest('.fh-code-block')?.querySelector('pre > code');
  if (!code || !await copyText(code.textContent ?? '', undefined, target) || !target.isConnected) return;
  target.textContent = t('sessions.history.copied');
  setTimeout(() => { if (target.isConnected) target.textContent = t('sessions.history.copyCode'); }, 1500);
}
