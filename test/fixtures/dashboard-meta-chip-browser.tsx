// 档案头紧凑胶囊的真实 CSS 几何夹具：在与生产一致的 `.page.bot-defaults-page`
// 作用域内渲染托管/待恢复动作胶囊与无动作的值班胶囊，另放一颗普通 .page 按钮作
// 正对照（通用按钮规则确实会把它撑高，证明胶囊动作的紧凑来自局部特异性覆盖）。
import React from 'react';
import {createRoot} from 'react-dom/client';
import {HostedTransportChip, OncallProfileChip} from '../../src/dashboard/web/bot-defaults-page.js';

const since = Date.UTC(2026, 6, 3, 8, 14, 44);

createRoot(document.getElementById('app-root')!).render(
  <div style={{padding: 24}}>
    <section className="page bot-defaults-page">
      <div id="case-hosted">
        <HostedTransportChip bot={{transportMode: 'hosted'} as any} onRevertDirect={() => {}} />
      </div>
      <div id="case-pending" style={{marginTop: 12}}>
        <HostedTransportChip bot={{transportMode: 'direct', revertDirectPending: true} as any} onRevertDirect={() => {}} />
      </div>
      <div id="case-oncall" style={{marginTop: 12}}>
        <OncallProfileChip
          bot={{autoboundChatCount: 3, oncallChatCount: 2, defaultOncall: {enabled: true, since}} as any}
        />
      </div>
      <div id="case-generic-control" style={{marginTop: 12}}>
        <button type="button" className="generic-control">普通按钮对照</button>
      </div>
    </section>
  </div>,
);
