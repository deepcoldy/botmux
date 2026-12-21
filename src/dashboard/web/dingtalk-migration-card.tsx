import {
  DINGTALK_PLUGIN_ENABLE_COMMAND,
  DINGTALK_PLUGIN_INSTALL_COMMAND,
  DINGTALK_PLUGIN_MARKET_HASH,
  DINGTALK_PLUGIN_MARKET_URL,
  DINGTALK_PLUGIN_SERVICE_START_COMMAND,
} from '../../core/dingtalk-plugin-contract.js';
import { useT } from './react-hooks.js';

/** Static compatibility destination for saved built-in DingTalk profile links. */
export function DingtalkMigrationCard() {
  const tr = useT();
  return (
    <div className="bd-body dingtalk-migration" data-dingtalk-migration>
      <section className="bd-tile" aria-labelledby="dingtalk-migration-title">
        <h2 id="dingtalk-migration-title">{tr('dingtalkMigration.title')}</h2>
        <p>{tr('dingtalkMigration.description')}</p>
        <p><code>{DINGTALK_PLUGIN_INSTALL_COMMAND}</code></p>
        <p><code>{DINGTALK_PLUGIN_ENABLE_COMMAND} &amp;&amp; {DINGTALK_PLUGIN_SERVICE_START_COMMAND}</code></p>
        <div className="migration-actions">
          <a className="btn-link primary" href={DINGTALK_PLUGIN_MARKET_HASH}>{tr('dingtalkMigration.openMarket')}</a>
          <a className="btn-link" href={DINGTALK_PLUGIN_MARKET_URL} target="_blank" rel="noreferrer">{tr('dingtalkMigration.openCatalog')}</a>
        </div>
        <p className="hint">{tr('dingtalkMigration.handoff')}</p>
      </section>
    </div>
  );
}
