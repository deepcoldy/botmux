import { dingtalkStore, type DingtalkStore } from './dingtalk-store.js';
import {
  dingtalkConnectionCountFromSnapshot, publishProviderRosters, wecomConnectionCountFromSnapshot,
} from './provider-roster.js';
import { store } from './store.js';

/** Only board snapshots discover DingTalk; neither sessions nor onboarding do. */
export function startDingtalkRosterSync(options: {
  canRead(): boolean;
  onUpdate(): void;
  client?: DingtalkStore;
}) {
  const client = options.client ?? dingtalkStore;
  let count = 0;
  let lastCount = 0;
  const off = client.subscribe(options.onUpdate);
  const offBots = store.onBotsChanged(() => { if (options.canRead() && count > 0) void client.refresh(); });
  const applyAccess = () => {
    client.setAccess(options.canRead(), count);
  };
  return {
    onSessionSnapshot(body: unknown) {
      count = options.canRead() ? dingtalkConnectionCountFromSnapshot(body) : 0;
      // App invokes this before the legacy WeCom sync; its later publication is a no-op.
      publishProviderRosters({ wecom: wecomConnectionCountFromSnapshot(body), dingtalk: count });
      applyAccess();
      if (count > 0 && count !== lastCount) void client.refresh();
      lastCount = count;
    },
    onAuthStateLoaded() {
      if (!options.canRead()) {
        count = lastCount = 0;
        publishProviderRosters({ dingtalk: 0 });
      }
      applyAccess();
    },
    dispose() {
      off();
      offBots();
      client.setAccess(false, 0);
    },
  };
}
