// Unified API client aligned with CONTRACT.md Section 3.
// Default local loopback mode allows read-only GET /api/* without prompting;
// when server enforces auth.requireForReads, GET 401 triggers the lock screen.
// X-Console-Token is stored in memory by default (optional sessionStorage opt-in)
// and attached to both GET and POST requests whenever unlocked.

const TOKEN_STORAGE_KEY = 'botmux_cognition_token';

const authListeners = new Set();
let memoryToken = '';
let authEpoch = 0;
let authRequiredForWrites = true;
let authRequiredForReads = false;
let authPolicySynced = false;
let unlockPromptHandler = null;
let readLockHandler = null;

export class ApiError extends Error {
  constructor(message, { status = 0, code = 'UNKNOWN_ERROR', details = null } = {}) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export function getToken() {
  if (memoryToken) return memoryToken;
  try {
    const stored = window.sessionStorage.getItem(TOKEN_STORAGE_KEY) || '';
    if (stored) memoryToken = stored;
    return stored;
  } catch {
    return '';
  }
}

export function isUnlocked() {
  return Boolean(getToken());
}

export function getAuthEpoch() {
  return authEpoch;
}

export function bumpAuthEpoch() {
  authEpoch += 1;
  return authEpoch;
}

export function setToken(token, { remember = false } = {}) {
  const prevToken = getToken();
  const clean = String(token || '').trim();
  memoryToken = clean;
  try {
    if (clean && remember) {
      window.sessionStorage.setItem(TOKEN_STORAGE_KEY, clean);
    } else {
      window.sessionStorage.removeItem(TOKEN_STORAGE_KEY);
    }
  } catch {
    // Ignore storage errors in restricted contexts
  }
  if (clean !== prevToken) {
    authEpoch += 1;
  }
  notifyAuthListeners();
}

export function clearToken() {
  const hadToken = Boolean(getToken());
  setToken('', { remember: false });
  if (!hadToken) {
    authEpoch += 1;
  }
}

export function setAuthRequiredForWrites(flag) {
  authRequiredForWrites = flag !== false;
  notifyAuthListeners();
}

export function getAuthRequiredForWrites() {
  return authRequiredForWrites;
}

export function setAuthRequiredForReads(flag) {
  const next = flag === true;
  authPolicySynced = true;
  if (authRequiredForReads === next) return;
  authRequiredForReads = next;
  notifyAuthListeners();
}

export function getAuthRequiredForReads() {
  return authRequiredForReads;
}

export function isAuthPolicySynced() {
  return authPolicySynced;
}

export function resetAuthState() {
  memoryToken = '';
  authEpoch = 0;
  authRequiredForWrites = true;
  authRequiredForReads = false;
  authPolicySynced = false;
  unlockPromptHandler = null;
  readLockHandler = null;
  authListeners.clear();
}

export function syncAuthFlagsFromOverview(overview) {
  if (!overview || typeof overview !== 'object') return;
  if (typeof overview.authRequiredForWrites === 'boolean') {
    setAuthRequiredForWrites(overview.authRequiredForWrites);
  }
  if (typeof overview.authRequiredForReads === 'boolean') {
    setAuthRequiredForReads(overview.authRequiredForReads);
  }
}

export function isReadAuthRequiredError(err) {
  return Boolean(err && err.code === 'AUTH_REQUIRED_READ');
}

export function isStaleAuthError(err) {
  return Boolean(err && err.code === 'AUTH_STALE');
}

export function onAuthChange(fn) {
  authListeners.add(fn);
  return () => authListeners.delete(fn);
}

function notifyAuthListeners() {
  const state = {
    unlocked: isUnlocked(),
    authRequiredForWrites,
    authRequiredForReads,
  };
  for (const fn of authListeners) {
    try {
      fn(state);
    } catch {
      // Ignore subscriber errors
    }
  }
}

export function setUnlockPromptHandler(fn) {
  unlockPromptHandler = fn;
}

export function setReadLockHandler(fn) {
  readLockHandler = fn;
}

function buildQuery(params) {
  if (!params || typeof params !== 'object') return '';
  const search = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null || v === '') continue;
    search.set(k, String(v));
  }
  const qs = search.toString();
  return qs ? `?${qs}` : '';
}

async function parseJsonSafe(res) {
  const text = await res.text();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return { ok: false, error: text.slice(0, 300), code: 'INVALID_JSON' };
  }
}

async function request(method, path, { body = undefined, tokenOverride = null, skipPrompt = false, allowStale = false } = {}) {
  const isMutation = method !== 'GET' && method !== 'HEAD';

  if (isMutation && !tokenOverride && !skipPrompt && authRequiredForWrites && !isUnlocked() && unlockPromptHandler) {
    const unlocked = await unlockPromptHandler({ reason: '写操作需要验证 Console Token' });
    if (!unlocked) {
      throw new ApiError('已取消解锁', { status: 401, code: 'AUTH_CANCELLED' });
    }
  }

  const reqEpoch = authEpoch;
  const headers = {
    Accept: 'application/json',
  };

  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }

  const activeToken = tokenOverride !== null ? tokenOverride : getToken();
  if (activeToken) {
    headers['X-Console-Token'] = activeToken;
  }

  let res;
  try {
    res = await fetch(path, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      credentials: 'same-origin',
      cache: 'no-store',
    });
  } catch (err) {
    if (!allowStale && reqEpoch !== authEpoch) {
      throw new ApiError('会话状态已变更，已忽略过期响应', {
        status: 0,
        code: 'AUTH_STALE',
      });
    }
    throw new ApiError(`无法连接本地 Console 服务：${err instanceof Error ? err.message : String(err)}`, {
      status: 0,
      code: 'NETWORK_ERROR',
    });
  }

  if (!allowStale && reqEpoch !== authEpoch) {
    throw new ApiError('会话状态已变更，已忽略过期响应', {
      status: 0,
      code: 'AUTH_STALE',
    });
  }

  const payload = await parseJsonSafe(res);

  if (!allowStale && reqEpoch !== authEpoch) {
    throw new ApiError('会话状态已变更，已忽略过期响应', {
      status: 0,
      code: 'AUTH_STALE',
    });
  }

  if (res.status === 401 && !isMutation) {
    if (tokenOverride === null) {
      clearToken();
    }
    setAuthRequiredForReads(true);
    if (!skipPrompt && readLockHandler) {
      readLockHandler({
        reason: (payload && payload.error) || '当前 Console 已启用读取鉴权，请输入本地 Console Token 解锁查看。',
      });
    }
    throw new ApiError('需要验证 Console Token', {
      status: 401,
      code: 'AUTH_REQUIRED_READ',
      details: payload,
    });
  }

  if (res.status === 401 && isMutation && !skipPrompt && tokenOverride === null && unlockPromptHandler) {
    clearToken();
    const unlocked = await unlockPromptHandler({
      reason: (payload && payload.error) || 'Console Token 无效或已失效，请重新输入',
    });
    if (!unlocked) {
      throw new ApiError('未完成权限解锁', { status: 401, code: 'AUTH_CANCELLED' });
    }
    return request(method, path, { body, skipPrompt: true });
  }

  if (!res.ok || (payload && payload.ok === false)) {
    const msg = (payload && payload.error) || `请求失败（HTTP ${res.status}）`;
    const code = (payload && payload.code) || `HTTP_${res.status}`;
    throw new ApiError(msg, { status: res.status, code, details: payload });
  }

  if (payload && typeof payload === 'object' && 'data' in payload) {
    return payload.data;
  }
  return payload;
}

/* ---------- CONTRACT.md Section 3 Endpoints (1–28) ---------- */

export const api = {
  // 1. Overview
  getOverview() {
    return request('GET', '/api/overview');
  },

  // 2. Wikis list
  getWikis() {
    return request('GET', '/api/wikis');
  },

  // 3. Wiki tree
  getWikiTree(wikiId) {
    return request('GET', `/api/wikis/${encodeURIComponent(wikiId)}/tree`);
  },

  // 4. Wiki page
  getWikiPage(wikiId, pagePath) {
    return request('GET', `/api/wikis/${encodeURIComponent(wikiId)}/page${buildQuery({ path: pagePath })}`);
  },

  // 5. Wiki git history
  getWikiHistory(wikiId, limit = 20) {
    return request('GET', `/api/wikis/${encodeURIComponent(wikiId)}/history${buildQuery({ limit })}`);
  },

  // 6. Wiki git diff
  getWikiDiff(wikiId, sha) {
    return request('GET', `/api/wikis/${encodeURIComponent(wikiId)}/diff${buildQuery({ sha })}`);
  },

  // 7. Wiki rollback
  rollbackWiki(wikiId, sha) {
    return request('POST', `/api/wikis/${encodeURIComponent(wikiId)}/rollback`, {
      body: { sha },
    });
  },

  // 8. Wiki lint
  lintWiki(wikiId) {
    return request('POST', `/api/wikis/${encodeURIComponent(wikiId)}/lint`, {
      body: {},
    });
  },

  // 9. Wiki inbox note
  addWikiInbox(wikiId, note) {
    return request('POST', `/api/wikis/${encodeURIComponent(wikiId)}/inbox`, {
      body: note,
    });
  },

  // 10. Compile
  runCompile(opts = {}) {
    return request('POST', '/api/compile', {
      body: opts,
    });
  },

  // 11. Traces list
  getTraces(params = {}) {
    return request('GET', `/api/traces${buildQuery(params)}`);
  },

  // 12. Trace detail
  getTrace(traceId) {
    return request('GET', `/api/traces/${encodeURIComponent(traceId)}`);
  },

  // 13. Trace analytics
  getTracesAnalytics() {
    return request('GET', '/api/traces/analytics');
  },

  // 14. Export trace bundle
  exportTraces(opts = {}) {
    return request('POST', '/api/traces/export', {
      body: { redact: true, ...opts },
    });
  },

  // 15. Import trace bundle
  importTraces(bundle) {
    return request('POST', '/api/traces/import', {
      body: bundle,
    });
  },

  // 16. Distill eval case from trace
  distillEvalFromTrace(traceId) {
    return request('POST', `/api/traces/${encodeURIComponent(traceId)}/distill-eval`, {
      body: {},
    });
  },

  // 17. OpenLoops list
  getLoops(status = '') {
    return request('GET', `/api/loops${buildQuery({ status })}`);
  },

  // 18. OpenLoop micro-feedback
  submitLoopFeedback(loopId, payload) {
    return request('POST', `/api/loops/${encodeURIComponent(loopId)}/feedback`, {
      body: payload,
    });
  },

  // 19. Digest card preview
  getDigestPreview() {
    return request('GET', '/api/digest/preview');
  },

  // 20. Evolution proposals
  getProposals(params = {}) {
    return request('GET', `/api/proposals${buildQuery(params)}`);
  },

  // 21. Proposal decision
  decideProposal(proposalId, payload) {
    return request('POST', `/api/proposals/${encodeURIComponent(proposalId)}/decision`, {
      body: payload,
    });
  },

  // 22. Business repos coverage
  getBusinessRepos() {
    return request('GET', '/api/business-repos');
  },

  // 23. Trust level setting
  setTrustLevel(trustLevel) {
    return request('POST', '/api/settings/trust-level', {
      body: { trustLevel },
    });
  },

  // 24. Eval cases
  getEvalCases() {
    return request('GET', '/api/eval/cases');
  },

  // 25. Eval runs list
  getEvalRuns() {
    return request('GET', '/api/eval/runs');
  },

  // 26. Eval run detail
  getEvalRun(runId) {
    return request('GET', `/api/eval/runs/${encodeURIComponent(runId)}`);
  },

  // 27. Run A/B eval
  runEval(payload = {}) {
    return request('POST', '/api/eval/run', {
      body: payload,
    });
  },

  // 28. Verify console token
  verifyToken(token) {
    return request('POST', '/api/auth/verify', {
      body: {},
      tokenOverride: String(token || '').trim(),
      skipPrompt: true,
    });
  },
};
