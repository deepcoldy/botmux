import { useState } from 'react';
import { createRoot } from 'react-dom/client';
import '../helpers/dashboard-i18n-register.js';
import { BOT_PROFILE_SHARED_PARTS } from '../../src/dashboard/web/bot-defaults-page.js';
import type { BotDefaultsRow } from '../../src/dashboard/web/bot-defaults.js';
import { ui } from '../../src/dashboard/web/ui.js';

ui.setLocale('zh');
function Fixture() {
  const [bot, setBot] = useState<BotDefaultsRow>({
    larkAppId: 'worktree-fixture', cliId: 'codex', defaultWorkingDir: '/workspace/project',
    defaultWorkingDirAutoWorktree: true,
  });
  return <main className="bot-defaults-page" style={{ width: 'auto', margin: '24px auto', maxWidth: 700, padding: 16 }}>
    <article className="bd-card"><div className="bd-body"><section className="bd-tile">
      <BOT_PROFILE_SHARED_PARTS.WorkingDirSection
        bot={bot} patchBot={(_id, patch) => setBot(current => ({ ...current, ...patch }))}
        putCardPref={async () => ({ ok: true, status: 200, body: { ok: true } })}
        capabilities={{ autoStart: false } as any}
      />
    </section></div></article>
  </main>;
}
createRoot(document.getElementById('root')!).render(<Fixture />);
