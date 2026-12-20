import { useEffect, useRef, useState } from 'react';
import { copyText } from './clipboard.js';
import { zeroInjectionPreviewNotice, type CustomizationScenario } from './customization-scenario.js';

export type PreviewChannelKind = 'system-prompt' | 'hook-additional-context' | 'pty-inline' | 'terminal-echo';
export interface PreviewChannel {
  id: string;
  label: string;
  channelKind: PreviewChannelKind;
  text: string;
  charCount: number;
  estTokens: number;
  fragmentKeys: string[];
}
export interface CustomizationPreviewPayload {
  stage: 'new' | 'followup' | 'send';
  locale: string;
  scope?: 'feishu' | 'wecom';
  scenario: CustomizationScenario;
  hookMode: boolean;
  pathSummary: string;
  activeKeys: string[];
  inactiveReasons: Record<string, string>;
  channels: PreviewChannel[];
}

const KIND_BADGES: Record<PreviewChannelKind, string> = {
  'system-prompt': 'System Prompt',
  'hook-additional-context': 'Hook 不可见注入',
  'pty-inline': 'PTY 内联',
  'terminal-echo': '终端回显',
};

export function channelBadge(kind: PreviewChannelKind): string {
  return KIND_BADGES[kind];
}

/** Sticky final-output panel. All text and token counts are server-rendered;
 * the browser only supplies presentation and copy/collapse interactions. */
export function CustomizationPreviewPanel(props: {
  preview: CustomizationPreviewPayload | null;
  loading: boolean;
  error: string | null;
  hasDrafts: boolean;
  activeFragment?: string | null;
  narrowHidden?: boolean;
}) {
  const { preview } = props;
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [copied, setCopied] = useState<string | null>(null);
  const refs = useRef<Record<string, HTMLElement | null>>({});
  const activeFragment = props.activeFragment;
  useEffect(() => {
    if (!activeFragment || !preview) return;
    const target = preview.channels.find(item => item.fragmentKeys.includes(activeFragment));
    if (!target) return;
    setExpanded(prev => ({ ...prev, [target.id]: true }));
    refs.current[target.id]?.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' });
  }, [activeFragment, preview]);

  const totalChars = preview?.channels.reduce((sum, item) => sum + item.charCount, 0) ?? 0;
  const totalTokens = preview?.channels.reduce((sum, item) => sum + item.estTokens, 0) ?? 0;
  return (
    <aside className={`cz-preview${props.narrowHidden ? ' cz-narrow-hidden' : ''}`} aria-label="实时最终效果预览">
      <header className="cz-preview-head">
        <div><h2>实时最终效果</h2><span>生产拼装器 · 按真实投递通道</span></div>
        {props.loading ? <span className="cz-preview-updating">更新中…</span> : null}
      </header>
      {props.hasDrafts ? <div className="cz-draft-badge">含未保存草稿预览</div> : null}
      {props.error ? <div className="cz-preview-error">预览更新失败：{props.error}（保留上一次结果）</div> : null}
      {preview ? <>
        <div className="cz-preview-total">{preview.channels.length} 个通道 · {totalChars} 字符 · 约 {totalTokens} tokens</div>
        {preview.scenario.promptInjection === 'none' ? <div className="cz-preview-zero">{zeroInjectionPreviewNotice(preview.stage, preview.scope ?? 'feishu')}</div> : null}
        {preview.channels.length === 0 ? <div className="cz-preview-empty">当前场景没有附加框架提示词。</div> : null}
        {preview.channels.map(item => {
          const isOpen = expanded[item.id] ?? item.text.length <= 5000;
          const highlighted = !!activeFragment && item.fragmentKeys.includes(activeFragment);
          return (
            <section
              key={item.id}
              ref={node => { refs.current[item.id] = node; }}
              className={`cz-channel${highlighted ? ' cz-channel-highlight' : ''}`}
              data-channel-id={item.id}
              data-channel-kind={item.channelKind}
              data-fragment-keys={item.fragmentKeys.join(',')}
            >
              <div className="cz-channel-head">
                <span className={`cz-channel-badge cz-channel-${item.channelKind}`}>{KIND_BADGES[item.channelKind]}</span>
                <b>{item.label}</b>
              </div>
              <div className="cz-channel-meta">{item.charCount} 字符 · 约 {item.estTokens} tokens · {item.fragmentKeys.length} 条自定义片段</div>
              <pre className={`cz-channel-text${isOpen ? '' : ' cz-channel-text-closed'}`}>{item.text}</pre>
              <div className="cz-channel-actions">
                <button type="button" onClick={() => setExpanded(prev => ({ ...prev, [item.id]: !isOpen }))}>{isOpen ? '折叠' : '展开完整文本'}</button>
                <button type="button" onClick={() => { void copyText(item.text).then(ok => { if (ok) { setCopied(item.id); window.setTimeout(() => setCopied(null), 1500); } }); }}>
                  {copied === item.id ? '已复制' : '复制此通道'}
                </button>
              </div>
            </section>
          );
        })}
      </> : <div className="cz-preview-empty">{props.loading ? '正在计算真实拼装结果…' : '等待场景预览。'}</div>}
    </aside>
  );
}
