// 双形态资料布局夹具：同一页面作用域内分别渲染「有分类导航」（飞书/企微）与
// 「无导航」（通用 IM 通道插件 tabs=null）两种 BotProfileLayout，供真实浏览器断言。
import React from 'react';
import {createRoot} from 'react-dom/client';
import {BotProfileLayout} from '../../src/dashboard/web/bot-profile-ui.js';

function Identity({name}: {name: string}) {
  return <div className="bd-profile-id"><strong>{name}</strong><div>provider · clientId</div></div>;
}

createRoot(document.getElementById('app-root')!).render(
  <div style={{padding: 24}}>
    <section className="page bot-defaults-page">
      <div className="bd-detail">
        <div id="case-with-nav">
          <BotProfileLayout
            avatar={<div className="bd-profile-avatar">A</div>}
            identity={<Identity name="有导航" />}
            tabs={<div className="bd-tabs"><button type="button" className="bd-tab" aria-selected="true">常用</button></div>}
          >
            <div className="bd-body"><section className="bd-tile"><h3>配置正文</h3></section></div>
          </BotProfileLayout>
        </div>
        <div id="case-no-nav" style={{marginTop: 24}}>
          <BotProfileLayout
            avatar={<div className="bd-profile-avatar">B</div>}
            identity={<Identity name="无导航" />}
            tabs={null}
          >
            <div className="bd-body plugin-profile"><section className="bd-tile"><h3>插件通道状态</h3></section></div>
          </BotProfileLayout>
        </div>
      </div>
    </section>
  </div>,
);
