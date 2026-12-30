import React, { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import '../helpers/dashboard-i18n-register.js';
import { NativeOwnerSendBotSection } from '../../src/dashboard/web/native-owner-send-bot-section.js';
import type { BotDefaultsRow } from '../../src/dashboard/web/bot-defaults.js';
import { FeishuHistoryView } from '../../src/dashboard/web/session-history/FeishuHistoryView.js';
import { NativeOwnerSendPanel } from '../../src/dashboard/web/session-history/NativeOwnerSendPanel.js';
import type { NativeOwnerDraftSource } from '../../src/dashboard/web/session-history/native-owner-draft.js';
import type { HistoryMessageItem } from '../../src/dashboard/web/session-history/types.js';
import { useDashboardLocale } from '../../src/dashboard/web/react-hooks.js';
import { ui } from '../../src/dashboard/web/ui.js';

ui.setLocale('zh');

const HISTORY_MESSAGES: HistoryMessageItem[] = [
  {
    messageId: 'om_origin_root_100',
    senderType: 'user',
    senderId: 'ou_demo_owner',
    senderName: '林工',
    msgType: 'text',
    content: '帮我总结一下本次接口超时排查的结论，并给评审助手准备一段接力说明。',
    createTime: 1_760_000_000_000,
  },
  {
    messageId: 'om_ai_reply_200',
    senderType: 'app',
    senderId: 'ou_demo_sender_bot',
    senderName: '研发助手',
    msgType: 'interactive',
    createTime: 1_760_000_045_000,
    card: {
      elements: [
        {
          tag: 'collapsible_panel',
          header: { title: { content: '思考过程' } },
          elements: [{ tag: 'markdown', content: 'INTERNAL_THOUGHT_SHOULD_NEVER_BE_COPIED' }],
        },
        {
          tag: 'markdown',
          content: '排查结论：重试队列在网关 504 后缺少退避，导致连接池耗尽。\n\n建议变更：增加指数退避并限制单批并发为 8，补充超时单测后再合入。',
        },
        {
          tag: 'markdown',
          element_id: 'botmux_feedback_status',
          content: '已选择：**有帮助**',
        },
        {
          tag: 'markdown',
          element_id: 'botmux_turn_control',
          content: '继续或停止',
        },
        {
          tag: 'note',
          elements: [{ tag: 'plain_text', content: 'demo-model · 1,820 tokens · internal footer' }],
        },
      ],
    },
  },
  {
    messageId: 'om_ai_bilingual_300',
    senderType: 'app',
    senderId: 'ou_demo_sender_bot',
    senderName: '研发助手',
    msgType: 'interactive',
    createTime: 1_760_000_090_000,
    card: {
      schema: '1.0',
      elements: [],
      localizedText: {
        default: {
          blocks: [
            { kind: 'markdown', text: '中文双语排查结论：网关连接池已恢复正常。', sourceTag: 'markdown' },
            { kind: 'plain', text: '打开终端', sourceTag: 'button' },
          ],
        },
        en: {
          blocks: [
            { kind: 'markdown', text: 'English bilingual diagnosis: gateway connection pool is healthy.', sourceTag: 'markdown' },
            { kind: 'plain', text: 'Open terminal', sourceTag: 'button' },
          ],
        },
      },
    },
  },
  {
    messageId: 'om_ai_default_only_301',
    senderType: 'app',
    senderId: 'ou_demo_sender_bot',
    senderName: '研发助手',
    msgType: 'interactive',
    createTime: 1_760_000_120_000,
    card: {
      schema: '1.0',
      elements: [],
      localizedText: {
        default: {
          blocks: [{ kind: 'markdown', text: '仅默认正文：语言回退一致验证。' }],
        },
      },
    },
  },
];

function FixtureApp() {
  const locale = useDashboardLocale();
  const [bots, setBots] = useState<BotDefaultsRow[]>([]);
  const [selectedAppId, setSelectedAppId] = useState<string>('cli_demo_primary');
  const [view, setView] = useState<'bot-settings' | 'session-history'>('bot-settings');
  const [draft, setDraft] = useState<NativeOwnerDraftSource | null>(null);

  useEffect(() => {
    void (async () => {
      const res = await fetch('/api/fixture/bots');
      const body = await res.json() as { bots: BotDefaultsRow[] };
      setBots(body.bots);
    })();
  }, []);

  const currentBot = bots.find(b => b.larkAppId === selectedAppId) ?? bots[0];

  const patchBot = (appId: string, patch: Partial<Pick<BotDefaultsRow, 'nativeOwnerSendEnabled'>>) => {
    setBots(prev => prev.map(b => (b.larkAppId === appId ? { ...b, ...patch } : b)));
  };

  return (
    <main className="nos-e2e-shell" style={{ maxWidth: 880, margin: '24px auto', padding: '0 20px', fontFamily: 'system-ui, -apple-system, sans-serif' }}>
      <header style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 16, gap: 12, flexWrap: 'wrap' }}>
        <div style={{ display: 'flex', gap: 8 }}>
          <button
            type="button"
            className={`bd-btn${view === 'bot-settings' ? ' bd-btn-primary' : ''}`}
            data-tab="bot-settings"
            onClick={() => setView('bot-settings')}
          >
            Bot 配置 · 安全与权限
          </button>
          <button
            type="button"
            className={`bd-btn${view === 'session-history' ? ' bd-btn-primary' : ''}`}
            data-tab="session-history"
            onClick={() => setView('session-history')}
          >
            会话历史（无插件原生代发）
          </button>
        </div>

        <div style={{ display: 'flex', gap: 6 }}>
          <button
            type="button"
            className={`bd-btn${locale === 'zh' ? ' bd-btn-primary' : ''}`}
            data-set-locale="zh"
            onClick={() => ui.setLocale('zh')}
          >
            中文
          </button>
          <button
            type="button"
            className={`bd-btn${locale === 'en' ? ' bd-btn-primary' : ''}`}
            data-set-locale="en"
            onClick={() => ui.setLocale('en')}
          >
            English
          </button>
        </div>

        {view === 'bot-settings' && bots.length > 0 ? (
          <div style={{ display: 'flex', gap: 6 }}>
            {bots.map(bot => (
              <button
                key={bot.larkAppId}
                type="button"
                className={`bd-btn${bot.larkAppId === selectedAppId ? ' bd-btn-primary' : ''}`}
                data-select-bot={bot.larkAppId}
                onClick={() => setSelectedAppId(bot.larkAppId)}
              >
                {bot.botName || bot.larkAppId}
              </button>
            ))}
          </div>
        ) : null}
      </header>

      {view === 'bot-settings' && currentBot ? (
        <section className="bd-tile" data-testid="bot-defaults-tile" style={{ padding: 18, border: '1px solid var(--border)', borderRadius: 14, background: 'var(--surface)' }}>
          <NativeOwnerSendBotSection bot={currentBot} patchBot={patchBot} />
        </section>
      ) : null}

      {view === 'session-history' ? (
        <section className="history-modal" data-testid="session-history-shell" style={{ display: 'flex', flexDirection: 'column', border: '1px solid var(--border)', borderRadius: 14, overflow: 'hidden', background: 'var(--surface)' }}>
          <div className="term-modal-head" style={{ padding: '12px 16px', borderBottom: '1px solid var(--border)', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <strong>研发排障群 · 会话历史（未安装用户桥接插件）</strong>
            <span className="history-scope-tag">普通群</span>
          </div>
          <div className="history-body" style={{ padding: '14px 18px', background: 'var(--fh-canvas)' }}>
            <FeishuHistoryView
              sessionId="sess_demo_1"
              messages={HISTORY_MESSAGES}
              ownerOpenId="ou_demo_owner"
              scope="thread"
              userBridge={null}
              onUseAsOwnerDraft={setDraft}
            />
          </div>
          {draft ? (
            <div className="history-modal-footer">
              <NativeOwnerSendPanel
                sessionId="sess_demo_1"
                appId="cli_demo_primary"
                draft={draft}
                onClose={() => setDraft(null)}
                onNavigateSettings={() => {
                  setDraft(null);
                  setView('bot-settings');
                }}
              />
            </div>
          ) : null}
        </section>
      ) : null}
    </main>
  );
}

const root = document.getElementById('root');
if (root) createRoot(root).render(<FixtureApp />);
