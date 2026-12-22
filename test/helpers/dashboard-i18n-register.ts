import { registerDashboardDictionary } from '../../src/dashboard/web/i18n.js';
import { zh } from '../../src/dashboard/web/i18n-zh.js';
import { en } from '../../src/dashboard/web/i18n-en.js';

// Unit tests and synchronous browser fixtures intentionally opt out of the
// application's asynchronous bootstrap. Production has no static edge to these
// dictionaries; bundle audits assert that boundary separately.
registerDashboardDictionary('zh', zh);
registerDashboardDictionary('en', en);
