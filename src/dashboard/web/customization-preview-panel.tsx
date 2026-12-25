import { useEffect, useRef, useState } from 'react';
import { copyText } from './clipboard.js';
import { useT, useDashboardLocale } from './react-hooks.js';
import { t as defaultT } from './ui.js';
import { zeroInjectionPreviewNotice, type CustomizationScenario } from './customization-scenario.js';
import { CUSTOMIZATION_CHANNEL_TITLE_EN, customizationMetaText } from './customization-meta-en.js';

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

const KIND_BADGE_KEYS: Record<PreviewChannelKind, string> = {
  'system-prompt': 'customization.channel.systemPrompt',
  'hook-additional-context': 'customization.channel.hookAdditionalContext',
  'pty-inline': 'customization.channel.ptyInline',
  'terminal-echo': 'customization.channel.terminalEcho',
};

export function channelBadge(kind: PreviewChannelKind, tr: typeof defaultT = defaultT): string {
  return tr(KIND_BADGE_KEYS[kind]);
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
  const tr = useT();
  const uiLocale = useDashboardLocale();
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
    <aside className={`cz-preview${props.narrowHidden ? ' cz-narrow-hidden' : ''}`} aria-label={tr('customization.preview.ariaLabel')}>
      <header className="cz-preview-head">
        <div><h2>{tr('customization.preview.title')}</h2><span>{tr('customization.preview.subtitle')}</span></div>
        {props.loading ? <span className="cz-preview-updating">{tr('customization.preview.updating')}</span> : null}
      </header>
      {props.hasDrafts ? <div className="cz-draft-badge">{tr('customization.preview.hasDrafts')}</div> : null}
      {props.error ? <div className="cz-preview-error">{tr('customization.preview.error', { error: props.error })}</div> : null}
      {preview ? <>
        <div className="cz-preview-total">{tr('customization.preview.total', { channels: preview.channels.length, chars: totalChars, tokens: totalTokens })}</div>
        {preview.scenario.promptInjection === 'none' ? <div className="cz-preview-zero">{zeroInjectionPreviewNotice(preview.stage, preview.scope ?? 'feishu', tr)}</div> : null}
        {preview.channels.length === 0 ? <div className="cz-preview-empty">{tr('customization.preview.emptyChannels')}</div> : null}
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
                <span className={`cz-channel-badge cz-channel-${item.channelKind}`}>{channelBadge(item.channelKind, tr)}</span>
                <b>{customizationMetaText(CUSTOMIZATION_CHANNEL_TITLE_EN, item.label, item.label, uiLocale)}</b>
              </div>
              <div className="cz-channel-meta">{tr('customization.preview.channelMeta', { chars: item.charCount, tokens: item.estTokens, fragments: item.fragmentKeys.length })}</div>
              <pre className={`cz-channel-text${isOpen ? '' : ' cz-channel-text-closed'}`}>{item.text}</pre>
              <div className="cz-channel-actions">
                <button type="button" onClick={() => setExpanded(prev => ({ ...prev, [item.id]: !isOpen }))}>{isOpen ? tr('customization.preview.collapse') : tr('customization.preview.expand')}</button>
                <button type="button" onClick={() => { void copyText(item.text).then(ok => { if (ok) { setCopied(item.id); window.setTimeout(() => setCopied(null), 1500); } }); }}>
                  {copied === item.id ? tr('customization.preview.copied') : tr('customization.preview.copyChannel')}
                </button>
              </div>
            </section>
          );
        })}
      </> : <div className="cz-preview-empty">{props.loading ? tr('customization.preview.computing') : tr('customization.preview.waiting')}</div>}
    </aside>
  );
}
