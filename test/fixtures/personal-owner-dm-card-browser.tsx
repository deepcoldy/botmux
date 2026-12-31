import React from 'react';
import { createRoot } from 'react-dom/client';
import { FeishuCardRenderer } from '../../src/dashboard/web/session-history/FeishuCardRenderer.js';
import type { HistoryCardData } from '../../src/dashboard/web/session-history/types.js';

declare global {
  interface Window { __OWNER_DM_CARDS__: Array<{ id: string; title: string; card: HistoryCardData }>; }
}

function App() {
  return (
    <main style={{ display: 'grid', gap: 16, padding: 16, maxWidth: 960, margin: '0 auto' }}>
      {window.__OWNER_DM_CARDS__.map(({ id, title, card }) => (
        <section key={id}>
          <h2 style={{ margin: '4px 0 8px', fontSize: 16 }}>{title}</h2>
          <FeishuCardRenderer sessionId="sess-owner" messageId={id} card={card} />
        </section>
      ))}
    </main>
  );
}

createRoot(document.getElementById('app-root')!).render(<App />);
