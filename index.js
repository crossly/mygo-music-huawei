// Huawei Music plugin for MyGo Music / Molly Music
// Pure ESM JavaScript, zero external dependencies.

const OAUTH_AUTHORIZE_URL = 'https://oauth-login.platform.hicloud.com/oauth2/v3/authorize';
const OAUTH_DEVICE_CODE_URL = 'https://oauth-login.cloud.huawei.com/oauth2/v3/device/code';
const OAUTH_TOKEN_URL = 'https://oauth-login.cloud.huawei.com/oauth2/v3/token';
const API_BASE_URL = 'https://api-drcn.music.dbankcloud.cn';
const API_FALLBACK_BASE_URL = 'https://api-drcn.music.hicloud.com';
const OAUTH_CLIENT_ID = '101444301';
const OAUTH_REDIRECT_URI = 'hms://redirect_uri';
const OAUTH_SCOPE = 'openid profile';
const DIGEST_USERNAME = 'app-music-baseline';
const CLIENT_USER_AGENT =
  'model=HBN-AL00,brand=HUAWEI,rom=0,emui=0,os=12,apilevel=31,manufacturer=HUAWEI,useBrandCust=false,harmonyApiLevel=0,huaweiOsBrand=';

const ALLOWED_MEDIA_SUFFIXES = ['.dbankcdn.cn', '.tingmall.com', '.kuke.com'];
const SESSION_KEY = 'hw_session_v1';
const PENDING_AUTH_KEY = 'hw_pending_auth_v1';
const PLAYLIST_KIND_KEY = 'hw_playlist_kinds_v1';

const AUTH_FAILURE_CODES = new Set([
  '401', '000401',
  '100001', '100002', '100003',
  '100101', '100102'
]);

const trackMetaCache = new Map();
const lyricUrlCache = new Map();
const likeStateCache = new Map();
const likedIdSet = new Set();
let likedSetAt = 0;
let likedSetComplete = false;
let likedSetInflight = null;
let transientCooldownUntil = 0;
let lastAuthActivityAt = 0;
let wakeInflight = null;
let wakeCooldownUntil = 0;
let refreshInflight = null;
let refreshCooldownUntil = 0;
let privateFmDisabledUntil = 0;
let cachedSessionOwnerKey = '';
const LIKED_SET_TTL_MS = 2 * 60 * 1000;
const SHORT_LIST_CACHE_TTL_MS = 20 * 1000;
const SIMILAR_CACHE_TTL_MS = 10 * 60 * 1000;
const TRANSIENT_COOLDOWN_MS = 15 * 1000;
const WAKE_COOLDOWN_MS = 30 * 1000;
const SESSION_STALE_MS = 8 * 60 * 1000;
const SESSION_REFRESH_AHEAD_MS = 2 * 60 * 60 * 1000;
const REFRESH_FAIL_COOLDOWN_MS = 60 * 1000;
const PRIVATE_FM_RETRY_MS = 30 * 60 * 1000;
let recentCache = null;
let recentCacheAt = 0;
let recentInflight = null;
let playlistsCache = null;
let playlistsCacheAt = 0;
let playlistsInflight = null;
const similarTracksCache = new Map();
const stationCursorMap = new Map();
const stationSeenMap = new Map();
let rngCounter = 0;

function clearSessionCaches({ clearRefreshState = false } = {}) {
  cachedSessionOwnerKey = '';
  likeStateCache.clear();
  likedIdSet.clear();
  likedSetAt = 0;
  likedSetComplete = false;
  likedSetInflight = null;
  recentCache = null;
  recentCacheAt = 0;
  recentInflight = null;
  playlistsCache = null;
  playlistsCacheAt = 0;
  playlistsInflight = null;
  similarTracksCache.clear();
  transientCooldownUntil = 0;
  lastAuthActivityAt = 0;
  wakeCooldownUntil = 0;
  if (clearRefreshState) {
    refreshInflight = null;
    refreshCooldownUntil = 0;
  }
  privateFmDisabledUntil = 0;
}

function ensureCacheOwner(session) {
  const key = session ? safeStr(session.snsUserID, 128) : '';
  if (key !== cachedSessionOwnerKey) {
    clearSessionCaches();
    cachedSessionOwnerKey = key;
  }
}

function invalidatePlaylistsCache() {
  playlistsCache = null;
  playlistsCacheAt = 0;
}

function tr(key) {
  try {
    if (typeof host !== 'undefined' && host && typeof host.t === 'function') {
      return host.t(key);
    }
  } catch (_) {}
  return key;
}

function makeError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function safeStr(val, maxLen = 1024) {
  if (val === null || val === undefined) return '';
  const s = String(val).replace(/\0/g, '').trim();
  return s.length > maxLen ? s.slice(0, maxLen) : s;
}

function parseMaybeJson(value) {
  if (!value) return {};
  if (typeof value === 'object' && !Array.isArray(value)) return value;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          return parsed;
        }
      } catch (_) {}
    }
  }
  return {};
}

function toSafeMediaUrl(raw) {
  let s = safeStr(raw, 2048);
  if (!s) return '';
  if (s.startsWith('//')) s = 'https:' + s;
  else if (s.toLowerCase().startsWith('http://')) s = 'https://' + s.slice(7);
  if (!s.toLowerCase().startsWith('https://')) return '';
  try {
    const parsed = new URL(s);
    if (parsed.username || parsed.password) return '';
    if (parsed.port && parsed.port !== '443') return '';
    const hostname = parsed.hostname.toLowerCase();
    for (let i = 0; i < ALLOWED_MEDIA_SUFFIXES.length; i++) {
      const suffix = ALLOWED_MEDIA_SUFFIXES[i];
      if (hostname.endsWith(suffix) && hostname.length > suffix.length) {
        return parsed.href;
      }
    }
  } catch (_) {}
  return '';
}

function storeGet(key) {
  try {
    return host.storage.get(key);
  } catch (_) {
    return undefined;
  }
}

function storeSet(key, val) {
  try {
    if (val === undefined || val === null) host.storage.remove(key);
    else host.storage.set(key, val);
  } catch (_) {}
}

function readSetting(key) {
  try {
    return safeStr(host.setting(key), 8192);
  } catch (_) {
    return '';
  }
}

function trimLru(map, maxEntries) {
  while (map.size > maxEntries) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

// ---------- Pure-JS SHA-256 & Base64URL ----------

const SHA256_K = (() => {
  const primes = [];
  for (let n = 2; primes.length < 64; n++) {
    let prime = true;
    for (let d = 2; d * d <= n; d++) {
      if (n % d === 0) {
        prime = false;
        break;
      }
    }
    if (prime) primes.push(n);
  }
  return primes.map((p) => Math.floor((Math.cbrt(p) % 1) * 0x100000000) >>> 0);
})();

const SHA256_INIT = (() => {
  const first8 = [2, 3, 5, 7, 11, 13, 17, 19];
  return first8.map((p) => Math.floor((Math.sqrt(p) % 1) * 0x100000000) >>> 0);
})();

function rotr32(v, bits) {
  return ((v >>> bits) | (v << (32 - bits))) >>> 0;
}

function sha256Bytes(input) {
  const src = input instanceof Uint8Array ? input : new TextEncoder().encode(String(input));
  const len = src.length;
  const totalLen = ((len + 9 + 63) >> 6) << 6;
  const buf = new Uint8Array(totalLen);
  buf.set(src, 0);
  buf[len] = 0x80;
  const bitLenHi = Math.floor(len / 0x20000000);
  const bitLenLo = (len << 3) >>> 0;
  const view = new DataView(buf.buffer);
  view.setUint32(totalLen - 8, bitLenHi, false);
  view.setUint32(totalLen - 4, bitLenLo, false);

  let [h0, h1, h2, h3, h4, h5, h6, h7] = SHA256_INIT;
  const w = new Uint32Array(64);

  for (let off = 0; off < totalLen; off += 64) {
    for (let i = 0; i < 16; i++) {
      w[i] = view.getUint32(off + i * 4, false);
    }
    for (let i = 16; i < 64; i++) {
      const s0 = (rotr32(w[i - 15], 7) ^ rotr32(w[i - 15], 18) ^ (w[i - 15] >>> 3)) >>> 0;
      const s1 = (rotr32(w[i - 2], 17) ^ rotr32(w[i - 2], 19) ^ (w[i - 2] >>> 10)) >>> 0;
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
    for (let i = 0; i < 64; i++) {
      const S1 = (rotr32(e, 6) ^ rotr32(e, 11) ^ rotr32(e, 25)) >>> 0;
      const ch = ((e & f) ^ (~e & g)) >>> 0;
      const t1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = (rotr32(a, 2) ^ rotr32(a, 13) ^ rotr32(a, 22)) >>> 0;
      const maj = ((a & b) ^ (a & c) ^ (b & c)) >>> 0;
      const t2 = (S0 + maj) >>> 0;
      h = g; g = f; f = e; e = (d + t1) >>> 0;
      d = c; c = b; b = a; a = (t1 + t2) >>> 0;
    }
    h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0; h5 = (h5 + f) >>> 0; h6 = (h6 + g) >>> 0; h7 = (h7 + h) >>> 0;
  }

  const out = new Uint8Array(32);
  const outView = new DataView(out.buffer);
  const state = [h0, h1, h2, h3, h4, h5, h6, h7];
  for (let i = 0; i < 8; i++) outView.setUint32(i * 4, state[i], false);
  return out;
}

function bytesToBase64Url(bytes) {
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function bytesToHex(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, '0');
  }
  return out;
}

function randomBytes(size) {
  const buf = new Uint8Array(size);
  if (typeof globalThis.crypto === 'object' && globalThis.crypto && typeof globalThis.crypto.getRandomValues === 'function') {
    globalThis.crypto.getRandomValues(buf);
    return buf;
  }
  let filled = 0;
  while (filled < size) {
    rngCounter += 1;
    const seed = `${Date.now()}:${rngCounter}:${Math.random()}:${Math.random()}`;
    const block = sha256Bytes(seed);
    const take = Math.min(block.length, size - filled);
    buf.set(block.subarray(0, take), filled);
    filled += take;
  }
  return buf;
}

function createPkce() {
  const verifier = bytesToBase64Url(randomBytes(36));
  const challenge = bytesToBase64Url(sha256Bytes(verifier));
  return { verifier, challenge };
}

function buildDigestHeader(sessionToken) {
  const nonce = bytesToHex(randomBytes(24));
  const created = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
  const fields = [
    `username=${DIGEST_USERNAME}`,
    `nonce=${nonce}`,
    `created=${created}`
  ];
  const cleanTok = safeStr(sessionToken, 4096).replace(/[\r\n,]/g, '');
  if (cleanTok) fields.push(`token=${cleanTok}`);
  return `Digest ${fields.join(', ')}`;
}

// ---------- Session & HTTP Client ----------

function parseCompactUtcTimestamp(raw) {
  const s = safeStr(raw, 32);
  if (/^\d{14}/.test(s)) {
    const ms = Date.UTC(
      Number(s.slice(0, 4)),
      Number(s.slice(4, 6)) - 1,
      Number(s.slice(6, 8)),
      Number(s.slice(8, 10)),
      Number(s.slice(10, 12)),
      Number(s.slice(12, 14))
    );
    return Number.isFinite(ms) ? ms : 0;
  }
  const num = Number(raw);
  if (Number.isFinite(num) && num > 0) return num < 1e12 ? num * 1000 : num;
  if (s) {
    const parsed = Date.parse(s);
    if (!Number.isNaN(parsed)) return parsed;
  }
  return 0;
}

function formatUtcCompact(date) {
  const d = date instanceof Date ? date : new Date();
  const p = (n) => String(n).padStart(2, '0');
  return (
    String(d.getUTCFullYear()) +
    p(d.getUTCMonth() + 1) +
    p(d.getUTCDate()) +
    p(d.getUTCHours()) +
    p(d.getUTCMinutes()) +
    p(d.getUTCSeconds())
  );
}

function getStoredSession({ allowExpiredWithRefresh = true } = {}) {
  const raw = storeGet(SESSION_KEY);
  if (!raw || typeof raw !== 'object') return null;
  const token = safeStr(raw.token, 4096);
  const snsUserID = safeStr(raw.snsUserID, 128);
  if (!token || !snsUserID) return null;
  const refreshToken = safeStr(raw.refreshToken, 4096);
  const expireMs = Number(raw.expireMs) || parseCompactUtcTimestamp(raw.expireTime);
  const isExpired = expireMs > 0 && expireMs <= Date.now();
  if (isExpired && !(allowExpiredWithRefresh && refreshToken)) {
    return null;
  }
  return {
    token,
    snsUserID,
    refreshToken,
    oauthExpireMs: Number(raw.oauthExpireMs) || 0,
    expireTime: safeStr(raw.expireTime, 32),
    expireMs,
    isExpired,
    accountName: safeStr(raw.accountName, 120),
    accountBaseName: safeStr(raw.accountBaseName, 120),
    avatarUrl: safeStr(raw.avatarUrl, 512),
    vipPlan: safeStr(raw.vipPlan, 80),
    isVip: Boolean(raw.isVip),
    sourceManualHash: safeStr(raw.sourceManualHash, 64),
    updatedAt: Number(raw.updatedAt) || 0
  };
}

function isOAuthRefreshTerminalFailure(status, doc) {
  const errCode = doc ? safeStr(doc.error, 120).toLowerCase() : '';
  const subError = doc ? Number(doc.sub_error || 0) : 0;
  if (errCode === 'invalid_grant' || errCode === 'invalid_token' || errCode === 'unauthorized_client') {
    return true;
  }
  if ([20001, 20002, 20004, 20005, 20406, 20407, 20413, 20415, 31204].includes(subError)) {
    return true;
  }
  if (status === 400 || status === 401) {
    const desc = doc ? safeStr(doc.error_description, 240).toLowerCase() : '';
    if (/(invalid|expired|revoked).{0,20}(refresh|token|grant)/.test(desc)) {
      return true;
    }
  }
  return false;
}

async function refreshHuaweiSession(force = false) {
  const existing = getStoredSession({ allowExpiredWithRefresh: true });
  if (!existing || !existing.refreshToken) {
    return null;
  }
  if (!force && Date.now() < refreshCooldownUntil) {
    return null;
  }
  if (refreshInflight) {
    return refreshInflight;
  }
  const task = (async () => {
    const form = new URLSearchParams();
    form.set('grant_type', 'refresh_token');
    form.set('client_id', OAUTH_CLIENT_ID);
    form.set('refresh_token', existing.refreshToken);

    let res;
    let text = '';
    try {
      res = await fetch(OAUTH_TOKEN_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: form.toString()
      });
      text = await res.text();
    } catch (netErr) {
      refreshCooldownUntil = Date.now() + REFRESH_FAIL_COOLDOWN_MS;
      logWarn(`refresh_token network error: ${scrubLogDetail(netErr && netErr.message ? netErr.message : String(netErr))}`);
      const err = makeError('network', tr('Huawei Music service is temporarily busy, please try again shortly'));
      err.transientRefresh = true;
      throw err;
    }

    let doc = null;
    try { doc = JSON.parse(text); } catch (_) {}

    if (res.ok && doc && doc.access_token) {
      const nextRefreshToken = safeStr(doc.refresh_token, 4096) || existing.refreshToken;
      const nextIdToken = safeStr(doc.id_token, 8192);
      const expiresIn = Number(doc.expires_in) || 0;
      const nextOauthExpireMs = expiresIn > 0 ? Date.now() + expiresIn * 1000 : existing.oauthExpireMs;
      // Persist any rotated refresh_token BEFORE calling loginex so a transient
      // loginex outage never loses a one-time rotated refresh_token.
      const prevForComplete = {
        ...existing,
        refreshToken: nextRefreshToken,
        oauthExpireMs: nextOauthExpireMs
      };
      if (nextRefreshToken !== existing.refreshToken || nextOauthExpireMs !== existing.oauthExpireMs) {
        const latest = getStoredSession({ allowExpiredWithRefresh: true });
        if (latest && latest.refreshToken === existing.refreshToken) {
          storeSet(SESSION_KEY, {
            ...latest,
            refreshToken: nextRefreshToken,
            oauthExpireMs: nextOauthExpireMs,
            updatedAt: Date.now()
          });
        }
      }
      try {
        await completeWithAccessToken(String(doc.access_token), nextIdToken, {
          refreshToken: nextRefreshToken,
          expiresIn,
          prevSession: prevForComplete
        });
      } catch (loginErr) {
        if (!loginErr || loginErr.code !== 'signIn') {
          refreshCooldownUntil = Date.now() + REFRESH_FAIL_COOLDOWN_MS;
        }
        throw loginErr;
      }
      refreshCooldownUntil = 0;
      return getStoredSession({ allowExpiredWithRefresh: true });
    }

    if (isOAuthRefreshTerminalFailure(res.status, doc)) {
      const desc = doc ? safeStr(doc.error_description || doc.error, 200) : `HTTP ${res.status}`;
      logWarn(`refresh_token revoked/expired: status=${res.status} detail="${scrubLogDetail(desc)}"`);
      const latest = getStoredSession({ allowExpiredWithRefresh: true });
      if (!latest || latest.refreshToken === existing.refreshToken) {
        storeSet(SESSION_KEY, null);
        clearSessionCaches({ clearRefreshState: true });
      }
      throw makeError('signIn', tr('Huawei Music session expired, please sign in again'));
    }

    refreshCooldownUntil = Date.now() + REFRESH_FAIL_COOLDOWN_MS;
    const desc = doc ? safeStr(doc.error_description || doc.error, 200) : `HTTP ${res.status}`;
    logWarn(`refresh_token transient failure: status=${res.status} detail="${scrubLogDetail(desc)}"`);
    const err = makeError('network', tr('Huawei Music service is temporarily busy, please try again shortly'));
    err.transientRefresh = true;
    throw err;
  })();

  refreshInflight = task;
  try {
    return await task;
  } finally {
    if (refreshInflight === task) {
      refreshInflight = null;
    }
  }
}

async function ensureValidSession(forceRefresh = false) {
  const session = getStoredSession({ allowExpiredWithRefresh: true });
  if (!session) {
    throw makeError('signIn', tr('Please sign in to Huawei Music first'));
  }
  const nearExpiry = session.expireMs > 0 && (session.expireMs - Date.now() <= SESSION_REFRESH_AHEAD_MS);
  if ((forceRefresh || session.isExpired || nearExpiry) && session.refreshToken) {
    try {
      const refreshed = await refreshHuaweiSession(forceRefresh);
      if (refreshed) {
        return refreshed;
      }
      if (session.isExpired && Date.now() < refreshCooldownUntil) {
        const err = makeError('network', tr('Huawei Music service is temporarily busy, please try again shortly'));
        err.transientRefresh = true;
        throw err;
      }
    } catch (err) {
      if (err && err.code === 'signIn') {
        throw err;
      }
      if (!forceRefresh && !session.isExpired) {
        return session;
      }
      throw err;
    }
  }
  if (session.isExpired) {
    throw makeError('signIn', tr('Huawei Music session expired, please sign in again'));
  }
  return session;
}

function requireSession() {
  const session = getStoredSession();
  if (!session) {
    throw makeError('signIn', tr('Please sign in to Huawei Music first'));
  }
  return session;
}

function logWarn(msg) {
  try {
    if (typeof host !== 'undefined' && host && typeof host.log === 'function') {
      host.log('warn', msg);
    }
  } catch (_) {}
}

function scrubLogDetail(raw) {
  return safeStr(raw, 120)
    .replace(/(token|bearer|secret|ticket|code|snsuserid|userid|cookie)\s*[:=]\s*[^\s,;]+/gi, '$1=[redacted]')
    .replace(/[A-Za-z0-9_-]{32,}/g, '[redacted]');
}

function isAuthError(httpStatus, resultCode, message) {
  if (httpStatus === 401) return true;
  if (resultCode && AUTH_FAILURE_CODES.has(String(resultCode).trim())) return true;
  const lower = String(message || '').toLowerCase();
  return /(invalid|expired|missing)\s+(token|session)|token\s+(is\s+)?(invalid|expired)|session\s+(is\s+)?(invalid|expired)|not\s+logged\s+in|会话.{0,4}(失效|过期)|token.{0,4}(失效|过期)|请重新登录|未登录/.test(lower);
}

function delayMs(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const TRANSIENT_RETRY_DELAYS_MS = [400, 1000];
const WAKE_PATH = '/music-userbehavior-service/v3/service/favorite/simple/all';

function markAuthActive() {
  lastAuthActivityAt = Date.now();
}

function isSessionStale() {
  return lastAuthActivityAt > 0 && Date.now() - lastAuthActivityAt > SESSION_STALE_MS;
}

function buildQueryUrl(baseUrl, path, query) {
  let url = baseUrl + path;
  if (query && typeof query === 'object') {
    const pairs = [];
    for (const key of Object.keys(query)) {
      const val = query[key];
      if (val === undefined || val === null) continue;
      if (Array.isArray(val)) {
        for (const item of val) {
          if (item !== undefined && item !== null) {
            pairs.push(`${encodeURIComponent(key)}=${encodeURIComponent(String(item))}`);
          }
        }
      } else {
        pairs.push(`${encodeURIComponent(key)}=${encodeURIComponent(String(val))}`);
      }
    }
    if (pairs.length > 0) {
      url += (url.includes('?') ? '&' : '?') + pairs.join('&');
    }
  }
  return url;
}

async function performRequest(baseUrl, method, path, { query, body, headers } = {}) {
  const url = buildQueryUrl(baseUrl, path, query);
  const init = { method, headers };
  if (body !== undefined && body !== null) {
    init.body = typeof body === 'string' ? body : JSON.stringify(body);
  }
  let res;
  let rawText = '';
  try {
    res = await fetch(url, init);
    rawText = await res.text();
  } catch (fetchErr) {
    const safeMsg = scrubLogDetail(fetchErr && fetchErr.message ? fetchErr.message : String(fetchErr));
    throw makeError('network', safeMsg || 'Network request failed');
  }
  let data = null;
  if (rawText && rawText.trim().length > 0) {
    try {
      const parsed = JSON.parse(rawText);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) data = parsed;
    } catch (_) {}
  }
  const resObj = data && data.result && typeof data.result === 'object' ? data.result : null;
  const code = resObj && resObj.resultCode !== undefined ? String(resObj.resultCode) : '';
  const detail = resObj
    ? safeStr(resObj.resultMessage || resObj.resultDesc || resObj.resultMsg || resObj.message, 200)
    : '';
  const ok = res.status >= 200 && res.status < 300 && !(data && data.error !== undefined) && code === '000000';
  return { res, data, code, detail, ok };
}

function isTransientOutcome(out) {
  return out.code === '990000' || out.res.status === 502 || out.res.status === 503 || out.res.status === 504;
}

// One anonymous, user-keyed read (no token) that re-hydrates the server-side session cache,
// recovering authenticated requests from the cold-session 990000 "System error" quirk.
async function wakeSession(snsUserID) {
  if (!snsUserID) return false;
  if (wakeInflight) return wakeInflight;
  if (Date.now() < wakeCooldownUntil) return false;
  wakeInflight = (async () => {
    try {
      const out = await performRequest(API_BASE_URL, 'POST', WAKE_PATH, {
        body: { targetSnsUserID: snsUserID, start: 0, limit: 1, contentTypes: [1] },
        headers: {
          'User-Agent': CLIENT_USER_AGENT,
          'Accept': 'application/json',
          'Content-Type': 'application/json'
        }
      });
      if (out.ok) {
        wakeCooldownUntil = Date.now() + WAKE_COOLDOWN_MS;
        markAuthActive();
        return true;
      }
      return false;
    } catch (_) {
      return false;
    } finally {
      wakeInflight = null;
    }
  })();
  return wakeInflight;
}

async function huaweiRequest(method, path, { query, body, auth = false, token, clearSessionOnAuthError = false, retry = true, _retriedAfterRefresh = false } = {}) {
  let effectiveToken = token || '';
  let effectiveUid = '';
  if (auth) {
    if (!effectiveToken) {
      const session = await ensureValidSession(false);
      effectiveToken = session.token;
      effectiveUid = session.snsUserID;
    } else {
      const stored = getStoredSession({ allowExpiredWithRefresh: true });
      if (stored && stored.token === effectiveToken) effectiveUid = stored.snsUserID;
    }
  }
  const buildHeaders = () => {
    const headers = {
      'Authorization': buildDigestHeader(effectiveToken),
      'User-Agent': CLIENT_USER_AGENT,
      'Accept': 'application/json'
    };
    if (effectiveUid) headers['x-uid'] = effectiveUid;
    if (body !== undefined && body !== null) headers['Content-Type'] = 'application/json';
    return headers;
  };

  // Proactive keep-warm: after a long idle stretch within this VM, re-hydrate before the real call.
  if (auth && effectiveUid && isSessionStale()) {
    await wakeSession(effectiveUid);
  }

  const maxAttempts = retry ? (1 + TRANSIENT_RETRY_DELAYS_MS.length) : 1;
  let out = null;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    out = await performRequest(API_BASE_URL, method, path, { query, body, headers: buildHeaders() });
    if (out.ok) {
      markAuthActive();
      transientCooldownUntil = 0;
      return out.data;
    }
    if (isTransientOutcome(out) && retry && attempt < TRANSIENT_RETRY_DELAYS_MS.length) {
      logWarn(
        `transient error on ${method} ${path} status=${out.res.status} code=${out.code || 'none'} retry=${attempt + 1}/${TRANSIENT_RETRY_DELAYS_MS.length}`
      );
      await delayMs(TRANSIENT_RETRY_DELAYS_MS[attempt]);
      continue;
    }
    break;
  }

  // Recovery for the cold-session 990000: wake once and retry, then fail over to the
  // alternate fronting host (same backend microservices). Only for retryable calls.
  if (retry && out.code === '990000') {
    if (auth && effectiveUid && (await wakeSession(effectiveUid))) {
      out = await performRequest(API_BASE_URL, method, path, { query, body, headers: buildHeaders() });
      if (out.ok) {
        markAuthActive();
        transientCooldownUntil = 0;
        return out.data;
      }
    }
    if (out.code === '990000') {
      const fallbackOut = await performRequest(API_FALLBACK_BASE_URL, method, path, { query, body, headers: buildHeaders() });
      if (fallbackOut.ok) {
        markAuthActive();
        transientCooldownUntil = 0;
        return fallbackOut.data;
      }
      out = fallbackOut;
    }
  }

  const res = out.res;
  const code = out.code;
  const detail = out.detail;
  const isTransient = isTransientOutcome(out);

  if (auth && isAuthError(res.status, code, detail)) {
    const safeDetail = scrubLogDetail(detail);
    logWarn(
      `auth error on ${method} ${path} status=${res.status} code=${code || 'none'} clear=${clearSessionOnAuthError ? 'yes' : 'no'}${safeDetail ? ` detail="${safeDetail}"` : ''}`
    );
    if (!token && !_retriedAfterRefresh) {
      const currentStored = getStoredSession({ allowExpiredWithRefresh: true });
      if (currentStored && currentStored.refreshToken) {
        const refreshed = await refreshHuaweiSession(true);
        if (refreshed && refreshed.token) {
          return huaweiRequest(method, path, {
            query,
            body,
            auth,
            clearSessionOnAuthError,
            retry,
            _retriedAfterRefresh: true
          });
        }
      }
    }
    if (clearSessionOnAuthError && !token) {
      storeSet(SESSION_KEY, null);
      clearSessionCaches({ clearRefreshState: true });
    }
    throw makeError('signIn', tr('Huawei Music session expired, please sign in again'));
  }
  if (auth && (res.status === 403 || code === '990000' || code === '990006')) {
    const safeDetail = scrubLogDetail(detail);
    logWarn(
      `non-fatal auth-adjacent error on ${method} ${path} status=${res.status} code=${code || 'none'}${safeDetail ? ` detail="${safeDetail}"` : ''}`
    );
  }
  if (isTransient) {
    transientCooldownUntil = Date.now() + TRANSIENT_COOLDOWN_MS;
    const busyErr = makeError('network', tr('Huawei Music service is temporarily busy, please try again shortly'));
    busyErr.transientBusy = true;
    throw busyErr;
  }
  const errMsg = detail || `HTTP ${res.status}${code ? ` (${code})` : ''}`;
  throw makeError(res.status >= 500 || res.status === 0 ? 'network' : 'unavailable', errMsg);
}

function decodeJwtPayload(jwt) {
  const parts = safeStr(jwt, 16384).split('.');
  if (parts.length < 2) return {};
  try {
    const b64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const padded = b64 + '='.repeat((4 - (b64.length % 4)) % 4);
    const bin = atob(padded);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const text = new TextDecoder().decode(bytes);
    const obj = JSON.parse(text);
    return obj && typeof obj === 'object' ? obj : {};
  } catch (_) {
    return {};
  }
}

const ALLOWED_LOGIN_CALLBACK_HOSTS = new Set([
  'oauth-login.cloud.huawei.com',
  'oauth-login1.cloud.huawei.com'
]);

function parseAuthCallback(rawInput) {
  const text = safeStr(rawInput, 8192);
  if (!text) return { kind: 'empty' };
  if (text.startsWith('{') && text.endsWith('}')) {
    try {
      const obj = JSON.parse(text);
      const token = safeStr(obj.token, 4096);
      const snsUserID = safeStr(obj.snsUserID || obj.userId || obj.userID, 128);
      if (token && snsUserID) {
        return {
          kind: 'session',
          token,
          snsUserID,
          expireTime: safeStr(obj.expireTime, 32),
          accountName: safeStr(obj.accountName || obj.name, 120)
        };
      }
      const accessToken = safeStr(obj.access_token || obj.accessToken, 4096);
      if (accessToken) {
        return {
          kind: 'accessToken',
          accessToken,
          idToken: safeStr(obj.id_token || obj.idToken, 8192),
          refreshToken: safeStr(obj.refresh_token || obj.refreshToken, 4096),
          expiresIn: Number(obj.expires_in || obj.expiresIn) || 0
        };
      }
    } catch (_) {}
    return { kind: 'unrecognized' };
  }
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(text) || text.startsWith('?') || text.includes('code=') || text.includes('access_token=') || text.includes('ticket=')) {
    let parsedUrl = null;
    let params = null;
    try {
      const normalized = text.startsWith('?') ? 'https://callback.local/' + text : text;
      parsedUrl = new URL(normalized);
      params = new URLSearchParams(parsedUrl.search);
      if (parsedUrl.hash && parsedUrl.hash.length > 1) {
        const hp = new URLSearchParams(parsedUrl.hash.slice(1));
        hp.forEach((v, k) => {
          if (!params.has(k)) params.set(k, v);
        });
      }
    } catch (_) {
      params = new URLSearchParams(text.replace(/^[?#]/, ''));
    }
    const err = safeStr(params.get('error'), 120);
    if (err) {
      return { kind: 'error', error: err, description: safeStr(params.get('error_description'), 240) };
    }
    const code = safeStr(params.get('code'), 2048);
    if (code) {
      return { kind: 'code', code, state: safeStr(params.get('state'), 256) };
    }
    const ticket = safeStr(params.get('ticket'), 2048);
    if (ticket && parsedUrl && parsedUrl.pathname === '/oauth2/v3/loginCallback') {
      const hostName = safeStr(parsedUrl.hostname, 128).toLowerCase();
      if (ALLOWED_LOGIN_CALLBACK_HOSTS.has(hostName)) {
        return {
          kind: 'ticket',
          ticket,
          host: hostName,
          query: parsedUrl.search.replace(/^\?/, ''),
          state: safeStr(params.get('state'), 256),
          referer: parsedUrl.href
        };
      }
    }
    const accessToken = safeStr(params.get('access_token') || params.get('accessToken'), 4096);
    if (accessToken) {
      return {
        kind: 'accessToken',
        accessToken,
        idToken: safeStr(params.get('id_token') || params.get('idToken'), 8192),
        refreshToken: safeStr(params.get('refresh_token') || params.get('refreshToken'), 4096),
        expiresIn: Number(params.get('expires_in') || params.get('expiresIn')) || 0
      };
    }
    return { kind: 'unrecognized' };
  }
  if (!text.includes('://') && !/\s/.test(text) && text.length >= 20) {
    return { kind: 'accessToken', accessToken: text, idToken: '' };
  }
  return { kind: 'unrecognized' };
}

async function fetchVipSummary(token) {
  try {
    const doc = await huaweiRequest('GET', '/music-order-service/v4/service/subscription/detail', {
      query: { domainTypes: ['1', '6'] },
      auth: true,
      token,
      retry: false
    });
    const list = Array.isArray(doc.domainSubInfos) ? doc.domainSubInfos : [];
    const now = Date.now();
    let bestRank = 0;
    let bestName = '';
    for (const entry of list) {
      if (!entry || typeof entry !== 'object') continue;
      const subs = Array.isArray(entry.subInfos) ? entry.subInfos : [entry];
      for (const sub of subs) {
        if (!sub || typeof sub !== 'object') continue;
        const pInfo = sub.productInfo && typeof sub.productInfo === 'object' ? sub.productInfo : {};
        const expMs = parseCompactUtcTimestamp(sub.validDate || sub.endTime || sub.expireTime || sub.validEndTime);
        if (expMs > 0 && expMs <= now) continue;
        const typeId = safeStr(pInfo.productType || sub.productType || entry.domainType, 32);
        let rank = 10;
        let label = safeStr(pInfo.productName || sub.productName || entry.productName, 80) || 'VIP';
        if (typeId === '30' || /超钻/.test(label)) rank = 30;
        else if (typeId === '6' || /超级/.test(label)) rank = 20;
        if (rank >= bestRank) {
          bestRank = rank;
          bestName = label;
        }
      }
    }
    return { isVip: bestRank > 0, vipPlan: bestName, failed: false };
  } catch (_) {
    return { isVip: false, vipPlan: '', failed: true };
  }
}

async function completeWithAccessToken(accessToken, idToken, oauthMeta = {}) {
  const profile = decodeJwtPayload(idToken);
  const prevSession = oauthMeta && oauthMeta.prevSession ? oauthMeta.prevSession : getStoredSession({ allowExpiredWithRefresh: true });
  const loginDoc = await huaweiRequest('POST', '/music-odpapp-service/v5/service/userinfo/loginex', {
    body: { accessToken }
  });
  const token = safeStr(loginDoc.token, 4096);
  const snsUserID = safeStr(loginDoc.snsUserID || loginDoc.snsUserId, 128);
  const expireTime = safeStr(loginDoc.expireTime, 32);
  if (!token || !snsUserID) {
    throw makeError('signIn', 'Huawei Music session exchange returned empty credentials');
  }
  const vip = await fetchVipSummary(token);
  const samePrevUser = Boolean(prevSession && prevSession.snsUserID === snsUserID);
  const effectiveIsVip = vip.failed && samePrevUser ? Boolean(prevSession.isVip) : vip.isVip;
  const effectiveVipPlan = vip.failed && samePrevUser ? safeStr(prevSession.vipPlan, 80) : vip.vipPlan;
  const prevBaseName = prevSession
    ? (prevSession.accountBaseName ||
      (prevSession.vipPlan && prevSession.accountName.endsWith(` · ${prevSession.vipPlan}`)
        ? prevSession.accountName.slice(0, -(prevSession.vipPlan.length + 3))
        : prevSession.accountName))
    : '';
  const baseName =
    safeStr(profile.display_name || profile.name || profile.nickname || profile.preferred_username, 120) ||
    prevBaseName ||
    tr('Huawei Music Account');
  const displayName = effectiveIsVip && effectiveVipPlan ? `${baseName} · ${effectiveVipPlan}` : baseName;
  const avatarUrl = safeStr(profile.picture || profile.avatar, 512) || (prevSession ? prevSession.avatarUrl : '');
  const refreshToken = safeStr(oauthMeta && oauthMeta.refreshToken, 4096) || (prevSession ? prevSession.refreshToken : '');
  const expiresInSec = Number(oauthMeta && oauthMeta.expiresIn) || 0;
  const oauthExpireMs = expiresInSec > 0
    ? Date.now() + expiresInSec * 1000
    : (prevSession ? prevSession.oauthExpireMs : 0);
  const session = {
    token,
    snsUserID,
    refreshToken,
    oauthExpireMs,
    expireTime,
    expireMs: parseCompactUtcTimestamp(expireTime),
    accountName: displayName,
    accountBaseName: baseName,
    avatarUrl,
    vipPlan: effectiveVipPlan,
    isVip: effectiveIsVip,
    sourceManualHash: prevSession ? prevSession.sourceManualHash : '',
    updatedAt: Date.now()
  };
  storeSet(SESSION_KEY, session);
  storeSet(PENDING_AUTH_KEY, null);
  markAuthActive();
  return {
    id: session.snsUserID,
    name: session.accountName,
    ...(session.avatarUrl ? { imageUrl: session.avatarUrl } : {})
  };
}

async function exchangeAuthCode(code, verifier, redirectUri) {
  const form = new URLSearchParams();
  form.set('grant_type', 'authorization_code');
  form.set('client_id', OAUTH_CLIENT_ID);
  form.set('redirect_uri', redirectUri || OAUTH_REDIRECT_URI);
  form.set('code', code);
  form.set('code_verifier', verifier);

  const res = await fetch(OAUTH_TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: form.toString()
  });
  const text = await res.text();
  let doc = null;
  try {
    doc = JSON.parse(text);
  } catch (_) {}
  if (!res.ok || !doc || !doc.access_token) {
    const desc = doc ? safeStr(doc.error_description || doc.error, 200) : `HTTP ${res.status}`;
    throw makeError('signIn', `OAuth token exchange failed: ${desc}`);
  }
  return completeWithAccessToken(String(doc.access_token), safeStr(doc.id_token, 8192), {
    refreshToken: safeStr(doc.refresh_token, 4096),
    expiresIn: Number(doc.expires_in) || 0
  });
}

const MANUAL_WAIT_PROMPT =
  "A Huawei sign-in page has been opened in your browser.\n1. Complete Huawei sign-in and authorization (stopping on hms://redirect_uri?code=... or loginCallback?ticket=... is expected).\n2. Copy the full URL from your browser's address bar.\n3. Close this dialog, paste it into Plugin Settings -> Huawei Music -> Manual OAuth Callback / Session, click Save Changes, and sign-in will finish automatically (or click Sign In once more).";

async function exchangeLoginTicket(ticketParsed) {
  const endpoint = `https://${ticketParsed.host}/oauth2/ajax/login`;
  const res = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      'interfaceVersion': 'v3',
      'fromLoginAuth': 'false',
      'Origin': `https://${ticketParsed.host}`,
      'Referer': ticketParsed.referer
    },
    body: ticketParsed.query
  });
  const text = await res.text();
  let doc = null;
  try {
    doc = JSON.parse(text);
  } catch (_) {}
  if (!res.ok || !doc) {
    let detail = `HTTP ${res.status}`;
    if (doc && doc.errorMessage) {
      try {
        const inner = JSON.parse(doc.errorMessage);
        detail = safeStr(inner.error_description || inner.error || doc.errorMessage, 200);
      } catch (_) {
        detail = safeStr(doc.errorMessage, 200);
      }
    }
    throw makeError('signIn', `loginCallback ticket exchange failed: ${detail}`);
  }
  const returnedCodeUrl = safeStr(doc.code, 4096);
  if (!returnedCodeUrl) {
    if (doc.signatureInfo && typeof doc.signatureInfo === 'object') {
      const confirmParams = new URLSearchParams();
      if (doc.cVersion !== undefined && doc.cVersion !== null) {
        confirmParams.set('cVersion', String(doc.cVersion));
      }
      for (const k of Object.keys(doc.signatureInfo)) {
        const v = doc.signatureInfo[k];
        if (v !== undefined && v !== null) confirmParams.set(k, String(v));
      }
      if (!confirmParams.has('authorize_scope')) {
        confirmParams.set('authorize_scope', OAUTH_SCOPE);
      }
      const confirmRes = await fetch(`https://${ticketParsed.host}/oauth2/ajax/authorizeConfirm`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'interfaceVersion': 'v3',
          'fromLoginAuth': 'false',
          'Origin': `https://${ticketParsed.host}`,
          'Referer': ticketParsed.referer
        },
        body: confirmParams.toString()
      });
      const confirmText = await confirmRes.text();
      let confirmDoc = null;
      try { confirmDoc = JSON.parse(confirmText); } catch (_) {}
      const confirmedCodeUrl = confirmDoc ? safeStr(confirmDoc.code, 4096) : '';
      if (confirmedCodeUrl) {
        const parsedConfirm = parseAuthCallback(confirmedCodeUrl);
        if (parsedConfirm.kind === 'code' && parsedConfirm.code) {
          return parsedConfirm;
        }
      }
    }
    const errMsg = safeStr(doc.errorMessage, 200);
    throw makeError('signIn', errMsg || tr('This loginCallback ticket has already been consumed by your browser. Please clear Manual OAuth Callback and use the QR code sign-in directly.'));
  }
  const parsed = parseAuthCallback(returnedCodeUrl);
  if (parsed.kind === 'code' && parsed.code) {
    return parsed;
  }
  throw makeError('signIn', tr('Unrecognized callback URL. Paste the full hms://redirect_uri?code=... or loginCallback?ticket=... URL.'));
}

function hashCredential(raw) {
  return bytesToHex(sha256Bytes(safeStr(raw, 8192))).slice(0, 32);
}

function getManualAuthStatus(rawText) {
  const clean = safeStr(rawText, 8192);
  if (!clean) return { empty: true, hash: '' };
  return { empty: false, hash: hashCredential(clean), clean };
}

async function applyManualCredential(rawText) {
  const clean = safeStr(rawText, 8192);
  const parsed = parseAuthCallback(clean);
  if (parsed.kind === 'empty') return null;
  if (parsed.kind === 'error') {
    throw makeError('signIn', parsed.description || parsed.error || 'Authorization denied');
  }
  const sourceManualHash = hashCredential(clean);
  const existing = getStoredSession({ allowExpiredWithRefresh: false });
  if (existing && existing.sourceManualHash && existing.sourceManualHash === sourceManualHash) {
    return {
      id: existing.snsUserID,
      name: existing.accountName || tr('Huawei Music Account'),
      ...(existing.avatarUrl ? { imageUrl: existing.avatarUrl } : {})
    };
  }
  if (parsed.kind === 'session') {
    const vip = await fetchVipSummary(parsed.token);
    const baseName = parsed.accountName || tr('Huawei Music Account');
    const session = {
      token: parsed.token,
      snsUserID: parsed.snsUserID,
      expireTime: parsed.expireTime,
      expireMs: parseCompactUtcTimestamp(parsed.expireTime),
      accountName: vip.isVip && vip.vipPlan ? `${baseName} · ${vip.vipPlan}` : baseName,
      avatarUrl: '',
      vipPlan: vip.vipPlan,
      isVip: vip.isVip,
      sourceManualHash,
      updatedAt: Date.now()
    };
    storeSet(SESSION_KEY, session);
    storeSet(PENDING_AUTH_KEY, null);
    markAuthActive();
    return { id: session.snsUserID, name: session.accountName };
  }
  if (parsed.kind === 'unrecognized') {
    throw makeError('signIn', tr('Unrecognized callback URL. Paste the full hms://redirect_uri?code=... or loginCallback?ticket=... URL.'));
  }
  if (parsed.kind === 'ticket') {
    const pending = storeGet(PENDING_AUTH_KEY);
    if (!pending || typeof pending !== 'object' || !pending.verifier) {
      throw makeError('signIn', 'Missing pending OAuth verifier; please start sign-in again');
    }
    const exchanged = await exchangeLoginTicket(parsed);
    if (pending.state && exchanged.state && pending.state !== exchanged.state) {
      throw makeError('signIn', 'OAuth state mismatch');
    }
    const acc = await exchangeAuthCode(exchanged.code, String(pending.verifier), safeStr(pending.redirectUri, 256) || OAUTH_REDIRECT_URI);
    const saved = getStoredSession();
    if (saved) {
      saved.sourceManualHash = sourceManualHash;
      storeSet(SESSION_KEY, saved);
    }
    return acc;
  }
  if (parsed.kind === 'code') {
    const pending = storeGet(PENDING_AUTH_KEY);
    if (!pending || typeof pending !== 'object' || !pending.verifier) {
      throw makeError('signIn', 'Missing pending OAuth verifier; please start sign-in again');
    }
    if (pending.state && parsed.state && pending.state !== parsed.state) {
      throw makeError('signIn', 'OAuth state mismatch');
    }
    const acc = await exchangeAuthCode(parsed.code, String(pending.verifier), safeStr(pending.redirectUri, 256) || OAUTH_REDIRECT_URI);
    const saved = getStoredSession();
    if (saved) {
      saved.sourceManualHash = sourceManualHash;
      storeSet(SESSION_KEY, saved);
    }
    return acc;
  }
  if (parsed.kind === 'accessToken') {
    const acc = await completeWithAccessToken(parsed.accessToken, parsed.idToken || '', {
      refreshToken: parsed.refreshToken || '',
      expiresIn: parsed.expiresIn || 0
    });
    const saved = getStoredSession({ allowExpiredWithRefresh: true });
    if (saved) {
      saved.sourceManualHash = sourceManualHash;
      storeSet(SESSION_KEY, saved);
    }
    return acc;
  }
  return null;
}

// ---------- Data Normalizers ----------

function pickImageFromPicture(pic) {
  if (!pic) return '';
  if (typeof pic === 'string') return toSafeMediaUrl(pic);
  if (typeof pic !== 'object') return '';
  const fields = [
    pic.bigImgURL, pic.middleImgURL, pic.smallImgURL,
    pic.bigImgUrl, pic.middleImgUrl, pic.smallImgUrl,
    pic.bImg, pic.mImg, pic.sImg, pic.url
  ];
  for (let i = 0; i < fields.length; i++) {
    const safe = toSafeMediaUrl(fields[i]);
    if (safe) return safe;
  }
  return '';
}

function pickCoverUrl(obj, ex) {
  if (!obj || typeof obj !== 'object') return '';
  const candidates = [
    pickImageFromPicture(obj.picture),
    pickImageFromPicture(obj.pic),
    toSafeMediaUrl(obj.coverUrl || obj.cover || obj.picUrl || obj.imgUrl || obj.imageUrl),
    pickImageFromPicture(obj.albumNamePair && obj.albumNamePair.picture),
    ex ? pickImageFromPicture(ex.picture) : '',
    ex ? toSafeMediaUrl(ex.oriUrl || ex.albumPictureURL) : ''
  ];
  for (let i = 0; i < candidates.length; i++) {
    if (candidates[i]) return candidates[i];
  }
  return '';
}

function toDurationMs(val) {
  const num = Number(val);
  if (!Number.isFinite(num) || num <= 0) return 0;
  return num < 10000 ? Math.round(num * 1000) : Math.round(num);
}

function extractDurationFromExtra(ex) {
  if (!ex || typeof ex !== 'object') return 0;
  const direct = toDurationMs(ex.duration ?? ex.playTime ?? ex.songLength);
  if (direct > 0) return direct;
  if (ex.completeFileInfos && typeof ex.completeFileInfos === 'object') {
    for (const qKey of ['1', '2', '3']) {
      const entry = ex.completeFileInfos[qKey];
      if (entry && typeof entry === 'object') {
        const d = toDurationMs(entry.duration);
        if (d > 0) return d;
      }
    }
  }
  return 0;
}

function extractArtistsList(obj, ex) {
  const out = [];
  const seen = new Set();
  const push = (id, name) => {
    const cleanName = safeStr(name, 160);
    if (!cleanName) return;
    const cleanId = safeStr(id, 128);
    const key = cleanId || cleanName;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ id: cleanId, name: cleanName });
  };

  const pairArrays = [
    obj.artistNamePairs,
    obj.artists,
    obj.singerList,
    ex && Array.isArray(ex.authorInfos) ? ex.authorInfos : null
  ];
  for (const list of pairArrays) {
    if (!Array.isArray(list) || list.length === 0) continue;
    for (const entry of list) {
      if (typeof entry === 'string') {
        push('', entry);
      } else if (entry && typeof entry === 'object') {
        push(entry.code || entry.artistID || entry.artistId || entry.artistCode || entry.id, entry.name || entry.artistName || entry.singerName);
      }
    }
    if (out.length > 0) return out;
  }

  const rawName = safeStr(obj.artistName || obj.singerName || (ex && ex.artistNames) || obj.singer, 240);
  const rawIds = Array.isArray(obj.artistID)
    ? obj.artistID
    : (ex && Array.isArray(ex.artistCodes) ? ex.artistCodes : []);
  if (rawName) {
    const parts = rawName.split(/\s*[/、]\s*/).filter(Boolean);
    for (let i = 0; i < parts.length; i++) {
      push(rawIds[i] || (parts.length === 1 ? rawIds[0] : ''), parts[i]);
    }
  }
  return out;
}

function extractLyricUrlsFromObject(raw) {
  let lrcUrl = '';
  let hmrcUrl = '';
  if (!raw || typeof raw !== 'object') return { lrcUrl, hmrcUrl };
  const ex = parseMaybeJson(raw.contentExInfo);
  const blocks = [
    parseMaybeJson(raw.lyrics),
    raw.songInfo && typeof raw.songInfo === 'object' ? parseMaybeJson(raw.songInfo.lyrics) : {},
    ex
  ];
  for (const block of blocks) {
    if (!hmrcUrl) hmrcUrl = toSafeMediaUrl(block.wordByWordLyric);
    if (!lrcUrl) lrcUrl = toSafeMediaUrl(block.lineByLineLyric || block.lyricAddress || block.lyricAddres);
  }
  if (!lrcUrl) {
    lrcUrl = toSafeMediaUrl(raw.lyricAddress || raw.lyricAddres || (raw.songInfo && raw.songInfo.lyricAddress));
  }
  return { lrcUrl, hmrcUrl };
}

function cacheLyricHint(trackId, raw, detailChecked = false) {
  if (!trackId) return;
  const { lrcUrl, hmrcUrl } = extractLyricUrlsFromObject(raw);
  if (!lrcUrl && !hmrcUrl && !detailChecked) return;
  const prev = lyricUrlCache.get(trackId) || {};
  lyricUrlCache.set(trackId, {
    lrcUrl: lrcUrl || prev.lrcUrl || '',
    hmrcUrl: hmrcUrl || prev.hmrcUrl || '',
    detailChecked: Boolean(detailChecked || prev.detailChecked)
  });
  trimLru(lyricUrlCache, 240);
}

function isTrackOnline(raw) {
  if (!raw || typeof raw !== 'object') return false;
  const inner =
    (raw.songSimpleInfo && typeof raw.songSimpleInfo === 'object')
      ? raw.songSimpleInfo
      : ((raw.songInfo && typeof raw.songInfo === 'object') ? raw.songInfo : raw);
  const statusVal =
    inner.status !== undefined && inner.status !== null
      ? inner.status
      : (raw.status !== undefined && raw.status !== null ? raw.status : '');
  const status = String(statusVal).trim();
  // Huawei Music marks online tracks as status="1"; "0" is offline/delisted and "2" is unavailable.
  // Allow omitted status so endpoints that do not return it remain compatible.
  if (status.length === 0) return true;
  return status === '1';
}

function normalizeTrack(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const inner =
    (raw.songSimpleInfo && typeof raw.songSimpleInfo === 'object')
      ? raw.songSimpleInfo
      : ((raw.songInfo && typeof raw.songInfo === 'object') ? raw.songInfo : raw);
  const ex = parseMaybeJson(inner.contentExInfo || raw.contentExInfo);
  const id = safeStr(
    inner.contentID || inner.contentId || inner.songCode || inner.songID || inner.songId ||
    raw.contentID || raw.contentId || ex.songCode || inner.id || raw.id,
    128
  );
  const name = safeStr(
    inner.contentName || inner.songName || inner.name || inner.title ||
    raw.contentName || raw.songName || ex.songName,
    256
  );
  if (!id || !name) return null;

  const artists = extractArtistsList(inner, ex);
  if (artists.length === 0) {
    const fallbackArtists = extractArtistsList(raw, {});
    for (const a of fallbackArtists) artists.push(a);
  }
  const albumPair = inner.albumNamePair && typeof inner.albumNamePair === 'object' ? inner.albumNamePair : {};
  const albumId = safeStr(
    albumPair.code || albumPair.id || albumPair.albumID ||
    inner.albumID || inner.albumId || inner.albumCode ||
    ex.albumCode || raw.albumID,
    128
  );
  const albumName = safeStr(
    albumPair.name || albumPair.albumName ||
    inner.albumName || ex.albumName || raw.albumName,
    256
  );
  const coverUrl = pickCoverUrl(inner, ex) || pickCoverUrl(raw, null);
  const duration =
    toDurationMs(inner.durationMs ?? inner.duration ?? inner.songLength) ||
    extractDurationFromExtra(ex) ||
    toDurationMs(raw.duration);

  cacheLyricHint(id, inner);
  if (inner !== raw) cacheLyricHint(id, raw);

  const track = {
    id,
    name,
    artists,
    album: {
      id: albumId,
      name: albumName,
      ...(coverUrl ? { imageUrl: coverUrl } : {})
    },
    duration
  };

  trackMetaCache.set(id, { name, durationSec: Math.round(duration / 1000) });
  trimLru(trackMetaCache, 300);
  return track;
}

function normalizeAlbum(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const ex = parseMaybeJson(raw.contentExInfo);
  const id = safeStr(raw.contentID || raw.contentId || raw.albumCode || raw.albumID || raw.albumId || raw.id, 128);
  const name = safeStr(raw.contentName || raw.albumName || raw.name || raw.title, 256);
  if (!id || !name) return null;
  const imageUrl = pickCoverUrl(raw, ex);
  const artists = extractArtistsList(raw, ex);
  let released = safeStr(raw.releaseDate || ex.publishtime || ex.publishTime || ex.releaseDate, 32);
  if (/^\d{8}/.test(released)) {
    released = `${released.slice(0, 4)}-${released.slice(4, 6)}-${released.slice(6, 8)}`;
  }
  const album = { id, name };
  if (imageUrl) album.imageUrl = imageUrl;
  if (artists.length > 0) album.artists = artists;
  if (released) album.released = released;
  return album;
}

function normalizeArtist(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const ex = parseMaybeJson(raw.contentExInfo);
  const id = safeStr(raw.contentID || raw.contentId || raw.artistCode || raw.artistID || raw.artistId || raw.id, 128);
  const name = safeStr(raw.contentName || raw.artistName || raw.singerName || raw.name, 160);
  if (!id || !name) return null;
  const imageUrl = pickCoverUrl(raw, ex);
  return imageUrl ? { id, name, imageUrl } : { id, name };
}

function normalizePlaylistItem(raw, defaultMine = false) {
  if (!raw || typeof raw !== 'object') return null;
  const ex = parseMaybeJson(raw.contentExInfo);
  const id = safeStr(
    raw.playListID || raw.playlistId || raw.musicListID || raw.musicListId ||
    raw.contentID || raw.contentId || ex.playListID || ex.musicListID || raw.id,
    128
  );
  const name = safeStr(
    raw.playListName || raw.playlistName || raw.musicListName ||
    raw.contentName || ex.playListName || ex.musicListName || raw.name || raw.title,
    160
  );
  if (!id || !name) return null;
  const ct = Number(raw.contentType ?? raw.type ?? 0);
  const mine = ct === 5 || Boolean(raw.playListID || ex.playListID) || defaultMine;
  const imageUrl = pickCoverUrl(raw, ex);
  const description = safeStr(raw.listDesc || raw.description || ex.listDesc || ex.description, 400);
  const trackCount = Math.max(
    0,
    Number(raw.totalCount ?? raw.songCount ?? raw.songNum ?? ex.songCount ?? ex.songNum ?? 0) || 0
  );
  const pl = { id, name, mine, saved: !mine };
  if (imageUrl) pl.imageUrl = imageUrl;
  if (description) pl.description = description;
  if (trackCount > 0) pl.trackCount = trackCount;
  return pl;
}

// ---------- HMRC & LRC Lyrics Parser ----------

function hasHanChars(text) {
  return /[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF]/.test(text);
}

function stripInlineWordStamps(text) {
  return text.replace(/<\d+,\d+>/g, '').replace(/\s+/g, ' ').trim();
}

function parseHmrcLyrics(raw) {
  if (!raw || typeof raw !== 'string') return [];
  const lines = [];
  const rows = raw.replace(/\r\n/g, '\n').split('\n');
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i].trim();
    if (!row || !row.startsWith('[')) continue;
    const closeBracket = row.indexOf(']');
    if (closeBracket <= 1) continue;
    const header = row.slice(1, closeBracket);
    const commaIdx = header.indexOf(',');
    if (commaIdx <= 0) continue;
    const lineStart = Number(header.slice(0, commaIdx).trim());
    const lineDur = Number(header.slice(commaIdx + 1).trim());
    if (!Number.isFinite(lineStart) || !Number.isFinite(lineDur) || lineStart < 0) continue;

    let body = row.slice(closeBracket + 1);
    let translation = '';
    const caretIdx = body.indexOf('^');
    if (caretIdx >= 0) {
      const tail = stripInlineWordStamps(body.slice(caretIdx + 1));
      body = body.slice(0, caretIdx).trimEnd();
      const bodyPlain = stripInlineWordStamps(body);
      if (tail && hasHanChars(tail) && !hasHanChars(bodyPlain)) {
        translation = tail;
      }
    }

    const words = [];
    let fullText = '';
    const tokenRe = /<(\d+),(\d+)>([^<]*)/g;
    let m;
    while ((m = tokenRe.exec(body)) !== null) {
      const offset = Number(m[1]);
      const dur = Number(m[2]);
      const chunk = m[3];
      if (!chunk) continue;
      const wStart = Math.round(lineStart + offset);
      const wEnd = Math.round(wStart + Math.max(0, dur));
      words.push({ start: wStart, end: wEnd, text: chunk });
      fullText += chunk;
    }

    const trimmedText = fullText.trim();
    if (!trimmedText) continue;
    const lineObj = {
      start: Math.round(lineStart),
      end: Math.round(lineStart + Math.max(0, lineDur)),
      text: trimmedText,
      words
    };
    if (translation) lineObj.translation = translation;
    lines.push(lineObj);
  }
  return lines;
}

function parsePlainLrcEntries(raw) {
  if (!raw || typeof raw !== 'string') return [];
  const entries = [];
  const rows = raw.replace(/\r\n/g, '\n').split('\n');
  const tsRe = /\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\]/g;
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (!row) continue;
    const times = [];
    tsRe.lastIndex = 0;
    let lastIdx = 0;
    let m;
    while ((m = tsRe.exec(row)) !== null) {
      const min = Number(m[1]);
      const sec = Number(m[2]);
      const frac = m[3] || '';
      const ms = frac.length === 1 ? Number(frac) * 100 : (frac.length === 2 ? Number(frac) * 10 : Number(frac || 0));
      times.push(min * 60000 + sec * 1000 + ms);
      lastIdx = m.index + m[0].length;
    }
    const text = row.slice(lastIdx).trim();
    if (!text || times.length === 0) continue;
    for (const t of times) entries.push({ start: t, text });
  }
  return entries;
}

function mergeLrcSubtitles(hmrcLines, lrcRaw) {
  if (!hmrcLines.length || !lrcRaw) return hmrcLines;
  const plain = parsePlainLrcEntries(lrcRaw);
  if (!plain.length) return hmrcLines;
  const norm = (s) => s.toLowerCase().replace(/[\s!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~\u3000-\u303F\uFF01-\uFF65]/g, '');
  for (const p of plain) {
    const pNorm = norm(p.text);
    if (!pNorm) continue;
    let best = null;
    let bestDist = 1200;
    for (const line of hmrcLines) {
      if (line.translation) continue;
      const dist = Math.abs(line.start - p.start);
      if (dist <= bestDist && norm(line.text) !== pNorm) {
        bestDist = dist;
        best = line;
      }
    }
    if (best && hasHanChars(p.text) && !hasHanChars(best.text)) {
      best.translation = p.text;
    }
  }
  return hmrcLines;
}

// ---------- Playlist Kind Registry ----------

function readPlaylistKindMap() {
  const raw = storeGet(PLAYLIST_KIND_KEY);
  return raw && typeof raw === 'object' ? raw : {};
}

function rememberPlaylistKind(id, kind) {
  if (!id || !kind) return;
  const map = readPlaylistKindMap();
  if (map[id] === kind) return;
  map[id] = kind;
  const keys = Object.keys(map);
  if (keys.length > 400) {
    const trimmed = {};
    for (let i = keys.length - 300; i < keys.length; i++) {
      trimmed[keys[i]] = map[keys[i]];
    }
    storeSet(PLAYLIST_KIND_KEY, trimmed);
    return;
  }
  storeSet(PLAYLIST_KIND_KEY, map);
}

function forgetPlaylistKind(id) {
  if (!id) return;
  const map = readPlaylistKindMap();
  if (map[id] === undefined) return;
  delete map[id];
  storeSet(PLAYLIST_KIND_KEY, map);
}

function parseHasNextPage(val, rawCount, limit) {
  if (val === true || val === 1 || val === 'true' || val === '1') return rawCount > 0;
  if (val === false || val === 0 || val === 'false' || val === '0') return false;
  return rawCount >= limit && rawCount > 0;
}

// ---------- Exported Auth API ----------

let activeSignInWaitSeq = 0;

async function waitForDesktopCallback(startSessionUpdatedAt, initialManualHash, mySeq) {
  if (typeof host !== 'undefined' && host && typeof host.signInPrompt === 'function') {
    try {
      host.signInPrompt({ text: tr(MANUAL_WAIT_PROMPT) });
    } catch (_) {}
  }

  const deadline = Date.now() + 260000;
  let lastAttemptedManualHash = initialManualHash;
  let lastErrorMsg = '';

  while (Date.now() < deadline && activeSignInWaitSeq === mySeq) {
    await delayMs(800);
    if (activeSignInWaitSeq !== mySeq) break;

    const currentSession = getStoredSession({ allowExpiredWithRefresh: false });
    if (currentSession && Number(currentSession.updatedAt || 0) > startSessionUpdatedAt) {
      return {
        id: currentSession.snsUserID,
        name: currentSession.accountName || tr('Huawei Music Account'),
        ...(currentSession.avatarUrl ? { imageUrl: currentSession.avatarUrl } : {})
      };
    }

    const manualState = getManualAuthStatus(readSetting('manualAuth'));
    if (!manualState.empty && manualState.hash !== lastAttemptedManualHash) {
      lastAttemptedManualHash = manualState.hash;
      try {
        const applied = await applyManualCredential(manualState.clean);
        if (applied) return applied;
      } catch (err) {
        lastErrorMsg = err && err.message ? String(err.message) : String(err);
        if (typeof host !== 'undefined' && host && typeof host.signInPrompt === 'function') {
          try {
            host.signInPrompt({ text: `${lastErrorMsg}\n\n${tr(MANUAL_WAIT_PROMPT)}` });
          } catch (_) {}
        }
      }
    }
  }

  throw makeError('signIn', lastErrorMsg || tr(MANUAL_WAIT_PROMPT));
}

async function signInWithDeviceCode(mySeq, startSessionUpdatedAt, initialManualHash) {
  const pkce = createPkce();
  const codeForm = new URLSearchParams();
  codeForm.set('client_id', OAUTH_CLIENT_ID);
  codeForm.set('scope', OAUTH_SCOPE);
  codeForm.set('access_type', 'offline');
  codeForm.set('code_challenge', pkce.challenge);
  codeForm.set('code_challenge_method', 'S256');

  const devRes = await fetch(OAUTH_DEVICE_CODE_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: codeForm.toString()
  });
  const devText = await devRes.text();
  let dev = null;
  try { dev = JSON.parse(devText); } catch (_) {}
  if (!devRes.ok || !dev || !dev.device_code || !dev.verification_url) {
    const desc = dev ? safeStr(dev.error_description || dev.error, 200) : `HTTP ${devRes.status}`;
    throw makeError('signIn', `Huawei device authorization failed: ${desc}`);
  }

  const userCode = safeStr(dev.user_code, 64);
  const baseVerifyUrl = safeStr(dev.verification_url, 512);
  const qrUrl = userCode
    ? `${baseVerifyUrl}${baseVerifyUrl.includes('?') ? '&' : '?'}user_code=${encodeURIComponent(userCode)}`
    : baseVerifyUrl;
  const pollIntervalMs = Math.max(2000, Math.min(10000, (Number(dev.interval) || 3) * 1000));
  const scanTtlSec = Math.min(Number(dev.scan_expire_in) || 120, Number(dev.expire_in) || 1800, 240);
  let deadline = Date.now() + scanTtlSec * 1000;
  let scannedNotified = false;

  const pushPrompt = (text) => {
    if (typeof host !== 'undefined' && host && typeof host.signInPrompt === 'function') {
      try { host.signInPrompt({ qr: qrUrl, text }); } catch (_) {}
    }
  };

  pushPrompt(
    tr('Scan the QR code with your phone to sign in to Huawei Music') +
    (userCode ? `\n${tr('Verification code')}: ${userCode}` : '')
  );

  let lastManualHash = initialManualHash;
  while (Date.now() < deadline && activeSignInWaitSeq === mySeq) {
    await delayMs(pollIntervalMs);
    if (activeSignInWaitSeq !== mySeq) break;

    const currentSession = getStoredSession({ allowExpiredWithRefresh: false });
    if (currentSession && Number(currentSession.updatedAt || 0) > startSessionUpdatedAt) {
      return {
        id: currentSession.snsUserID,
        name: currentSession.accountName || tr('Huawei Music Account'),
        ...(currentSession.avatarUrl ? { imageUrl: currentSession.avatarUrl } : {})
      };
    }

    const manualState = getManualAuthStatus(readSetting('manualAuth'));
    if (!manualState.empty && manualState.hash !== lastManualHash) {
      lastManualHash = manualState.hash;
      try {
        const applied = await applyManualCredential(manualState.clean);
        if (applied) return applied;
      } catch (_) {}
    }

    const pollForm = new URLSearchParams();
    pollForm.set('grant_type', 'device_code');
    pollForm.set('client_id', OAUTH_CLIENT_ID);
    pollForm.set('code', String(dev.device_code));
    pollForm.set('code_verifier', pkce.verifier);

    let pollRes;
    let pollText = '';
    try {
      pollRes = await fetch(OAUTH_TOKEN_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: pollForm.toString()
      });
      pollText = await pollRes.text();
    } catch (_) {
      continue;
    }

    let doc = null;
    try { doc = JSON.parse(pollText); } catch (_) {}

    if (pollRes.ok && doc && doc.access_token) {
      return completeWithAccessToken(String(doc.access_token), safeStr(doc.id_token, 8192), {
        refreshToken: safeStr(doc.refresh_token, 4096),
        expiresIn: Number(doc.expires_in) || 0
      });
    }

    const subError = doc ? Number(doc.sub_error || 0) : 0;
    if (subError === 20411) {
      // Waiting for user to scan QR code
      continue;
    }
    if (subError === 20412) {
      // Scanned, waiting for user to confirm authorization on phone
      if (!scannedNotified) {
        scannedNotified = true;
        deadline = Math.max(deadline, Date.now() + 120000);
        pushPrompt(tr('QR code scanned. Please tap Confirm on your phone to finish signing in.'));
      }
      continue;
    }
    if (subError === 20414) {
      throw makeError('signIn', tr('Huawei sign-in was cancelled on your phone'));
    }
    if (subError === 20413 || subError === 20415 || subError === 20406 || subError === 20407) {
      throw makeError('signIn', tr('QR code expired, please click Sign In again'));
    }
    const desc = doc ? safeStr(doc.error_description || doc.error, 200) : `HTTP ${pollRes.status}`;
    throw makeError('signIn', `Huawei device sign-in failed: ${desc}`);
  }

  throw makeError('signIn', tr('QR code expired, please click Sign In again'));
}

export async function signIn() {
  const initialManual = getManualAuthStatus(readSetting('manualAuth'));
  const existingBefore = getStoredSession({ allowExpiredWithRefresh: false });
  const existingRaw = getStoredSession({ allowExpiredWithRefresh: true });
  const startSessionUpdatedAt = existingRaw ? Number(existingRaw.updatedAt || 0) : 0;
  const mySeq = ++activeSignInWaitSeq;

  if (!initialManual.empty) {
    if (existingBefore && existingBefore.sourceManualHash === initialManual.hash) {
      return {
        id: existingBefore.snsUserID,
        name: existingBefore.accountName || tr('Huawei Music Account'),
        ...(existingBefore.avatarUrl ? { imageUrl: existingBefore.avatarUrl } : {})
      };
    }
    const pending = storeGet(PENDING_AUTH_KEY);
    const parsedManual = parseAuthCallback(initialManual.clean);
    if (
      parsedManual.kind === 'session' ||
      parsedManual.kind === 'accessToken' ||
      ((parsedManual.kind === 'code' || parsedManual.kind === 'ticket') && pending && pending.verifier)
    ) {
      try {
        const applied = await applyManualCredential(initialManual.clean);
        if (applied) return applied;
      } catch (manualErr) {
        // If a stale or browser-consumed loginCallback?ticket=... URL fails, fall through
        // smoothly to QR / WebView sign-in instead of trapping the user on an error dialog.
        if (parsedManual.kind !== 'ticket' && parsedManual.kind !== 'code') {
          throw manualErr;
        }
      }
    } else if (parsedManual.kind === 'unrecognized') {
      // Only block on unrecognized manual text when no automatic QR/WebView flow is available.
      const hasInteractiveHost =
        typeof host !== 'undefined' &&
        host &&
        (typeof host.webSignIn === 'function' || typeof host.signInPrompt === 'function');
      if (!hasInteractiveHost) {
        throw makeError('signIn', tr('Unrecognized callback URL. Paste the full hms://redirect_uri?code=... or loginCallback?ticket=... URL.'));
      }
    }
  }

  const pkce = createPkce();
  const state = bytesToHex(randomBytes(20));
  storeSet(PENDING_AUTH_KEY, {
    verifier: pkce.verifier,
    state,
    redirectUri: OAUTH_REDIRECT_URI,
    createdAt: Date.now()
  });

  const authUrl = new URL(OAUTH_AUTHORIZE_URL);
  authUrl.searchParams.set('client_id', OAUTH_CLIENT_ID);
  authUrl.searchParams.set('redirect_uri', OAUTH_REDIRECT_URI);
  authUrl.searchParams.set('response_type', 'code');
  authUrl.searchParams.set('access_type', 'offline');
  authUrl.searchParams.set('scope', OAUTH_SCOPE);
  authUrl.searchParams.set('state', state);
  authUrl.searchParams.set('code_challenge', pkce.challenge);
  authUrl.searchParams.set('code_challenge_method', 'S256');
  authUrl.searchParams.set('countryCode', 'cn');
  authUrl.searchParams.set('ui_locales', 'zh-cn');

  const finalAuthUrl = authUrl.toString();

  if (typeof host !== 'undefined' && host && typeof host.webSignIn === 'function') {
    let result;
    let webSignInFailed = false;
    try {
      result = await host.webSignIn({
        url: finalAuthUrl,
        redirectPrefix: OAUTH_REDIRECT_URI,
        cookiesOf: OAUTH_AUTHORIZE_URL,
        until: []
      });
    } catch (err) {
      const msg = err && err.message ? String(err.message) : String(err);
      if (/cancel/i.test(msg) || /superseded/i.test(msg)) {
        throw makeError('signIn', msg);
      }
      webSignInFailed = true;
    }

    if (!webSignInFailed) {
      const callbackUrl =
        (result && typeof result === 'object' && safeStr(result.redirectUrl || result.url, 4096)) ||
        (typeof result === 'string' ? safeStr(result, 4096) : '');
      if (callbackUrl && callbackUrl.toLowerCase().startsWith(OAUTH_REDIRECT_URI)) {
        const parsed = parseAuthCallback(callbackUrl);
        if (parsed.kind === 'error') {
          throw makeError('signIn', parsed.description || parsed.error || 'Authorization denied');
        }
        if (parsed.kind !== 'code' || !parsed.code) {
          throw makeError('signIn', 'Missing authorization code in Huawei callback');
        }
        if (parsed.state && parsed.state !== state) {
          throw makeError('signIn', 'OAuth state mismatch');
        }
        return exchangeAuthCode(parsed.code, pkce.verifier, OAUTH_REDIRECT_URI);
      }
    }
  }

  // On desktop MyGo Music (where host.webSignIn requires cookie `until` names and doesn't
  // intercept custom `hms://` redirects), use Huawei's native OAuth2 Device Flow with PKCE:
  // displays a scannable QR code inside MyGo's Sign-In dialog and finishes automatically!
  if (typeof host !== 'undefined' && host && typeof host.signInPrompt === 'function') {
    try {
      return await signInWithDeviceCode(mySeq, startSessionUpdatedAt, initialManual.hash);
    } catch (devErr) {
      const msg = devErr && devErr.message ? String(devErr.message) : String(devErr);
      if (/cancel|expired|过期|取消/i.test(msg)) {
        throw devErr;
      }
      logWarn(`device_code sign-in unavailable, falling back to browser flow: ${scrubLogDetail(msg)}`);
    }
  }

  if (typeof host !== 'undefined' && host && typeof host.openURL === 'function') {
    try { host.openURL(finalAuthUrl); } catch (_) {}
  }
  return waitForDesktopCallback(startSessionUpdatedAt, initialManual.hash, mySeq);
}

export async function signOut() {
  activeSignInWaitSeq++;
  storeSet(SESSION_KEY, null);
  storeSet(PENDING_AUTH_KEY, null);
  clearSessionCaches({ clearRefreshState: true });
}

export async function account() {
  let session = getStoredSession({ allowExpiredWithRefresh: true });
  if (!session) return null;
  const nearExpiry = session.expireMs > 0 && (session.expireMs - Date.now() <= SESSION_REFRESH_AHEAD_MS);
  if ((session.isExpired || nearExpiry) && session.refreshToken) {
    try {
      const refreshed = await refreshHuaweiSession(false);
      if (refreshed) {
        session = refreshed;
      }
    } catch (err) {
      if (err && err.code === 'signIn') {
        return null;
      }
      // Transient network error: keep showing stored account without logging the user out
    }
  }
  const out = {
    id: session.snsUserID,
    name: session.accountName || tr('Huawei Music Account')
  };
  if (session.avatarUrl) out.imageUrl = session.avatarUrl;
  return out;
}

export async function setSetting({ key, value }) {
  if (key === 'manualAuth' && safeStr(value, 8192)) {
    try {
      await applyManualCredential(value);
    } catch (_) {
      // Partial input while typing; signIn() will surface any validation error cleanly
    }
  }
}

// ---------- Exported Search & Catalog API ----------

export async function search({ query, kind = 'tracks', offset = 0 }) {
  const q = safeStr(query, 80);
  const empty = { tracks: [], albums: [], artists: [], playlists: [], shows: [], more: false };
  if (!q) return empty;

  const start = Math.max(0, Math.floor(Number(offset) || 0));
  const limit = 20;
  const typeMap = { tracks: '1', albums: '2', artists: '3', playlists: '4' };
  const contentType = typeMap[kind];
  if (!contentType) return empty;

  const doc = await huaweiRequest('POST', '/music-search-service/v10/service/fuzzysearch', {
    body: {
      queryWord: q,
      contentType,
      correct: '1',
      start: String(start),
      limit: String(limit)
    }
  });

  if (contentType === '1') {
    const raw = Array.isArray(doc.songSimpleInfos) ? doc.songSimpleInfos : [];
    const tracks = raw.filter(isTrackOnline).map(normalizeTrack).filter(Boolean);
    return { ...empty, tracks, more: parseHasNextPage(doc.hasNextPage, raw.length, limit) };
  }
  if (contentType === '2') {
    const raw = Array.isArray(doc.albumSimpleInfos) ? doc.albumSimpleInfos : [];
    const albums = raw.map(normalizeAlbum).filter(Boolean);
    return { ...empty, albums, more: parseHasNextPage(doc.hasNextPage, raw.length, limit) };
  }
  if (contentType === '3') {
    const raw = Array.isArray(doc.artistSimpleInfos) ? doc.artistSimpleInfos : [];
    const artists = raw.map(normalizeArtist).filter(Boolean);
    return { ...empty, artists, more: parseHasNextPage(doc.hasNextPage, raw.length, limit) };
  }
  const raw = Array.isArray(doc.musicListSimpleInfos)
    ? doc.musicListSimpleInfos
    : (Array.isArray(doc.playListSimpleInfos) ? doc.playListSimpleInfos : []);
  const playlists = raw.map((item) => {
    const pl = normalizePlaylistItem(item, false);
    if (pl) {
      pl.mine = false;
      pl.saved = false;
      rememberPlaylistKind(pl.id, 'saved');
    }
    return pl;
  }).filter(Boolean);
  return { ...empty, playlists, more: parseHasNextPage(doc.hasNextPage, raw.length, limit) };
}

export async function album({ id }) {
  const albumCode = safeStr(id, 128);
  if (!albumCode) throw makeError('unavailable', 'Missing album ID');

  const tracks = [];
  const seen = new Set();
  let albumObj = null;
  const pageSize = 50;

  for (let page = 0; page < 4; page++) {
    const start = page * pageSize;
    const doc = await huaweiRequest('GET', '/music-metacontent-service/v1/service/album/detail/byalbumcode', {
      query: { albumCode, start: String(start), limit: String(pageSize) }
    });
    const ex = doc && doc.albumInfoEx && typeof doc.albumInfoEx === 'object' ? doc.albumInfoEx : {};
    if (!albumObj) {
      const info = ex.albumInfo && typeof ex.albumInfo === 'object' ? ex.albumInfo : ex;
      albumObj = normalizeAlbum(info) || { id: albumCode, name: safeStr(info.albumName || info.contentName, 200) || albumCode };
    }
    const rawSongs = Array.isArray(ex.songSimpleInfos) ? ex.songSimpleInfos : [];
    let added = 0;
    for (const item of rawSongs) {
      if (!isTrackOnline(item)) continue;
      const t = normalizeTrack(item);
      if (!t || seen.has(t.id)) continue;
      if (!t.album.imageUrl && albumObj.imageUrl) t.album.imageUrl = albumObj.imageUrl;
      if (!t.album.id) t.album.id = albumObj.id;
      if (!t.album.name) t.album.name = albumObj.name;
      seen.add(t.id);
      tracks.push(t);
      added++;
    }
    if (rawSongs.length < pageSize || added === 0) break;
  }

  return {
    album: albumObj || { id: albumCode, name: albumCode },
    tracks
  };
}

export async function artist({ id }) {
  const artistCode = safeStr(id, 128);
  if (!artistCode) throw makeError('unavailable', 'Missing artist ID');

  const doc = await huaweiRequest('POST', '/music-metacontent-service/v2/service/artist/detail/byartistcode', {
    body: { artistCode, songNum: 30, albumNum: 20 }
  });
  const ex = doc && doc.artistInfoEx && typeof doc.artistInfoEx === 'object' ? doc.artistInfoEx : {};
  const info = ex.artistInfo && typeof ex.artistInfo === 'object' ? ex.artistInfo : ex;
  const artistObj = normalizeArtist(info) || {
    id: artistCode,
    name: safeStr(info.artistName || info.contentName, 160) || artistCode
  };

  const tracks = [];
  const seenTracks = new Set();
  const rawSongs = Array.isArray(ex.songSimpleInfos) ? ex.songSimpleInfos : [];
  for (const item of rawSongs) {
    if (!isTrackOnline(item)) continue;
    const t = normalizeTrack(item);
    if (!t || seenTracks.has(t.id)) continue;
    seenTracks.add(t.id);
    tracks.push(t);
  }

  if (tracks.length < 15) {
    try {
      const extraDoc = await huaweiRequest('GET', '/music-metacontent-service/v1/service/song/simple/byartistcode', {
        query: { artistCode, start: '0', limit: '30' }
      });
      const moreSongs = Array.isArray(extraDoc.songSimpleInfos) ? extraDoc.songSimpleInfos : [];
      for (const item of moreSongs) {
        if (!isTrackOnline(item)) continue;
        const t = normalizeTrack(item);
        if (!t || seenTracks.has(t.id)) continue;
        seenTracks.add(t.id);
        tracks.push(t);
      }
    } catch (_) {}
  }

  const rawAlbums = Array.isArray(ex.albumSimpleInfos) ? ex.albumSimpleInfos : [];
  const albums = rawAlbums.map(normalizeAlbum).filter(Boolean);

  return { artist: artistObj, tracks, albums };
}

// ---------- Exported Favorites & Playlists API ----------

export async function liked({ offset = 0 } = {}) {
  const session = requireSession();
  ensureCacheOwner(session);
  const start = Math.max(0, Math.floor(Number(offset) || 0));
  const limit = 50;
  const doc = await huaweiRequest('POST', '/music-userbehavior-service/v3/service/favorite/simple/all', {
    body: {
      targetSnsUserID: session.snsUserID,
      start,
      limit,
      contentTypes: [1]
    },
    auth: true,
    clearSessionOnAuthError: true
  });
  const raw = Array.isArray(doc.favoriteInfos) ? doc.favoriteInfos : [];
  const tracks = [];
  const seen = new Set();
  const ts = Date.now();
  if (start === 0) {
    likedIdSet.clear();
  }
  for (const item of raw) {
    const rawId = safeStr(item && (item.contentID || item.contentCode || item.songCode || item.id), 128);
    if (rawId && start === 0) {
      likedIdSet.add(rawId);
      likeStateCache.set(rawId, { liked: true, at: ts });
    }
    const t = normalizeTrack(item);
    if (!t || seen.has(t.id)) continue;
    seen.add(t.id);
    tracks.push(t);
    likedIdSet.add(t.id);
    likeStateCache.set(t.id, { liked: true, at: ts });
  }
  if (start === 0) {
    likedSetAt = ts;
    likedSetComplete = raw.length < limit;
  }
  trimLru(likeStateCache, 500);
  return { tracks, more: raw.length >= limit };
}

async function ensureLikedSetLoaded(session) {
  const now = Date.now();
  if (likedSetAt > 0 && now - likedSetAt < LIKED_SET_TTL_MS) {
    return true;
  }
  if (now < transientCooldownUntil) {
    return false;
  }
  if (likedSetInflight) {
    return likedSetInflight;
  }
  likedSetInflight = (async () => {
    try {
      const limit = 200;
      const doc = await huaweiRequest('POST', '/music-userbehavior-service/v3/service/favorite/simple/all', {
        body: {
          targetSnsUserID: session.snsUserID,
          start: 0,
          limit,
          contentTypes: [1]
        },
        auth: true,
        retry: false
      });
      const raw = Array.isArray(doc.favoriteInfos) ? doc.favoriteInfos : [];
      likedIdSet.clear();
      const ts = Date.now();
      for (const item of raw) {
        const id = safeStr(item && (item.contentID || item.contentCode || item.songCode || item.id), 128);
        if (id) {
          likedIdSet.add(id);
          likeStateCache.set(id, { liked: true, at: ts });
        }
      }
      likedSetAt = ts;
      likedSetComplete = raw.length < limit;
      trimLru(likeStateCache, 500);
      return true;
    } catch (_) {
      return false;
    } finally {
      likedSetInflight = null;
    }
  })();
  return likedSetInflight;
}

export async function isLiked({ ids = [] } = {}) {
  const session = getStoredSession();
  const out = {};
  if (!session || !Array.isArray(ids) || ids.length === 0) return out;
  ensureCacheOwner(session);
  const now = Date.now();
  const missing = [];
  for (const rawId of ids) {
    const id = safeStr(rawId, 128);
    if (!id) continue;
    const cached = likeStateCache.get(id);
    if (cached && now - cached.at < LIKED_SET_TTL_MS) {
      out[id] = cached.liked;
    } else if (likedSetAt > 0 && now - likedSetAt < LIKED_SET_TTL_MS && likedIdSet.has(id)) {
      out[id] = true;
    } else {
      missing.push(id);
    }
  }
  if (missing.length === 0) return out;

  // Replace per-track /favorite/simple/exist storms with 1 batched snapshot call
  const loaded = await ensureLikedSetLoaded(session);
  const ts = Date.now();
  const stillUnknown = [];
  for (const id of missing) {
    if (likedIdSet.has(id)) {
      out[id] = true;
    } else if (loaded && likedSetComplete) {
      out[id] = false;
      likeStateCache.set(id, { liked: false, at: ts });
    } else {
      out[id] = false;
      if (loaded && !likedSetComplete) {
        stillUnknown.push(id);
      }
    }
  }

  // Only probe individual IDs if the user has >=200 liked songs; zero retries & bail on first transient/auth error
  if (stillUnknown.length > 0 && Date.now() >= transientCooldownUntil) {
    const cap = Math.min(stillUnknown.length, 3);
    for (let i = 0; i < cap; i++) {
      const id = stillUnknown[i];
      try {
        const doc = await huaweiRequest('GET', '/music-userbehavior-service/v1/service/favorite/simple/exist', {
          query: { contentType: '1', contentID: id },
          auth: true,
          retry: false
        });
        const exist = doc && (doc.exist === '1' || doc.exist === 1 || doc.exist === true);
        out[id] = Boolean(exist);
        likeStateCache.set(id, { liked: Boolean(exist), at: Date.now() });
      } catch (err) {
        if (err && (err.transientBusy || err.code === 'signIn')) {
          break;
        }
      }
    }
  }
  trimLru(likeStateCache, 500);
  return out;
}

export async function like({ id, on }) {
  const songId = safeStr(id, 128);
  if (!songId) return;
  const action = on ? 'create' : 'delete';
  await huaweiRequest('POST', `/music-userbehavior-service/v1/service/favorite/${action}`, {
    body: { contentType: '1', contentID: songId },
    auth: true
  });
  if (on) likedIdSet.add(songId);
  else likedIdSet.delete(songId);
  likeStateCache.set(songId, { liked: Boolean(on), at: Date.now() });
}

export async function playlists() {
  const session = requireSession();
  ensureCacheOwner(session);
  const now = Date.now();
  if (playlistsCache && now - playlistsCacheAt < SHORT_LIST_CACHE_TTL_MS) {
    return playlistsCache.slice();
  }
  if (playlistsInflight) {
    return playlistsInflight.then((list) => list.slice());
  }

  playlistsInflight = (async () => {
    const results = [];
    const seen = new Set();
    let pageSize = 200;

    for (let start = 0; start < 5000;) {
      let doc;
      try {
        doc = await huaweiRequest('POST', '/music-userbehavior-service/v3/service/favorite/simple/all', {
          body: {
            targetSnsUserID: session.snsUserID,
            start,
            limit: pageSize,
            contentTypes: [4, 5, 7]
          },
          auth: true,
          clearSessionOnAuthError: true
        });
      } catch (err) {
        if (pageSize > 50 && (!err || (err.code !== 'signIn' && !err.transientBusy))) {
          pageSize = 50;
          continue;
        }
        throw err;
      }
      const items = Array.isArray(doc.favoriteInfos) ? doc.favoriteInfos : [];
      let added = 0;
      for (const raw of items) {
        const pl = normalizePlaylistItem(raw, false);
        if (!pl) continue;
        const key = `${pl.mine ? '5' : '4'}:${pl.id}`;
        if (seen.has(key)) continue;
        seen.add(key);
        rememberPlaylistKind(pl.id, pl.mine ? 'owned' : 'saved');
        results.push(pl);
        added++;
      }
      if (items.length < pageSize || added === 0) break;
      start += items.length;
    }
    playlistsCache = results;
    playlistsCacheAt = Date.now();
    return results;
  })();

  try {
    const list = await playlistsInflight;
    return list.slice();
  } finally {
    playlistsInflight = null;
  }
}

async function fetchOwnedPlaylist(playListID) {
  const tracks = [];
  const seen = new Set();
  let metaPl = null;
  const pageSize = 50;

  const extractOwned = (doc) => {
    const ex = doc && doc.playListInfoEx && typeof doc.playListInfoEx === 'object' ? doc.playListInfoEx : {};
    const info = ex.playListInfo && typeof ex.playListInfo === 'object' ? ex.playListInfo : ex;
    const rawList = Array.isArray(ex.playListSongInfoList)
      ? ex.playListSongInfoList
      : (Array.isArray(ex.songSimpleInfos) ? ex.songSimpleInfos : []);
    const songs = rawList.map(normalizeTrack).filter(Boolean);
    return { ex, info, rawList, songs };
  };

  for (let page = 0; page < 6; page++) {
    const start = page * pageSize;
    let parsed = null;
    try {
      const doc4 = await huaweiRequest('POST', '/music-userbehavior-service/v4/service/playlist/detail/all', {
        body: { playListID, start, limit: pageSize },
        auth: true
      });
      parsed = extractOwned(doc4);
    } catch (err) {
      if (err && (err.code === 'signIn' || err.transientBusy)) throw err;
    }
    if (!parsed || (parsed.rawList.length > 0 && parsed.songs.length === 0)) {
      const doc1 = await huaweiRequest('GET', '/music-userbehavior-service/v1/service/playlist/detail/all', {
        query: { playListID, start: String(start), limit: String(pageSize) },
        auth: true
      });
      parsed = extractOwned(doc1);
    }
    if (!metaPl) {
      metaPl = normalizePlaylistItem(parsed.info, true) ||
        normalizePlaylistItem(parsed.ex, true) ||
        { id: playListID, name: playListID, mine: true, saved: false };
      metaPl.mine = true;
      metaPl.saved = false;
    }
    let added = 0;
    for (const s of parsed.songs) {
      if (seen.has(s.id)) continue;
      seen.add(s.id);
      tracks.push(s);
      added++;
    }
    if (parsed.rawList.length < pageSize || added === 0) break;
  }

  const out = metaPl || { id: playListID, name: playListID, mine: true, saved: false };
  if (!out.imageUrl && tracks[0] && tracks[0].album && tracks[0].album.imageUrl) {
    out.imageUrl = tracks[0].album.imageUrl;
  }
  out.trackCount = tracks.length;
  out.tracks = tracks;
  return out;
}

async function fetchPublicPlaylist(musicListID) {
  const tracks = [];
  const seen = new Set();
  let metaPl = null;
  const pageSize = 50;

  for (let page = 0; page < 6; page++) {
    const start = page * pageSize;
    const doc = await huaweiRequest('POST', '/music-operation-service/v2/service/musiclist/detail/bymusiclistid', {
      body: {
        musicListID,
        copyrightSwitch: '1',
        start,
        limit: String(pageSize)
      }
    });
    const ex = doc && doc.musicListInfoEx && typeof doc.musicListInfoEx === 'object' ? doc.musicListInfoEx : {};
    const detail = ex.musicListDetail && typeof ex.musicListDetail === 'object'
      ? ex.musicListDetail
      : (ex.musicListInfo && typeof ex.musicListInfo === 'object' ? ex.musicListInfo : ex);
    if (!metaPl) {
      metaPl = normalizePlaylistItem(detail, false) || { id: musicListID, name: musicListID, mine: false, saved: false };
      metaPl.mine = false;
    }
    const rawList = Array.isArray(ex.songSimpleInfos) ? ex.songSimpleInfos : [];
    let added = 0;
    for (const item of rawList) {
      if (!isTrackOnline(item)) continue;
      const t = normalizeTrack(item);
      if (!t || seen.has(t.id)) continue;
      seen.add(t.id);
      tracks.push(t);
      added++;
    }
    if (rawList.length < pageSize || added === 0) break;
  }

  const out = metaPl || { id: musicListID, name: musicListID, mine: false, saved: false };
  if (!out.imageUrl && tracks[0] && tracks[0].album && tracks[0].album.imageUrl) {
    out.imageUrl = tracks[0].album.imageUrl;
  }
  out.trackCount = tracks.length;
  out.tracks = tracks;
  return out;
}

export async function playlist({ id }) {
  const pid = safeStr(id, 128);
  if (!pid) throw makeError('unavailable', 'Missing playlist ID');
  const kindMap = readPlaylistKindMap();
  const knownKind = kindMap[pid];
  const hasSession = Boolean(getStoredSession());

  if (knownKind === 'owned') {
    return fetchOwnedPlaylist(pid);
  }
  if (knownKind === 'saved' || pid.startsWith('u.') || !hasSession) {
    try {
      return await fetchPublicPlaylist(pid);
    } catch (err) {
      if (hasSession && !pid.startsWith('u.')) {
        return fetchOwnedPlaylist(pid);
      }
      throw err;
    }
  }
  try {
    return await fetchOwnedPlaylist(pid);
  } catch (_) {
    return fetchPublicPlaylist(pid);
  }
}

export async function createPlaylist({ name }) {
  const title = safeStr(name, 60);
  if (!title) throw makeError('unavailable', 'Playlist name cannot be empty');
  const doc = await huaweiRequest('POST', '/music-userbehavior-service/v1/service/playlist/create', {
    body: {
      createTime: formatUtcCompact(new Date()),
      playListName: title,
      songCodes: [],
      shareFlag: '0'
    },
    auth: true
  });
  const id = safeStr(doc.playListID || doc.playlistId || doc.playlistID, 128);
  if (!id) throw makeError('unavailable', 'Huawei Music did not return a playlist ID');
  rememberPlaylistKind(id, 'owned');
  invalidatePlaylistsCache();
  return { id, name: title, mine: true, saved: false, trackCount: 0, tracks: [] };
}

export async function deletePlaylist({ id }) {
  const pid = safeStr(id, 128);
  if (!pid) return;
  await huaweiRequest('POST', '/music-userbehavior-service/v1/service/playlist/delete', {
    body: { playListID: pid },
    auth: true
  });
  forgetPlaylistKind(pid);
  invalidatePlaylistsCache();
}

export async function addToPlaylist({ id, trackIds = [] }) {
  const pid = safeStr(id, 128);
  const codes = (Array.isArray(trackIds) ? trackIds : []).map((x) => safeStr(x, 128)).filter(Boolean);
  if (!pid || codes.length === 0) return;
  await huaweiRequest('POST', '/music-userbehavior-service/v1/service/playlist/song/create', {
    body: { playListID: pid, songCodes: codes },
    auth: true
  });
  invalidatePlaylistsCache();
}

export async function removeFromPlaylist({ id, trackIds = [] }) {
  const pid = safeStr(id, 128);
  const codes = (Array.isArray(trackIds) ? trackIds : []).map((x) => safeStr(x, 128)).filter(Boolean);
  if (!pid || codes.length === 0) return;
  await huaweiRequest('POST', '/music-userbehavior-service/v1/service/playlist/song/delete', {
    body: { playListID: pid, songCodes: codes },
    auth: true
  });
  invalidatePlaylistsCache();
}

export async function savePlaylist({ id, on }) {
  const pid = safeStr(id, 128);
  if (!pid) return;
  const kindMap = readPlaylistKindMap();
  if (kindMap[pid] === 'owned') {
    throw makeError('unsupported', 'Owned playlists cannot be unsaved via favorite endpoint');
  }
  const action = on ? 'create' : 'delete';
  await huaweiRequest('POST', `/music-userbehavior-service/v1/service/favorite/${action}`, {
    body: { contentType: '4', contentID: pid },
    auth: true
  });
  invalidatePlaylistsCache();
}

// ---------- Exported History API ----------

export async function recent() {
  const session = requireSession();
  ensureCacheOwner(session);
  const now = Date.now();
  if (recentCache && now - recentCacheAt < SHORT_LIST_CACHE_TTL_MS) {
    return recentCache.slice();
  }
  if (recentInflight) {
    return recentInflight.then((list) => list.slice());
  }

  recentInflight = (async () => {
    const doc = await huaweiRequest('GET', '/music-userbehavior-service/v1/service/recentlyplayed/query', {
      query: { contentType: '1' },
      auth: true,
      clearSessionOnAuthError: true
    });
    const raw = Array.isArray(doc.contentSimpleInfos) ? doc.contentSimpleInfos : [];
    const tracks = [];
    const seen = new Set();
    for (const item of raw) {
      const t = normalizeTrack(item);
      if (!t || seen.has(t.id)) continue;
      seen.add(t.id);
      tracks.push(t);
    }
    recentCache = tracks;
    recentCacheAt = Date.now();
    return tracks;
  })();

  try {
    const list = await recentInflight;
    return list.slice();
  } finally {
    recentInflight = null;
  }
}

export async function played({ id }) {
  if (readSetting('syncHistory') === 'false') return;
  const session = getStoredSession();
  const songId = safeStr(id, 128);
  if (!session || !songId) return;
  const meta = trackMetaCache.get(songId) || { name: '', durationSec: 0 };
  const durationSec = meta.durationSec > 0 ? meta.durationSec : 180;
  try {
    await huaweiRequest('POST', '/music-userbehavior-service/v1/service/recentlyplayed/create', {
      body: {
        createRecentPlayInfos: [
          {
            songCode: songId,
            contentCode: songId,
            contentType: '1',
            songName: meta.name,
            listenType: '1',
            duration: Math.min(30, durationSec),
            createTime: formatUtcCompact(new Date()),
            playCount: 1,
            songDuration: durationSec
          }
        ]
      },
      auth: true,
      retry: false
    });
  } catch (_) {}
}

// ---------- Exported Stream & Lyrics API ----------

function isPreviewStream(doc, fileUrl) {
  const lowerUrl = String(fileUrl || '').toLowerCase();
  if (
    lowerUrl.includes('/preview/') ||
    /-64k-ftd-p\.(mp3|m4a|mp4)/i.test(lowerUrl) ||
    /-p\.(mp3|m4a|flac|mp4)(\?|$)/i.test(lowerUrl)
  ) {
    return true;
  }
  if (!doc || typeof doc !== 'object') return false;
  if (doc.isAudition === true || String(doc.auditionFlag || '').toLowerCase() === 'true' || Number(doc.auditionFlag) === 1) {
    return true;
  }
  const t = safeStr(doc.type, 64).toLowerCase();
  if (t === '2') return true;
  return false;
}

function detectStreamMeta(doc, fileUrl, requestedCode) {
  const lowerUrl = String(fileUrl || '').toLowerCase();
  const codec = safeStr(doc && doc.type, 64).toLowerCase();
  const reportedCode = safeStr((doc && (doc.playQuality || doc.qualityType)) || requestedCode, 16);

  let type = 'mp3';
  if (codec.includes('flac') || lowerUrl.includes('.flac')) type = 'flac';
  else if (codec.includes('mp4') || lowerUrl.includes('.mp4')) type = 'mp4';
  else if (codec.includes('m4a') || codec.includes('aac') || lowerUrl.includes('.m4a')) type = 'm4a';
  else if (codec.includes('ogg') || lowerUrl.includes('.ogg')) type = 'ogg';

  let quality = 'standard';
  let bitRate = 128;
  let codecName = type;
  let label = '';
  if ((reportedCode === '13' || reportedCode === '16') && type === 'mp4') {
    quality = 'spatial';
    bitRate = 900;
    codecName = 'av3a';
    label = 'AUDIO VIVID';
  } else if (reportedCode === '5' || reportedCode === '6' || reportedCode === '7') {
    quality = 'hires';
    bitRate = 1500;
    codecName = 'flac';
    label = 'HI-RES';
  } else if (type === 'flac' || reportedCode === '3') {
    quality = 'lossless';
    bitRate = 960;
    codecName = 'flac';
  } else if (reportedCode === '2') {
    quality = 'high';
    bitRate = 320;
  }
  return { type, quality, bitRate, codec: codecName, ...(label ? { label } : {}) };
}

function collectSafePlaybackUrls(doc) {
  if (!doc || typeof doc !== 'object') return [];
  const raw = [
    doc.fileURL,
    doc.fileUrl,
    ...(Array.isArray(doc.bakFileURls) ? doc.bakFileURls : []),
    ...(Array.isArray(doc.bakFileUrls) ? doc.bakFileUrls : []),
    doc.playURL,
    doc.playUrl
  ];
  const out = [];
  for (const item of raw) {
    const safe = toSafeMediaUrl(item);
    if (safe && !out.includes(safe)) out.push(safe);
  }
  return out;
}

export async function stream({ id, quality = 'high' }) {
  requireSession();
  const songId = safeStr(id, 128);
  if (!songId) throw makeError('unavailable', 'Missing track ID');

  const override = readSetting('quality');
  const effectiveQuality = override || quality || 'high';
  const qualityOrder =
    effectiveQuality === 'spatial'
      ? ['13', '5', '3', '2', '1']
      : (effectiveQuality === 'hires'
        ? ['5', '3', '2', '1']
        : (effectiveQuality === 'lossless'
          ? ['3', '2', '1']
          : (effectiveQuality === 'high' ? ['2', '1'] : ['1'])));

  let previewFallback = null;
  let lastError = null;

  for (const qCode of qualityOrder) {
    try {
      const doc = await huaweiRequest('POST', '/music-play-service/v3/service/file/bycontentcode', {
        body: { contentCode: songId, contentType: '1', qualityType: qCode },
        auth: true
      });
      cacheLyricHint(songId, doc);
      const urls = collectSafePlaybackUrls(doc);
      if (urls.length === 0) continue;

      const primaryUrl = urls[0];
      const meta = detectStreamMeta(doc, primaryUrl, qCode);
      if (isPreviewStream(doc, primaryUrl)) {
        if (!previewFallback) {
          previewFallback = { url: primaryUrl, ...meta };
        }
        continue;
      }
      return {
        url: primaryUrl,
        type: meta.type,
        quality: meta.quality,
        bitRate: meta.bitRate,
        ...(meta.codec ? { codec: meta.codec } : {}),
        ...(meta.label ? { label: meta.label } : {})
      };
    } catch (err) {
      if (err && (err.code === 'signIn' || err.transientBusy)) throw err;
      lastError = err;
    }
  }

  if (previewFallback) {
    return previewFallback;
  }
  const lastMsg = lastError && lastError.message ? String(lastError.message) : '';
  if (/offline|off\s*shelf|removed|delist/i.test(lastMsg)) {
    throw makeError('unavailable', tr('This track is no longer available on Huawei Music'));
  }
  throw lastError || makeError('unavailable', tr('This track requires a Huawei Music VIP membership or is unavailable in your region'));
}

async function fetchSafeText(url) {
  const safe = toSafeMediaUrl(url);
  if (!safe) return '';
  try {
    const res = await fetch(safe, { method: 'GET' });
    if (!res.ok) return '';
    return await res.text();
  } catch (_) {
    return '';
  }
}

export async function lyrics({ id }) {
  const songId = safeStr(id, 128);
  if (!songId) return {};

  let hint = lyricUrlCache.get(songId);
  if (!hint || (!hint.hmrcUrl && !hint.detailChecked)) {
    try {
      const doc = await huaweiRequest('GET', '/music-metacontent-service/v1/service/song/detail/bysongcode', {
        query: { songCode: songId }
      });
      const info = doc && doc.songInfo && typeof doc.songInfo === 'object' ? doc.songInfo : doc;
      cacheLyricHint(songId, info, true);
      hint = lyricUrlCache.get(songId);
    } catch (_) {}
  }

  if (!hint || (!hint.hmrcUrl && !hint.lrcUrl)) {
    return {};
  }

  const [hmrcRaw, lrcRaw] = await Promise.all([
    hint.hmrcUrl ? fetchSafeText(hint.hmrcUrl) : Promise.resolve(''),
    hint.lrcUrl ? fetchSafeText(hint.lrcUrl) : Promise.resolve('')
  ]);

  let lines = hmrcRaw ? parseHmrcLyrics(hmrcRaw) : [];
  if (lines.length > 0 && lrcRaw) {
    lines = mergeLrcSubtitles(lines, lrcRaw);
  }

  const out = {};
  if (lrcRaw) out.lrc = lrcRaw;
  if (lines.length > 0) out.lines = lines;
  return out;
}

// ---------- Exported Home, Browse & Radio API ----------

const GENRE_CATALOG = [
  { slug: 'pop', titleKey: 'Mandarin Pop', descKey: 'Popular Mandarin hits and timeless favorites', query: '华语流行' },
  { slug: 'cantopop', titleKey: 'Cantopop Classics', descKey: 'Timeless Cantonese classics', query: '粤语经典' },
  { slug: 'folk', titleKey: 'Indie & Folk', descKey: 'Acoustic ballads and indie songwriting', query: '独立民谣' },
  { slug: 'electronic', titleKey: 'Electronic & Chill', descKey: 'Electronic grooves and late-night chill', query: '电子轻音乐' },
  { slug: 'classical', titleKey: 'Classical & OST', descKey: 'Orchestral works and film soundtracks', query: '影视原声 古典' },
  { slug: 'acg', titleKey: 'ACG & Anime', descKey: 'Anime themes and game soundtracks', query: '动漫 ACG' }
];

const PRIVATE_FM_PATH = '/music-recommend-service/v1/service/recommend/privatefm';

function pickRecommendedInner(item) {
  if (!item || typeof item !== 'object') return null;
  return (
    (item.songSimpleInfo && typeof item.songSimpleInfo === 'object') ? item.songSimpleInfo :
    (item.songInfo && typeof item.songInfo === 'object') ? item.songInfo :
    (item.recommendInfo && typeof item.recommendInfo === 'object') ? item.recommendInfo :
    (item.songBaseInfo && typeof item.songBaseInfo === 'object') ? item.songBaseInfo :
    (item.contentInfo && typeof item.contentInfo === 'object') ? item.contentInfo :
    item
  );
}

async function fetchPrivateFm(seedTrackId, limit = 12) {
  if (Date.now() < privateFmDisabledUntil) return [];
  const songId = safeStr(seedTrackId, 128);
  try {
    const doc = await huaweiRequest('POST', PRIVATE_FM_PATH, {
      body: {
        rcmMode: '1',
        rcmScenario: '1',
        refInfo: JSON.stringify({ songCode: songId })
      },
      auth: true,
      retry: false
    });
    const raw = Array.isArray(doc && doc.listRcmInfos) ? doc.listRcmInfos : [];
    const tracks = [];
    const seen = new Set(songId ? [songId] : []);
    for (const item of raw) {
      const inner = pickRecommendedInner(item);
      if (!inner || !isTrackOnline(inner)) continue;
      const t = normalizeTrack(inner);
      if (!t || seen.has(t.id)) continue;
      seen.add(t.id);
      tracks.push(t);
      if (tracks.length >= limit) break;
    }
    if (tracks.length === 0) {
      privateFmDisabledUntil = Date.now() + PRIVATE_FM_RETRY_MS;
    }
    return tracks;
  } catch (_) {
    privateFmDisabledUntil = Date.now() + PRIVATE_FM_RETRY_MS;
    return [];
  }
}

async function resolveSimilarFromTrack(trackId, limit = 12) {
  const songId = safeStr(trackId, 128);
  if (!songId) return [];
  const cached = similarTracksCache.get(songId);
  if (cached && Date.now() - cached.at < SIMILAR_CACHE_TTL_MS) {
    return cached.tracks.slice(0, limit);
  }
  if (getStoredSession()) {
    const fmTracks = await fetchPrivateFm(songId, limit);
    if (fmTracks.length > 0) {
      similarTracksCache.set(songId, { tracks: fmTracks.slice(), at: Date.now() });
      trimLru(similarTracksCache, 30);
      return fmTracks.slice(0, limit);
    }
  }
  try {
    const doc = await huaweiRequest('GET', '/music-metacontent-service/v1/service/song/detail/bysongcode', {
      query: { songCode: songId }
    });
    const info = doc && doc.songInfo && typeof doc.songInfo === 'object' ? doc.songInfo : {};
    const ex = parseMaybeJson(info.contentExInfo);
    const assoc = parseMaybeJson(ex.associations);
    const rawIds = safeStr(assoc.similarTracks, 4096)
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s.length > 0 && s !== songId);
    if (rawIds.length === 0) {
      similarTracksCache.set(songId, { tracks: [], at: Date.now() });
      trimLru(similarTracksCache, 30);
      return [];
    }

    const out = [];
    const seen = new Set([songId]);
    const scanMax = Math.min(rawIds.length, Math.max(limit * 2, 18));
    const picked = rawIds.slice(0, scanMax);
    const batch = 6;
    let abortedByTransient = false;
    for (let i = 0; i < picked.length && out.length < limit; i += batch) {
      const slice = picked.slice(i, i + batch);
      const fetched = await Promise.all(slice.map(async (code) => {
        try {
          const d = await huaweiRequest('GET', '/music-metacontent-service/v1/service/song/detail/bysongcode', {
            query: { songCode: code }
          });
          const sInfo = d && d.songInfo && typeof d.songInfo === 'object' ? d.songInfo : null;
          if (!sInfo || !isTrackOnline(sInfo)) return null;
          return normalizeTrack(sInfo);
        } catch (err) {
          if (err && err.transientBusy) abortedByTransient = true;
          return null;
        }
      }));
      for (const t of fetched) {
        if (t && !seen.has(t.id)) {
          seen.add(t.id);
          out.push(t);
          if (out.length >= limit) break;
        }
      }
      if (abortedByTransient) break;
    }
    if (!abortedByTransient) {
      similarTracksCache.set(songId, { tracks: out.slice(), at: Date.now() });
      trimLru(similarTracksCache, 30);
    }
    return out;
  } catch (_) {
    return [];
  }
}

async function fetchGenreTracks(query, playlistIndex = 0, limit = 20) {
  try {
    const plRes = await search({ query, kind: 'playlists', offset: 0 });
    const list = plRes.playlists || [];
    if (list.length > 0) {
      const picked = list[playlistIndex % list.length];
      const detail = await fetchPublicPlaylist(picked.id);
      if (detail.tracks && detail.tracks.length > 0) {
        return detail.tracks.slice(0, limit);
      }
    }
  } catch (_) {}
  try {
    const trackRes = await search({ query, kind: 'tracks', offset: 0 });
    return (trackRes.tracks || []).slice(0, limit);
  } catch (_) {
    return [];
  }
}

export async function home() {
  const sections = [];
  const session = getStoredSession();

  let seedArtist = '';
  let seedTrackId = '';

  if (session) {
    const [recentRes, plRes] = await Promise.all([
      recent().catch(() => []),
      playlists().catch(() => [])
    ]);
    if (recentRes.length > 0) {
      sections.push({ title: tr('Recently Played'), tracks: recentRes.slice(0, 12) });
      seedTrackId = recentRes[0].id;
      if (recentRes[0].artists && recentRes[0].artists[0]) {
        seedArtist = recentRes[0].artists[0].name;
      }
    }
    if (plRes.length > 0) {
      sections.push({ title: tr('Your Playlists'), playlists: plRes.slice(0, 12) });
    }
    if (seedTrackId) {
      const simTracks = await resolveSimilarFromTrack(seedTrackId, 10);
      if (simTracks.length > 0) {
        sections.push({ title: tr('Similar to Your Listening'), tracks: simTracks });
      }
    }
  }

  const seedQuery = seedArtist || '华语经典';
  const [featuredPl, popularTracks, featuredAlbums] = await Promise.all([
    search({ query: '精选歌单', kind: 'playlists', offset: 0 }).catch(() => ({ playlists: [] })),
    seedArtist
      ? search({ query: seedArtist, kind: 'tracks', offset: 0 })
        .then((r) => (r.tracks && r.tracks.length > 0) ? r.tracks : fetchGenreTracks('华语热歌', 0, 12))
        .catch(() => fetchGenreTracks('华语热歌', 0, 12))
      : fetchGenreTracks('华语热歌', 0, 12),
    search({ query: seedQuery, kind: 'albums', offset: 0 }).catch(() => ({ albums: [] }))
  ]);

  if (featuredPl.playlists && featuredPl.playlists.length > 0) {
    sections.push({ title: tr('Featured Playlists'), playlists: featuredPl.playlists.slice(0, 10) });
  }
  if (popularTracks && popularTracks.length > 0) {
    sections.push({ title: tr('Popular Tracks'), tracks: popularTracks.slice(0, 12) });
  }
  if (featuredAlbums.albums && featuredAlbums.albums.length > 0) {
    sections.push({ title: tr('Featured Albums'), albums: featuredAlbums.albums.slice(0, 10) });
  }

  sections.push({
    title: tr('Explore Genres'),
    links: GENRE_CATALOG.map((g) => ({
      title: tr(g.titleKey),
      subtitle: tr(g.descKey),
      page: `genre:${g.slug}`
    }))
  });

  return { title: tr('Huawei Music'), sections };
}

export async function browse({ page = 'discover' } = {}) {
  const key = safeStr(page, 128);
  if (key.startsWith('genre:')) {
    const slug = key.slice('genre:'.length);
    const genre = GENRE_CATALOG.find((g) => g.slug === slug) || GENRE_CATALOG[0];
    const [plRes, tracks, albumRes] = await Promise.all([
      search({ query: genre.query, kind: 'playlists', offset: 0 }).catch(() => ({ playlists: [] })),
      fetchGenreTracks(genre.query, 0, 20),
      search({ query: genre.query, kind: 'albums', offset: 0 }).catch(() => ({ albums: [] }))
    ]);
    const sections = [];
    if (plRes.playlists.length > 0) {
      sections.push({ title: tr('Featured Playlists'), playlists: plRes.playlists.slice(0, 12) });
    }
    if (tracks.length > 0) {
      sections.push({ title: tr('Popular Tracks'), tracks: tracks.slice(0, 20) });
    }
    if (albumRes.albums.length > 0) {
      sections.push({ title: tr('Featured Albums'), albums: albumRes.albums.slice(0, 12) });
    }
    return {
      title: tr(genre.titleKey),
      subtitle: tr(genre.descKey),
      sections
    };
  }

  const [hotPl, cantopopPl, hotTracks] = await Promise.all([
    search({ query: '华语热歌', kind: 'playlists', offset: 0 }).catch(() => ({ playlists: [] })),
    search({ query: '经典老歌', kind: 'playlists', offset: 0 }).catch(() => ({ playlists: [] })),
    fetchGenreTracks('新歌推荐', 0, 15)
  ]);

  const sections = [
    {
      title: tr('Explore Genres'),
      links: GENRE_CATALOG.map((g) => ({
        title: tr(g.titleKey),
        subtitle: tr(g.descKey),
        page: `genre:${g.slug}`
      }))
    }
  ];
  if (hotPl.playlists.length > 0) {
    sections.push({ title: tr('Featured Playlists'), playlists: hotPl.playlists.slice(0, 12) });
  }
  if (hotTracks.length > 0) {
    sections.push({ title: tr('Popular Tracks'), tracks: hotTracks.slice(0, 15) });
  }
  if (cantopopPl.playlists.length > 0) {
    sections.push({ title: tr('Cantopop Classics'), playlists: cantopopPl.playlists.slice(0, 10) });
  }
  return { title: tr('Discover'), sections };
}

export async function stations() {
  const list = [
    {
      id: 'personal',
      name: tr('Personal Mix'),
      description: tr('Tailored from your recent and liked Huawei Music tracks')
    }
  ];
  for (const g of GENRE_CATALOG) {
    list.push({
      id: `genre:${g.slug}`,
      name: tr(g.titleKey),
      description: tr(g.descKey)
    });
  }
  return list;
}

export async function stationNext({ id = 'personal' } = {}) {
  const stationId = safeStr(id, 128) || 'personal';
  let seen = stationSeenMap.get(stationId);
  if (!seen) {
    seen = new Set();
    stationSeenMap.set(stationId, seen);
  }
  if (seen.size > 200) seen.clear();

  const offset = stationCursorMap.get(stationId) || 0;
  let candidates = [];

  if (stationId === 'personal' && getStoredSession()) {
    const seeds = await recent().catch(() => []);
    let seedTrack = seeds[offset % Math.max(1, seeds.length)];
    if (!seedTrack) {
      const likedPage = await liked({ offset: 0 }).catch(() => ({ tracks: [] }));
      seedTrack = likedPage.tracks[offset % Math.max(1, likedPage.tracks.length)];
    }
    if (seedTrack) {
      candidates = await resolveSimilarFromTrack(seedTrack.id, 12);
    }
  }

  if (candidates.length === 0) {
    const slug = stationId.startsWith('genre:') ? stationId.slice('genre:'.length) : 'pop';
    const genre = GENRE_CATALOG.find((g) => g.slug === slug) || GENRE_CATALOG[0];
    candidates = await fetchGenreTracks(genre.query, offset, 25);
  }

  stationCursorMap.set(stationId, offset + 1);
  const fresh = [];
  for (const t of candidates) {
    if (!t || !t.id || seen.has(t.id)) continue;
    seen.add(t.id);
    fresh.push(t);
  }
  return fresh.length > 0 ? fresh : candidates;
}
