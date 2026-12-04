import React from 'react';
import { createRoot } from 'react-dom/client';
import { DingtalkBotDefaultsCard } from '../../src/dashboard/web/dingtalk-bot-defaults-card.js';
import { useDingtalkConnections } from '../../src/dashboard/web/dingtalk-connections-section.js';
import { createDingtalkApi } from '../../src/dashboard/web/dingtalk-api.js';
import { createDingtalkStore } from '../../src/dashboard/web/dingtalk-store.js';
import { ui } from '../../src/dashboard/web/ui.js';

const locale=new URLSearchParams(location.search).get('locale')==='en'?'en':'zh';
document.documentElement.lang=locale;
ui.setLocale(locale);
const client=createDingtalkStore(createDingtalkApi(),()=>true);
client.setAccess(true,1);
await client.refresh();
function Fixture(){
  const state=useDingtalkConnections(client);
  return <main style={{padding:'24px',width:'auto',maxWidth:'1300px',margin:'0 auto'}}>
    <h1>{locale==='en'?'DingTalk connections':'钉钉连接'}</h1>
    {state.connections.map(connection=><DingtalkBotDefaultsCard key={connection.id} connection={connection} client={client}/>)}
  </main>;
}
createRoot(document.getElementById('root')!).render(<Fixture/>);
