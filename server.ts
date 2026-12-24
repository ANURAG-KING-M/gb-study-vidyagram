import 'dotenv/config';
import express from 'express';
import type { Request, Response } from 'express';
import path from 'path';
import fs from 'fs';
import crypto from 'crypto';
import { Readable } from 'stream';
import type { ReadableStream as WebReadableStream } from 'stream/web';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = 3000;

app.use(express.json({ limit: '2mb' }));

app.use((_req, res, next) => {
  res.header('Access-Control-Allow-Origin', '*');
  res.header('Access-Control-Allow-Headers', 'Origin, X-Requested-With, Content-Type, Accept, Range, X-Session-Id');
  res.header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  next();
});

const VIDYAGRAM_SITE_URL = String(process.env.VIDYAGRAM_SITE_URL || 'https://www.vidyagram.online')
  .trim()
  .replace(/\/+$/, '');
const VIDYAGRAM_API_BASE = String(process.env.VIDYAGRAM_API_BASE || 'https://backend.vidyagramar.com/api')
  .trim()
  .replace(/\/+$/, '');
const VIDYAGRAM_CUSTOMER_ID = Number(process.env.VIDYAGRAM_CUSTOMER_ID || 781);

const UPSTREAM_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
  Origin: VIDYAGRAM_SITE_URL,
  Referer: `${VIDYAGRAM_SITE_URL}/`,
  Accept: 'application/json, text/plain, */*'
};

const DATA_DIR = path.join(__dirname, '.data');
const USER_STORE_FILE = path.join(DATA_DIR, 'user_store.json');

interface SessionRecord {
  sessionId: string;
  userId: string;
  loginId: string;
  firstName: string;
  token: string;
  enrolledIds: string[];
  createdAt: string;
}

interface PersistedUserStore {
  sessions: Record<string, SessionRecord>;
  enrolledByUser: Record<string, string[]>;
}

function ensureDataDir() {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
}

function loadUserStore(): PersistedUserStore {
  try {
    if (fs.existsSync(USER_STORE_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(USER_STORE_FILE, 'utf8')) as Partial<PersistedUserStore>;
      return {
        sessions: parsed.sessions && typeof parsed.sessions === 'object' ? parsed.sessions : {},
        enrolledByUser: parsed.enrolledByUser && typeof parsed.enrolledByUser === 'object' ? parsed.enrolledByUser : {}
      };
    }
  } catch (err) {
    console.warn('Could not load session store:', (err as Error).message);
  }
  return { sessions: {}, enrolledByUser: {} };
}

const userStore: PersistedUserStore = loadUserStore();

function saveUserStore() {
  try {
    ensureDataDir();
    fs.writeFileSync(USER_STORE_FILE, JSON.stringify(userStore, null, 2), 'utf8');
  } catch (err) {
    console.warn('Could not persist session store:', (err as Error).message);
  }
}

function resolveSessionFromReq(req: Request): SessionRecord | null {
  const sessionId = String(
    req.headers['x-session-id'] ||
      req.query.session_id ||
      (req.body && typeof req.body === 'object' ? (req.body as Record<string, unknown>).sessionId : '') ||
      ''
  ).trim();
  if (!sessionId) return null;
  return userStore.sessions[sessionId] || null;
}

function buildAuthHeaders(session: SessionRecord): Record<string, string> {
  const headers: Record<string, string> = { ...UPSTREAM_HEADERS };
  if (session.token) {
    headers.Authorization = `Bearer ${session.token}`;
  }
  return headers;
}

function decodeJwtPayload(token: string): Record<string, unknown> | null {
  try {
    const parts = token.split('.');
    if (parts.length < 2) return null;
    const b64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const json = Buffer.from(b64, 'base64').toString('utf8');
    return JSON.parse(json) as Record<string, unknown>;
  } catch {
    return null;
  }
}

function isTokenNearExpiry(token: string): boolean {
  const payload = decodeJwtPayload(token);
  const exp = Number(payload?.exp || 0);
  if (!exp) return false;
  return exp * 1000 <= Date.now() + 1000 * 60 * 60 * 3; // within 3 hours of expiry (matches vidyagram.online)
}

const myCoursesCache = new Map<string, { batches: NormalizedBatch[]; fetchedAt: number }>();
const playbackCache = new Map<
  string,
  { streamUrl: string; streamType: 'hls' | 'mp4'; title: string; expiresAtMs: number }
>();

function clearUserCaches(userId: string, sessionId?: string) {
  if (sessionId) myCoursesCache.delete(sessionId);
  const prefix = `${userId}_`;
  for (const key of Array.from(playbackCache.keys())) {
    if (key.startsWith(prefix)) playbackCache.delete(key);
  }
}

function invalidateSession(session: SessionRecord) {
  delete userStore.sessions[session.sessionId];
  clearUserCaches(session.userId, session.sessionId);
  saveUserStore();
}

function isUpstreamUnauthorized(
  status: number,
  json?: { state?: unknown; msg?: string; message?: string; error?: string } | null
): boolean {
  if (status === 401 || Number(json?.state) === 401) return true;
  const text = String(json?.msg || json?.message || json?.error || '');
  return /session has been terminated|session expired|invalid token|unauthorized/i.test(text);
}

async function tryRefreshSessionToken(session: SessionRecord, force = false): Promise<boolean> {
  if (!session.token) return false;
  if (!force && !isTokenNearExpiry(session.token)) return true;

  try {
    const res = await fetchWithTimeout(
      `${VIDYAGRAM_API_BASE}/users/refresh-token`,
      {
        method: 'POST',
        headers: buildAuthHeaders(session)
      },
      8000
    );
    const parsed = (await res.json().catch(() => null)) as {
      state?: number;
      msg?: string;
      data?: { token?: string };
    } | null;
    if (isUpstreamUnauthorized(res.status, parsed)) {
      invalidateSession(session);
      return false;
    }
    if (!res.ok) return !force;
    const newToken = String(parsed?.data?.token || '').trim();
    if (newToken) {
      session.token = newToken;
      saveUserStore();
      return true;
    }
    return !force;
  } catch {
    return !force;
  }
}

async function refreshSessionTokenIfNeeded(session: SessionRecord): Promise<boolean> {
  return tryRefreshSessionToken(session, false);
}

async function fetchVidyagramWith401Retry(
  session: SessionRecord,
  url: string,
  buildInit: (headers: Record<string, string>) => RequestInit,
  options: {
    timeoutMs?: number;
    maxRetries?: number;
    label?: string;
    logTextBody?: boolean;
  } = {}
): Promise<globalThis.Response> {
  let res = await fetchWith503Retry(url, buildInit(buildAuthHeaders(session)), options);
  if (res.status === 401) {
    try {
      await res.body?.cancel();
    } catch {}
    const refreshed = await tryRefreshSessionToken(session, true);
    if (refreshed) {
      res = await fetchWith503Retry(url, buildInit(buildAuthHeaders(session)), options);
    }
  }
  return res;
}

const SENSITIVE_PARAM_RE = /^(token|token_path|key|api_key|apikey|auth|authorization|secret|sig|signature|hdnts|policy|key-pair-id|expires|password|otp)$/i;
const SENSITIVE_HEADER_RE = /^(authorization|x-auth-token|cookie|set-cookie|x-api-key|proxy-authorization)$/i;

function sanitizeUrlForLog(rawUrl: string): string {
  try {
    const u = new URL(rawUrl);
    for (const [k, v] of Array.from(u.searchParams.entries())) {
      if (SENSITIVE_PARAM_RE.test(k)) {
        u.searchParams.set(k, '[REDACTED]');
      } else if (k.toLowerCase() === 'url' && /^https?:\/\//i.test(v)) {
        u.searchParams.set(k, sanitizeUrlForLog(v));
      }
    }
    return u.toString();
  } catch {
    return rawUrl.replace(/([?&](?:token|key|api_key|auth|secret|sig|signature|hdnts|policy|expires|password)=)[^&\s]+/gi, '$1[REDACTED]');
  }
}

function sanitizeHeadersForLog(headers: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  headers.forEach((val, key) => {
    out[key] = SENSITIVE_HEADER_RE.test(key) ? '[REDACTED]' : val;
  });
  return out;
}

function sanitizeBodyForLog(text: string, maxLen = 500): string {
  if (!text) return '';
  const redacted = text
    .replace(/("(?:token|access_token|refresh_token|api_key|apikey|secret|password|auth|preAuthToken)"\s*:\s*")[^"]*(")/gi, '$1[REDACTED]$2')
    .replace(/((?:token|key|api_key|auth|secret|sig|signature|hdnts|policy|password)=)[^&\s"']+/gi, '$1[REDACTED]')
    .replace(/(Bearer\s+)[A-Za-z0-9\-._~+/]+=*/gi, '$1[REDACTED]');
  return redacted.length > maxLen ? `${redacted.slice(0, maxLen)}...[truncated]` : redacted;
}

function parseRetryAfterMs(headerVal: string | null): number | null {
  if (!headerVal) return null;
  const trimmed = headerVal.trim();
  if (!trimmed) return null;
  if (/^\d+$/.test(trimmed)) {
    const secs = parseInt(trimmed, 10);
    return secs > 0 ? Math.min(secs * 1000, 15000) : null;
  }
  const dateMs = Date.parse(trimmed);
  if (!Number.isNaN(dateMs)) {
    const diff = dateMs - Date.now();
    return diff > 0 ? Math.min(diff, 15000) : null;
  }
  return null;
}

function waitAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error('Aborted'));
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error('Aborted'));
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}

async function fetchWithTimeout(
  url: string,
  init: RequestInit = {},
  timeoutMs = 12000,
  externalSignal?: AbortSignal
): Promise<globalThis.Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const onExternalAbort = () => controller.abort();
  if (externalSignal) {
    if (externalSignal.aborted) controller.abort();
    else externalSignal.addEventListener('abort', onExternalAbort, { once: true });
  }
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
    if (externalSignal) externalSignal.removeEventListener('abort', onExternalAbort);
  }
}

async function fetchWith503Retry(
  url: string,
  init: RequestInit = {},
  options: {
    timeoutMs?: number;
    maxRetries?: number;
    label?: string;
    logTextBody?: boolean;
    signal?: AbortSignal;
  } = {}
): Promise<globalThis.Response> {
  const {
    timeoutMs = 12000,
    maxRetries = 3,
    label = 'vidyagram',
    logTextBody = false,
    signal
  } = options;
  const safeUrl = sanitizeUrlForLog(url);

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const res = await fetchWithTimeout(url, init, timeoutMs, signal);
    const ct = res.headers.get('content-type') || '';
    const isTextLike = /^(text\/|application\/(json|javascript|xml|vnd\.apple\.mpegurl|x-mpegurl))/i.test(ct) || ct === '';

    if (!res.ok || logTextBody) {
      let bodyLog = '';
      if (isTextLike) {
        try {
          bodyLog = sanitizeBodyForLog(await res.clone().text());
        } catch {
          bodyLog = '[unreadable body]';
        }
      } else {
        bodyLog = `[binary body: ${ct || 'unknown'}]`;
      }
      console.log(`[${label}] attempt=${attempt + 1}/${maxRetries + 1} url=${safeUrl} status=${res.status}`, {
        headers: sanitizeHeadersForLog(res.headers),
        ...(bodyLog ? { body: bodyLog } : {})
      });
    }

    if (res.status !== 503 || attempt >= maxRetries) {
      return res;
    }

    try {
      await res.body?.cancel();
    } catch {}

    const retryAfterHeader = res.headers.get('retry-after');
    const retryAfterMs = parseRetryAfterMs(retryAfterHeader);
    const delayMs = retryAfterMs ?? Math.min(1000 * Math.pow(2, attempt), 8000);
    console.warn(`[${label}] Upstream returned 503 (Retry-After: ${retryAfterHeader || 'none'}). Retrying in ${delayMs}ms...`);
    await waitAbortable(delayMs, signal);
  }

  throw new Error('Exhausted 503 retries');
}

function wrapImgProxy(url?: string): string {
  const u = String(url || '').trim();
  if (!u || !/^https?:\/\//i.test(u)) return '';
  return `/api/img_proxy?url=${encodeURIComponent(u)}`;
}

function extractYoutubeId(raw?: string): string {
  const u = String(raw || '').trim();
  if (!u) return '';
  if (/^[a-zA-Z0-9_-]{11}$/.test(u)) return u;
  const shortMatch = u.match(/youtu\.be\/([a-zA-Z0-9_-]{11})/);
  if (shortMatch) return shortMatch[1];
  const vMatch = u.match(/[?&]v=([a-zA-Z0-9_-]{11})/);
  if (vMatch) return vMatch[1];
  const pathMatch = u.match(/\/(?:embed|live|shorts)\/([a-zA-Z0-9_-]{11})/);
  if (pathMatch) return pathMatch[1];
  return '';
}

interface NormalizedBatch {
  id: string;
  title: string;
  thumbnail: string;
  category?: string;
  tag?: string;
}

function normalizeCourseObject(rawItem: Record<string, unknown>, defaultTag?: string): NormalizedBatch | null {
  const item =
    rawItem.course && typeof rawItem.course === 'object'
      ? (rawItem.course as Record<string, unknown>)
      : rawItem;
  const id = String(item.id || item._id || item.courseId || item.course_id || '').trim();
  if (!id) return null;
  const title = String(item.title || item.name || item.courseName || item.course_name || `Batch ${id}`).trim();
  const rawThumb = String(item.bannerWebsite || item.banner || item.thumbnail || item.image || '').trim();
  const tag = item.isLive ? 'Live' : item.isRecorded ? 'Recorded' : item.isFree ? 'Free' : defaultTag;
  return {
    id,
    title,
    thumbnail: wrapImgProxy(rawThumb),
    ...(tag ? { tag } : {})
  };
}

function extractMyCourses(raw: unknown): NormalizedBatch[] {
  const seen = new Set<string>();
  const out: NormalizedBatch[] = [];

  const pushList = (arr: unknown, defaultTag?: string) => {
    if (!Array.isArray(arr)) return;
    for (const rawItem of arr) {
      if (!rawItem || typeof rawItem !== 'object') continue;
      const norm = normalizeCourseObject(rawItem as Record<string, unknown>, defaultTag);
      if (!norm || seen.has(norm.id)) continue;
      seen.add(norm.id);
      out.push(norm);
    }
  };

  const inspectContainer = (obj: Record<string, unknown>) => {
    pushList(obj.liveCourses, 'Live');
    pushList(obj.recordedCourses, 'Recorded');
    pushList(obj.freeCourses, 'Free');
    pushList(obj.comboCourses, 'Combo');
    pushList(obj.folderCourses, 'Course');
    pushList(obj.activeCourses);
    pushList(obj.upcomingCourses, 'Upcoming');
    pushList(obj.expiredCourses);
    pushList(obj.courses);
    pushList(obj.batches);
    pushList(obj.my_courses);
  };

  if (Array.isArray(raw)) {
    for (const el of raw) {
      if (!el || typeof el !== 'object') continue;
      const obj = el as Record<string, unknown>;
      if (
        obj.liveCourses ||
        obj.recordedCourses ||
        obj.freeCourses ||
        obj.comboCourses ||
        obj.folderCourses ||
        obj.activeCourses ||
        obj.courses ||
        obj.batches ||
        obj.my_courses
      ) {
        inspectContainer(obj);
      } else {
        const norm = normalizeCourseObject(obj);
        if (norm && !seen.has(norm.id)) {
          seen.add(norm.id);
          out.push(norm);
        }
      }
    }
    return out;
  }

  if (raw && typeof raw === 'object') {
    const obj = raw as Record<string, unknown>;
    if (Array.isArray(obj.data)) {
      return extractMyCourses(obj.data);
    }
    const container = (obj.data && typeof obj.data === 'object' ? obj.data : obj) as Record<string, unknown>;
    inspectContainer(container);
  }

  return out;
}

function createUserSession(params: {
  userData: Record<string, unknown>;
  loginId: string;
}): SessionRecord | null {
  const { userData, loginId } = params;
  const token = String(
    userData.token || userData.accessToken || userData.access_token || ''
  ).trim();
  if (!token) return null;

  const jwtPayload = decodeJwtPayload(token);
  const userId = String(
    userData.user_id ||
      userData.userId ||
      userData._id ||
      userData.id ||
      jwtPayload?.user_id ||
      jwtPayload?.userId ||
      jwtPayload?._id ||
      jwtPayload?.id ||
      jwtPayload?.sub ||
      loginId
  ).trim();

  const firstName = String(
    userData.first_name ||
      userData.firstName ||
      userData.name ||
      userData.fullName ||
      loginId
  ).trim();

  // Purge older superseded sessions for the same Vidyagram account (single active web session)
  for (const [oldSid, oldSess] of Object.entries(userStore.sessions)) {
    if (oldSess.userId === userId) {
      delete userStore.sessions[oldSid];
      myCoursesCache.delete(oldSid);
    }
  }
  clearUserCaches(userId);

  const sessionId = crypto.randomUUID();
  const nowIso = new Date().toISOString();
  const enrolledIds = userStore.enrolledByUser[userId] || [];

  const session: SessionRecord = {
    sessionId,
    userId,
    loginId,
    firstName,
    token,
    enrolledIds,
    createdAt: nowIso
  };
  userStore.sessions[sessionId] = session;
  saveUserStore();
  return session;
}

const classMetaCache = new Map<string, { title: string; ytUrl: string; directUrl: string; pdfUrl: string }>();

// API: Connection status
app.get('/api/auth/status', (_req: Request, res: Response) => {
  return res.json({ connectedTo: VIDYAGRAM_SITE_URL });
});

// API: Vidyagram ID & Password login via https://backend.vidyagramar.com/api/users/login
// Password is NEVER stored or logged.
app.post('/api/auth/login', async (req: Request, res: Response) => {
  const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
  const rawLoginId = String(body.loginId || body.email || body.mobile || body.userId || '').trim();
  const password = String(body.password || '');

  if (!rawLoginId || !password) {
    return res.status(400).json({ success: false, msg: 'Vidyagram ID and password are required.' });
  }

  // Normalize 10-digit Indian phone numbers cleanly (matching vidyagram.online client)
  const digitsOnly = rawLoginId.replace(/\D+/g, '');
  const normalizedId = !rawLoginId.includes('@') && digitsOnly.length === 10
    ? digitsOnly
    : rawLoginId.includes('@')
    ? rawLoginId.toLowerCase()
    : rawLoginId;

  try {
    const upstream = await fetchWith503Retry(
      `${VIDYAGRAM_API_BASE}/users/login`,
      {
        method: 'POST',
        headers: {
          ...UPSTREAM_HEADERS,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          email: normalizedId,
          password,
          logged_in_via: 'web',
          customer_id: VIDYAGRAM_CUSTOMER_ID
        })
      },
      { timeoutMs: 12000, maxRetries: 3, label: 'vidyagram/login', logTextBody: false }
    );

    if (upstream.status === 503) {
      const retryAfter = upstream.headers.get('retry-after');
      if (retryAfter) res.setHeader('Retry-After', retryAfter);
      return res.status(503).json({
        success: false,
        msg: 'Vidyagram server returned 503 (Service Temporarily Unavailable). Please wait a moment and try again.'
      });
    }

    const json = (await upstream.json().catch(() => null)) as {
      state?: number;
      msg?: string;
      message?: string;
      error?: string;
      data?: Record<string, unknown> | null;
    } | null;

    if (!json) {
      return res.status(502).json({
        success: false,
        msg: `Vidyagram returned an unexpected response (${upstream.status}).`
      });
    }

    const innerData = (json.data && typeof json.data === 'object' ? json.data : null) as Record<string, unknown> | null;

    // Handle 2FA OTP challenge if account requires OTP after password
    if (innerData?.requiresOtp && innerData?.preAuthToken) {
      return res.status(200).json({
        success: false,
        requiresOtp: true,
        preAuthToken: String(innerData.preAuthToken),
        msg: json.msg || 'Enter the 4-digit OTP sent to your registered mobile.'
      });
    }

    const stateNum = Number(json.state ?? upstream.status);
    if (!upstream.ok || stateNum !== 200 || !innerData) {
      return res.status(upstream.status === 401 || stateNum === 401 ? 401 : 400).json({
        success: false,
        msg: json.msg || json.message || json.error || 'Invalid Vidyagram ID or password.'
      });
    }

    const session = createUserSession({ userData: innerData, loginId: normalizedId });
    if (!session) {
      return res.status(502).json({
        success: false,
        msg: 'Vidyagram login succeeded but no auth token was returned.'
      });
    }

    return res.json({
      success: true,
      session: {
        sessionId: session.sessionId,
        userId: session.userId,
        loginId: session.loginId,
        firstName: session.firstName,
        syncedAt: session.createdAt
      },
      enrolledIds: session.enrolledIds
    });
  } catch (err: unknown) {
    const error = err as Error;
    return res.status(502).json({
      success: false,
      msg: error.message || 'Could not reach Vidyagram login server.'
    });
  }
});

// API: Complete 2FA OTP if Vidyagram requested it after password login
app.post('/api/auth/verify_otp', async (req: Request, res: Response) => {
  const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
  const otp = String(body.otp || '').trim();
  const preAuthToken = String(body.preAuthToken || '').trim();
  const loginId = String(body.loginId || '').trim();

  if (!otp || !preAuthToken) {
    return res.status(400).json({ success: false, msg: 'OTP and pre-auth token are required.' });
  }

  try {
    const upstream = await fetchWith503Retry(
      `${VIDYAGRAM_API_BASE}/users/verify-login-otp`,
      {
        method: 'POST',
        headers: {
          ...UPSTREAM_HEADERS,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ otp, preAuthToken })
      },
      { timeoutMs: 12000, maxRetries: 3, label: 'vidyagram/verify_otp', logTextBody: false }
    );

    if (upstream.status === 503) {
      return res.status(503).json({
        success: false,
        msg: 'Vidyagram server returned 503 (Service Temporarily Unavailable). Please try again in a moment.'
      });
    }

    const json = (await upstream.json().catch(() => null)) as {
      state?: number;
      msg?: string;
      data?: Record<string, unknown> | null;
    } | null;

    if (!upstream.ok || !json?.data) {
      return res.status(401).json({
        success: false,
        msg: json?.msg || 'Wrong OTP. Please try again.'
      });
    }

    const session = createUserSession({ userData: json.data, loginId: loginId || 'Vidyagram User' });
    if (!session) {
      return res.status(502).json({ success: false, msg: 'OTP verified but no auth token was returned.' });
    }

    return res.json({
      success: true,
      session: {
        sessionId: session.sessionId,
        userId: session.userId,
        loginId: session.loginId,
        firstName: session.firstName,
        syncedAt: session.createdAt
      },
      enrolledIds: session.enrolledIds
    });
  } catch (err: unknown) {
    const error = err as Error;
    return res.status(502).json({ success: false, msg: error.message || 'Failed to verify OTP.' });
  }
});

// API: Keep user logged in across reloads until explicit Logout or upstream session termination
app.get('/api/auth/session', async (req: Request, res: Response) => {
  const session = resolveSessionFromReq(req);
  if (!session) {
    return res.status(401).json({ success: false, authenticated: false, sessionExpired: true });
  }

  const valid = await refreshSessionTokenIfNeeded(session);
  if (!valid) {
    return res.status(401).json({
      success: false,
      authenticated: false,
      sessionExpired: true,
      msg: 'Your Vidyagram session has expired or been terminated. Please sign in again.'
    });
  }

  // Verify live session validity against Vidyagram and prime myCoursesCache
  try {
    const checkRes = await fetchVidyagramWith401Retry(
      session,
      `${VIDYAGRAM_API_BASE}/courses/my-courses`,
      (headers) => ({
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ userId: session.userId })
      }),
      { timeoutMs: 10000, maxRetries: 1, label: 'vidyagram/session_check', logTextBody: false }
    );
    const checkJson = await checkRes.json().catch(() => null);
    if (isUpstreamUnauthorized(checkRes.status, checkJson as { state?: unknown; msg?: string; message?: string } | null)) {
      invalidateSession(session);
      const msg =
        (checkJson as { msg?: string; message?: string } | null)?.msg ||
        (checkJson as { msg?: string; message?: string } | null)?.message ||
        'Session has been terminated. Please login again.';
      return res.status(401).json({
        success: false,
        authenticated: false,
        sessionExpired: true,
        msg
      });
    }
    if (checkRes.ok && checkJson) {
      const batches = extractMyCourses(checkJson);
      myCoursesCache.set(session.sessionId, { batches, fetchedAt: Date.now() });
    }
  } catch {
    // Transient network error — keep session alive so user isn't kicked out unnecessarily
  }

  return res.json({
    success: true,
    authenticated: true,
    session: {
      sessionId: session.sessionId,
      userId: session.userId,
      loginId: session.loginId,
      firstName: session.firstName,
      syncedAt: session.createdAt
    },
    enrolledIds: userStore.enrolledByUser[session.userId] || session.enrolledIds || []
  });
});

// API: Logout
app.post('/api/auth/logout', async (req: Request, res: Response) => {
  const session = resolveSessionFromReq(req);
  if (session) {
    if (session.token) {
      fetchWithTimeout(
        `${VIDYAGRAM_API_BASE}/users/logout`,
        { method: 'POST', headers: buildAuthHeaders(session) },
        5000
      ).catch(() => {});
    }
    invalidateSession(session);
  }
  return res.json({ success: true });
});

// API: Save user's own bookmarked batch IDs
app.all('/api/user/sync', (req: Request, res: Response) => {
  const session = resolveSessionFromReq(req);
  if (!session) {
    return res.status(401).json({ success: false, msg: 'Login required.' });
  }

  if (req.method === 'POST') {
    const incoming = Array.isArray(req.body?.enrolledIds)
      ? (req.body.enrolledIds as Array<string | number>).map((x) => String(x).trim()).filter(Boolean)
      : [];
    const next = Array.from(new Set(incoming));
    session.enrolledIds = next;
    userStore.enrolledByUser[session.userId] = next;
    saveUserStore();
  }

  return res.json({
    success: true,
    enrolledIds: userStore.enrolledByUser[session.userId] || session.enrolledIds || []
  });
});

// API: Logged-in user's own batches ONLY via POST /api/courses/my-courses
app.get('/api/batches', async (req: Request, res: Response) => {
  const session = resolveSessionFromReq(req);
  if (!session) {
    return res.status(401).json({ sessionExpired: true, error: 'Please sign in with your Vidyagram ID and password first.' });
  }

  const valid = await refreshSessionTokenIfNeeded(session);
  if (!valid) {
    return res.status(401).json({ sessionExpired: true, error: 'Your Vidyagram session expired. Please sign in again.' });
  }

  const forceRefresh = req.query.force === '1';
  const cached = myCoursesCache.get(session.sessionId);
  if (!forceRefresh && cached && Date.now() - cached.fetchedAt < 15_000) {
    return res.json({ new: cached.batches, total: cached.batches.length });
  }

  try {
    const upstream = await fetchVidyagramWith401Retry(
      session,
      `${VIDYAGRAM_API_BASE}/courses/my-courses`,
      (headers) => ({
        method: 'POST',
        headers: {
          ...headers,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ userId: session.userId })
      }),
      { timeoutMs: 12000, maxRetries: 3, label: 'vidyagram/my-courses', logTextBody: false }
    );

    if (upstream.status === 503) {
      const retryAfter = upstream.headers.get('retry-after');
      if (retryAfter) res.setHeader('Retry-After', retryAfter);
      return res.status(503).json({
        error: 'Vidyagram server returned 503 (Service Temporarily Unavailable). Please wait a moment and try again.'
      });
    }

    const json = await upstream.json().catch(() => null);
    if (isUpstreamUnauthorized(upstream.status, json as { state?: unknown; msg?: string; message?: string } | null)) {
      invalidateSession(session);
      const errMsg =
        (json as { msg?: string; message?: string } | null)?.msg ||
        (json as { msg?: string; message?: string } | null)?.message ||
        'Session has been terminated. Please login again.';
      return res.status(401).json({ sessionExpired: true, error: errMsg });
    }

    if (!upstream.ok || !json) {
      const errMsg =
        (json as { msg?: string; message?: string; error?: string } | null)?.msg ||
        (json as { msg?: string; message?: string; error?: string } | null)?.message ||
        `Vidyagram returned status ${upstream.status}`;
      return res.status(502).json({ error: errMsg });
    }

    const batches = extractMyCourses(json);
    myCoursesCache.set(session.sessionId, { batches, fetchedAt: Date.now() });
    return res.json({ new: batches, total: batches.length });
  } catch (err: unknown) {
    const error = err as Error;
    return res.status(502).json({ error: error.message || 'Failed to load your Vidyagram batches.' });
  }
});

interface VidyagramClassObj {
  _id?: string;
  id?: string;
  classId?: string;
  courseClassId?: string;
  course?: string;
  courseId?: string;
  title?: string;
  className?: string;
  teacherName?: string;
  facultyName?: string;
  duration?: number;
  image?: string;
  thumbnail?: string;
  class_link?: string;
  link?: string;
  videoUrl?: string;
  streamUrl?: string;
  isYoutubeRedirect?: boolean;
  is_aws_video?: boolean;
  streamStatus?: string;
  hasPlayback?: boolean;
  startDate?: string;
  addedAt?: string;
  classCreatedAt?: string;
  classPdf?: Array<{ id?: string; _id?: string; pdfId?: string; title?: string; fileName?: string; name?: string; asset?: { sizeBytes?: number } }>;
}

function normalizeVidyagramClass(cls: VidyagramClassObj, fallbackCourseId: string, parentId: string) {
  const videoId = String(cls.classId || cls._id || cls.id || cls.courseClassId || '').trim();
  if (!videoId) return null;

  const clsCourseId = String(cls.course || cls.courseId || fallbackCourseId).trim();
  const rawLink = String(cls.class_link || cls.link || cls.videoUrl || cls.streamUrl || '').trim();
  const isBareYtId = /^[a-zA-Z0-9_-]{11}$/.test(rawLink) && !cls.hasPlayback && !cls.is_aws_video;
  const isYt = Boolean(cls.isYoutubeRedirect) || /youtube\.com|youtu\.be/i.test(rawLink) || isBareYtId;
  const isDirectHttp = /^https?:\/\//i.test(rawLink) && !isYt;
  const clsTitle = String(cls.title || cls.className || 'Untitled Lecture').trim();

  const attachedPdfs = (Array.isArray(cls.classPdf) ? cls.classPdf : [])
    .map((p) => {
      const pdfId = String(p.id || p.pdfId || p._id || '').trim();
      if (!pdfId) return null;
      const pdfTitle = String(p.title || p.fileName || p.name || 'Class Notes').trim();
      const pdfLink = `${VIDYAGRAM_API_BASE}/classes/${encodeURIComponent(videoId)}/pdfs/${encodeURIComponent(pdfId)}/access`;
      return { id: pdfId, title: pdfTitle, pdf_link: pdfLink, sizeBytes: p.asset?.sizeBytes || 0 };
    })
    .filter((x): x is NonNullable<typeof x> => x !== null);

  const firstPdfUrl = attachedPdfs[0]?.pdf_link || '';
  classMetaCache.set(`${clsCourseId}_${videoId}`, {
    title: clsTitle,
    ytUrl: isYt ? rawLink : '',
    directUrl: isDirectHttp ? rawLink : '',
    pdfUrl: firstPdfUrl
  });

  const streamStatus = String(cls.streamStatus || '').toLowerCase();
  const isUpcoming = streamStatus === 'upcoming' || (cls.hasPlayback === false && !isYt && !isDirectHttp && !rawLink);
  const isLiveNow = !isUpcoming && streamStatus === 'live';

  return {
    id: videoId,
    course_id: clsCourseId,
    parent_id: parentId,
    Title: clsTitle,
    title: clsTitle,
    material_type: 'VIDEO',
    type: 'VIDEO',
    thumbnail: wrapImgProxy(cls.image || cls.thumbnail),
    duration: '',
    duration_in_secs: String(cls.duration || 0),
    event_date: cls.startDate || cls.addedAt || cls.classCreatedAt || '',
    teacherName: cls.teacherName || cls.facultyName || '',
    pdf_link: firstPdfUrl,
    class_pdfs: attachedPdfs,
    live_status: isLiveNow ? 1 : isUpcoming ? 2 : 0
  };
}

interface VidyagramTopicObj {
  topicId?: string;
  _id?: string;
  id?: string;
  topicName?: string;
  title?: string;
  totalClasses?: number;
  pdfCount?: number;
  topicImage?: string;
  image?: string;
  sections?: Array<{
    _id?: string;
    id?: string;
    sectionName?: string;
    sectionImage?: string;
    image?: string;
    classCount?: number;
  }>;
}

async function fetchTopicAndSectionContents(
  courseId: string,
  parentId: string,
  session: SessionRecord
): Promise<{ items: unknown[]; errorStatus?: number; errorMsg?: string }> {
  const items: unknown[] = [];

  if (parentId.startsWith('topic:')) {
    const topicId = parentId.slice('topic:'.length).trim();
    const [classesRes, pdfsRes] = await Promise.all([
      fetchVidyagramWith401Retry(
        session,
        `${VIDYAGRAM_API_BASE}/topics/${encodeURIComponent(topicId)}/classes?courseId=${encodeURIComponent(courseId)}&userId=${encodeURIComponent(session.userId)}`,
        (headers) => ({ headers }),
        { timeoutMs: 12000, maxRetries: 2, label: 'vidyagram/topic_classes', logTextBody: false }
      ),
      fetchWithTimeout(
        `${VIDYAGRAM_API_BASE}/courses/${encodeURIComponent(courseId)}/pdfs?groupBy=topic`,
        { headers: buildAuthHeaders(session) },
        10000
      ).catch(() => null)
    ]);

    if (classesRes.status === 503) {
      return {
        items: [],
        errorStatus: 503,
        errorMsg: 'Vidyagram server returned 503 (Service Temporarily Unavailable). Please try again in a moment.'
      };
    }

    const classesJson = (await classesRes.json().catch(() => null)) as {
      state?: number;
      msg?: string;
      message?: string;
      data?: VidyagramClassObj[] | { classes?: VidyagramClassObj[]; pdfs?: Array<Record<string, unknown>> };
      classes?: VidyagramClassObj[];
    } | null;

    if (isUpstreamUnauthorized(classesRes.status, classesJson)) {
      invalidateSession(session);
      return {
        items: [],
        errorStatus: 401,
        errorMsg: classesJson?.msg || classesJson?.message || 'Session has been terminated. Please login again.'
      };
    }

    const rawClasses: VidyagramClassObj[] = Array.isArray(classesJson?.data)
      ? classesJson.data
      : Array.isArray((classesJson?.data as { classes?: VidyagramClassObj[] } | undefined)?.classes)
      ? ((classesJson?.data as { classes?: VidyagramClassObj[] }).classes || [])
      : Array.isArray(classesJson?.classes)
      ? classesJson.classes
      : [];

    for (const cls of rawClasses) {
      const normalized = normalizeVidyagramClass(cls, courseId, parentId);
      if (normalized) items.push(normalized);
    }

    if (pdfsRes && pdfsRes.ok) {
      const pdfsJson = (await pdfsRes.json().catch(() => null)) as {
        data?: { topics?: Array<{ topicId?: string; _id?: string; pdfs?: Array<Record<string, unknown>> }> };
      } | null;
      const topics = pdfsJson?.data?.topics || [];
      const matchedTopic = topics.find((t) => String(t.topicId || t._id || '') === topicId);
      for (const pdf of matchedTopic?.pdfs || []) {
        const pdfId = String(pdf.id || pdf.pdfId || pdf._id || '').trim();
        if (!pdfId) continue;
        const pdfTitle = String(pdf.title || pdf.fileName || pdf.name || 'PDF Document').trim();
        items.push({
          id: pdfId,
          course_id: String(pdf.course || courseId),
          parent_id: parentId,
          Title: pdfTitle,
          title: pdfTitle,
          material_type: 'PDF',
          type: 'PDF',
          pdf_link: `${VIDYAGRAM_API_BASE}/courses/${encodeURIComponent(courseId)}/pdfs/${encodeURIComponent(pdfId)}/access`,
          event_date: String(pdf.createdAt || pdf.updatedAt || ''),
          teacherName: String(pdf.teacherName || '')
        });
      }
    }

    return { items };
  }

  // Root or section:<sectionId> -> load topic-and-section
  const [tsRes, pdfsRes] = await Promise.all([
    fetchVidyagramWith401Retry(
      session,
      `${VIDYAGRAM_API_BASE}/topic-and-section?courseId=${encodeURIComponent(courseId)}&userId=${encodeURIComponent(session.userId)}`,
      (headers) => ({ headers }),
      { timeoutMs: 12000, maxRetries: 2, label: 'vidyagram/topic_section', logTextBody: false }
    ),
    parentId === '-1'
      ? fetchWithTimeout(
          `${VIDYAGRAM_API_BASE}/courses/${encodeURIComponent(courseId)}/pdfs?groupBy=topic`,
          { headers: buildAuthHeaders(session) },
          10000
        ).catch(() => null)
      : Promise.resolve(null)
  ]);

  if (tsRes.status === 503) {
    return {
      items: [],
      errorStatus: 503,
      errorMsg: 'Vidyagram server returned 503 (Service Temporarily Unavailable). Please try again in a moment.'
    };
  }

  const tsJson = (await tsRes.json().catch(() => null)) as {
    state?: number;
    msg?: string;
    message?: string;
    data?: { topics?: VidyagramTopicObj[] };
    topics?: VidyagramTopicObj[];
  } | null;

  if (isUpstreamUnauthorized(tsRes.status, tsJson)) {
    invalidateSession(session);
    return {
      items: [],
      errorStatus: 401,
      errorMsg: tsJson?.msg || tsJson?.message || 'Session has been terminated. Please login again.'
    };
  }

  const topics: VidyagramTopicObj[] = tsJson?.data?.topics || tsJson?.topics || [];

  if (parentId.startsWith('section:')) {
    const targetSecId = parentId.slice('section:'.length).trim();
    for (const topic of topics) {
      const hasSection = (topic.sections || []).some((s) => String(s._id || s.id || '') === targetSecId);
      if (!hasSection) continue;
      const tId = String(topic.topicId || topic._id || topic.id || '').trim();
      if (!tId) continue;
      items.push({
        id: `topic:${tId}`,
        course_id: courseId,
        parent_id: parentId,
        Title: String(topic.topicName || topic.title || 'Subject'),
        title: String(topic.topicName || topic.title || 'Subject'),
        material_type: 'FOLDER',
        type: 'FOLDER',
        thumbnail: wrapImgProxy(topic.topicImage || topic.image),
        videos_count: topic.totalClasses ?? 0,
        files_count: topic.pdfCount ?? 0
      });
    }
    return { items };
  }

  // Root (-1): group by sections if present, plus direct topics
  const sectionMap = new Map<string, { id: string; name: string; image: string; videos: number; pdfs: number }>();
  const directTopics: VidyagramTopicObj[] = [];

  for (const topic of topics) {
    const secs = Array.isArray(topic.sections) ? topic.sections.filter((s) => s && (s._id || s.id) && s.sectionName) : [];
    if (secs.length > 0) {
      for (const sec of secs) {
        const sId = String(sec._id || sec.id || '').trim();
        if (!sId) continue;
        const existing = sectionMap.get(sId);
        if (!existing) {
          sectionMap.set(sId, {
            id: sId,
            name: String(sec.sectionName || 'Section'),
            image: String(sec.sectionImage || sec.image || ''),
            videos: Number(sec.classCount ?? topic.totalClasses ?? 0),
            pdfs: Number(topic.pdfCount ?? 0)
          });
        } else {
          existing.videos += Number(topic.totalClasses ?? 0);
          existing.pdfs += Number(topic.pdfCount ?? 0);
        }
      }
    } else {
      directTopics.push(topic);
    }
  }

  for (const sec of sectionMap.values()) {
    items.push({
      id: `section:${sec.id}`,
      course_id: courseId,
      parent_id: parentId,
      Title: sec.name,
      title: sec.name,
      material_type: 'FOLDER',
      type: 'FOLDER',
      thumbnail: wrapImgProxy(sec.image),
      videos_count: sec.videos,
      files_count: sec.pdfs
    });
  }

  for (const topic of directTopics) {
    const tId = String(topic.topicId || topic._id || topic.id || '').trim();
    if (!tId) continue;
    items.push({
      id: `topic:${tId}`,
      course_id: courseId,
      parent_id: parentId,
      Title: String(topic.topicName || topic.title || 'Subject'),
      title: String(topic.topicName || topic.title || 'Subject'),
      material_type: 'FOLDER',
      type: 'FOLDER',
      thumbnail: wrapImgProxy(topic.topicImage || topic.image),
      videos_count: topic.totalClasses ?? 0,
      files_count: topic.pdfCount ?? 0
    });
  }

  if (pdfsRes && pdfsRes.ok) {
    const pdfsJson = (await pdfsRes.json().catch(() => null)) as {
      data?: { topics?: Array<{ topicName?: string; pdfs?: Array<Record<string, unknown>> }> };
    } | null;
    if (items.length === 0) {
      for (const topicGrp of pdfsJson?.data?.topics || []) {
        for (const pdf of topicGrp.pdfs || []) {
          const pdfId = String(pdf.id || pdf.pdfId || pdf._id || '').trim();
          if (!pdfId) continue;
          const pdfTitle = String(pdf.title || pdf.fileName || pdf.name || 'PDF Document').trim();
          items.push({
            id: pdfId,
            course_id: String(pdf.course || courseId),
            parent_id: parentId,
            Title: pdfTitle,
            title: pdfTitle,
            material_type: 'PDF',
            type: 'PDF',
            pdf_link: `${VIDYAGRAM_API_BASE}/courses/${encodeURIComponent(courseId)}/pdfs/${encodeURIComponent(pdfId)}/access`,
            event_date: String(pdf.createdAt || pdf.updatedAt || ''),
            teacherName: String(pdf.teacherName || '')
          });
        }
      }
    }
  }

  return { items };
}

// API: Folder / Subjects / Lectures inside a batch (supports both folder-view and topic-and-section courses)
app.get(['/api/folder_contents', '/get/folder_contentsv3'], async (req: Request, res: Response) => {
  const session = resolveSessionFromReq(req);
  if (!session) {
    return res.status(401).json({ status: 401, sessionExpired: true, error: 'Please sign in with your Vidyagram ID and password first.' });
  }

  const valid = await refreshSessionTokenIfNeeded(session);
  if (!valid) {
    return res.status(401).json({ status: 401, sessionExpired: true, error: 'Session expired. Please sign in again.' });
  }

  const courseId = String(req.query.course_id || req.query.id || '').trim();
  const parentId = String(req.query.parent_id || '-1').trim();
  const rawPathParam = req.query.path ? String(req.query.path) : '';

  if (!courseId) {
    return res.status(400).json({ status: 400, error: 'course_id is required' });
  }

  try {
    // Handle topic-and-section navigation directly
    if (parentId.startsWith('section:') || parentId.startsWith('topic:')) {
      const topicResult = await fetchTopicAndSectionContents(courseId, parentId, session);
      if (topicResult.errorStatus) {
        return res.status(topicResult.errorStatus).json({
          status: topicResult.errorStatus,
          ...(topicResult.errorStatus === 401 ? { sessionExpired: true } : {}),
          error: topicResult.errorMsg
        });
      }
      return res.json({ status: 200, message: 'Success', data: topicResult.items, path: [] });
    }

    let pathArray: string[] = [];
    if (rawPathParam) {
      try {
        const p = JSON.parse(rawPathParam);
        if (Array.isArray(p)) pathArray = p.map(String);
      } catch {
        pathArray = [rawPathParam];
      }
    } else if (parentId && parentId !== '-1') {
      if (parentId.startsWith('[')) {
        try {
          const p = JSON.parse(parentId);
          if (Array.isArray(p)) pathArray = p.map(String);
        } catch {
          pathArray = [parentId];
        }
      } else {
        pathArray = [parentId];
      }
    }

    const query = new URLSearchParams({ userId: session.userId });
    if (pathArray.length > 0) {
      query.set('path', JSON.stringify(pathArray));
    }

    const upstream = await fetchVidyagramWith401Retry(
      session,
      `${VIDYAGRAM_API_BASE}/courses/${encodeURIComponent(courseId)}/folder?${query.toString()}`,
      (headers) => ({ headers }),
      { timeoutMs: 12000, maxRetries: 3, label: 'vidyagram/folder', logTextBody: false }
    );

    if (upstream.status === 503) {
      const retryAfter = upstream.headers.get('retry-after');
      if (retryAfter) res.setHeader('Retry-After', retryAfter);
      return res.status(503).json({
        status: 503,
        error: 'Vidyagram server returned 503 (Service Temporarily Unavailable). Please wait a moment and try again.'
      });
    }

    const json = (await upstream.json().catch(() => null)) as {
      state?: number;
      msg?: string;
      message?: string;
      data?: {
        path?: string[];
        folders?: Array<{ name?: string; videos?: number; pdfs?: number; position?: number; image?: string }>;
        classes?: VidyagramClassObj[];
        pdfs?: Array<{ id?: string; _id?: string; pdfId?: string; course?: string; title?: string; fileName?: string; name?: string; teacherName?: string; createdAt?: string; updatedAt?: string; asset?: { sizeBytes?: number } }>;
      };
    } | null;

    if (isUpstreamUnauthorized(upstream.status, json)) {
      invalidateSession(session);
      return res.status(401).json({
        status: 401,
        sessionExpired: true,
        error: json?.msg || json?.message || 'Session has been terminated. Please login again.'
      });
    }

    const stateNum = Number(json?.state ?? upstream.status);
    if (!json || !upstream.ok || (json.state && stateNum !== 200)) {
      if (parentId === '-1' && (stateNum === 404 || stateNum === 400)) {
        const topicResult = await fetchTopicAndSectionContents(courseId, '-1', session);
        if (topicResult.errorStatus === 401) {
          return res.status(401).json({ status: 401, sessionExpired: true, error: topicResult.errorMsg });
        }
        if (!topicResult.errorStatus && topicResult.items.length > 0) {
          return res.json({ status: 200, message: 'Success', data: topicResult.items, path: [] });
        }
      }
      if (stateNum === 404) {
        return res.json({ status: 200, message: 'Success', data: [], path: pathArray });
      }
      return res.status(stateNum === 403 ? 403 : 502).json({
        status: stateNum,
        error: json?.msg || `Vidyagram returned status ${stateNum}`
      });
    }

    const folderData = json.data || {};
    const currentPath = Array.isArray(folderData.path) ? folderData.path : pathArray;
    const items: unknown[] = [];

    const folders = [...(folderData.folders || [])].sort((a, b) => (a.position ?? 9999) - (b.position ?? 9999));
    for (const folder of folders) {
      if (!folder.name) continue;
      const nextPath = [...currentPath, folder.name];
      items.push({
        id: JSON.stringify(nextPath),
        course_id: courseId,
        parent_id: parentId,
        Title: folder.name,
        title: folder.name,
        material_type: 'FOLDER',
        type: 'FOLDER',
        thumbnail: wrapImgProxy(folder.image),
        videos_count: folder.videos ?? 0,
        files_count: folder.pdfs ?? 0
      });
    }

    for (const cls of folderData.classes || []) {
      const normalized = normalizeVidyagramClass(cls, courseId, parentId);
      if (normalized) items.push(normalized);
    }

    for (const pdf of folderData.pdfs || []) {
      const pdfId = String(pdf.id || pdf.pdfId || pdf._id || '').trim();
      if (!pdfId) continue;

      const pdfCourseId = String(pdf.course || courseId).trim();
      const pdfTitle = String(pdf.title || pdf.fileName || pdf.name || 'PDF Document').trim();
      const pdfLink = `${VIDYAGRAM_API_BASE}/courses/${encodeURIComponent(pdfCourseId)}/pdfs/${encodeURIComponent(pdfId)}/access`;

      items.push({
        id: pdfId,
        course_id: pdfCourseId,
        parent_id: parentId,
        Title: pdfTitle,
        title: pdfTitle,
        material_type: 'PDF',
        type: 'PDF',
        pdf_link: pdfLink,
        event_date: pdf.createdAt || pdf.updatedAt || '',
        teacherName: pdf.teacherName || '',
        sizeBytes: pdf.asset?.sizeBytes || 0
      });
    }

    // Fallback: if root /folder was empty, check topic-and-section layout
    if (parentId === '-1' && items.length === 0) {
      const topicResult = await fetchTopicAndSectionContents(courseId, '-1', session);
      if (!topicResult.errorStatus && topicResult.items.length > 0) {
        return res.json({ status: 200, message: 'Success', data: topicResult.items, path: [] });
      }
    }

    return res.json({ status: 200, message: 'Success', data: items, path: currentPath });
  } catch (err: unknown) {
    const error = err as Error;
    return res.status(502).json({ status: 502, error: error.message || 'Failed to load folder contents.' });
  }
});

// API: Live / Recent classes & Tests inside a batch
app.get('/api/course_extras', async (req: Request, res: Response) => {
  const session = resolveSessionFromReq(req);
  if (!session) {
    return res.status(401).json({ live: [], recent: [], tests: [], sessionExpired: true, error: 'Login required.' });
  }

  const valid = await refreshSessionTokenIfNeeded(session);
  if (!valid) {
    return res.status(401).json({ live: [], recent: [], tests: [], sessionExpired: true, error: 'Session expired. Please sign in again.' });
  }

  const courseId = String(req.query.course_id || req.query.id || '').trim();
  if (!courseId) {
    return res.status(400).json({ live: [], recent: [], tests: [], error: 'course_id is required' });
  }

  try {
    const [todayRes, prevRes, testsRes] = await Promise.all([
      fetchWithTimeout(
        `${VIDYAGRAM_API_BASE}/courses/${encodeURIComponent(courseId)}/class-tabs`,
        {
          method: 'POST',
          headers: { ...buildAuthHeaders(session), 'Content-Type': 'application/json' },
          body: JSON.stringify({ tab: 'today', limit: 50 })
        },
        10000
      ).catch(() => null),
      fetchWithTimeout(
        `${VIDYAGRAM_API_BASE}/courses/${encodeURIComponent(courseId)}/class-tabs`,
        {
          method: 'POST',
          headers: { ...buildAuthHeaders(session), 'Content-Type': 'application/json' },
          body: JSON.stringify({ tab: 'previous', limit: 50 })
        },
        10000
      ).catch(() => null),
      fetchWithTimeout(
        `${VIDYAGRAM_API_BASE}/courses/${encodeURIComponent(courseId)}/tests?userId=${encodeURIComponent(session.userId)}`,
        { headers: buildAuthHeaders(session) },
        10000
      ).catch(() => null)
    ]);

    if (todayRes?.status === 401 || prevRes?.status === 401 || testsRes?.status === 401) {
      const refreshed = await tryRefreshSessionToken(session, true);
      if (!refreshed) {
        return res.status(401).json({
          live: [],
          recent: [],
          tests: [],
          sessionExpired: true,
          error: 'Session has been terminated. Please login again.'
        });
      }
    }

    const live: unknown[] = [];
    const recent: unknown[] = [];
    const seenVideoIds = new Set<string>();

    const collectClasses = (classes: VidyagramClassObj[], preferLive: boolean) => {
      for (const cls of classes) {
        const normalized = normalizeVidyagramClass(cls, courseId, '-1');
        if (!normalized || seenVideoIds.has(normalized.id)) continue;
        seenVideoIds.add(normalized.id);
        if (preferLive || normalized.live_status === 1 || normalized.live_status === 2) {
          live.push(normalized);
        } else {
          recent.push(normalized);
        }
      }
    };

    if (todayRes && todayRes.ok) {
      const tj = (await todayRes.json().catch(() => null)) as {
        data?: { classes?: VidyagramClassObj[] };
        classes?: VidyagramClassObj[];
      } | null;
      collectClasses(tj?.data?.classes || tj?.classes || [], true);
    }

    if (prevRes && prevRes.ok) {
      const pj = (await prevRes.json().catch(() => null)) as {
        data?: { classes?: VidyagramClassObj[] };
        classes?: VidyagramClassObj[];
      } | null;
      collectClasses(pj?.data?.classes || pj?.classes || [], false);
    }

    // Fallback to folder root classes if class-tabs yielded nothing
    if (live.length === 0 && recent.length === 0) {
      const folderRes = await fetchWithTimeout(
        `${VIDYAGRAM_API_BASE}/courses/${encodeURIComponent(courseId)}/folder?userId=${encodeURIComponent(session.userId)}`,
        { headers: buildAuthHeaders(session) },
        10000
      ).catch(() => null);
      if (folderRes && folderRes.ok) {
        const fj = (await folderRes.json().catch(() => null)) as {
          data?: { classes?: VidyagramClassObj[] };
        } | null;
        collectClasses(fj?.data?.classes || [], false);
      }
    }

    const tests: Array<{
      id: string;
      title: string;
      questions: number;
      marks: number;
      durationMins: number;
      classTitle?: string;
      classId?: string;
    }> = [];

    if (testsRes && testsRes.ok) {
      const testsJson = (await testsRes.json().catch(() => null)) as {
        data?: Array<Record<string, unknown>> | { series?: Array<Record<string, unknown>>; tests?: Array<Record<string, unknown>> };
      } | null;
      const rawTests = Array.isArray(testsJson?.data)
        ? testsJson.data
        : Array.isArray((testsJson?.data as { series?: Array<Record<string, unknown>> } | undefined)?.series)
        ? ((testsJson?.data as { series?: Array<Record<string, unknown>> }).series || [])
        : Array.isArray((testsJson?.data as { tests?: Array<Record<string, unknown>> } | undefined)?.tests)
        ? ((testsJson?.data as { tests?: Array<Record<string, unknown>> }).tests || [])
        : [];
      for (const t of rawTests) {
        const tid = String(t.seriesId || t.id || t._id || '').trim();
        if (!tid) continue;
        tests.push({
          id: tid,
          title: String(t.title || t.series_name || t.name || 'Practice Test'),
          questions: Number(t.totalQuestions || t.questions || t.questionCount || 0),
          marks: Number(t.totalMarks || t.marks || 0),
          durationMins: Number(t.duration || t.durationMins || t.time || 0),
          classTitle: t.classTitle ? String(t.classTitle) : undefined,
          classId: t.classId ? String(t.classId) : undefined
        });
      }
    }

    return res.json({ live, recent: recent.slice(0, 30), tests });
  } catch {
    return res.json({ live: [], recent: [], tests: [] });
  }
});

async function detectStreamType(streamUrl: string): Promise<'hls' | 'mp4'> {
  if (/\.m3u8(\?|#|$)/i.test(streamUrl)) return 'hls';
  if (/\.(mp4|webm|mkv|mov)(\?|#|$)/i.test(streamUrl)) return 'mp4';

  try {
    const probe = await fetchWithTimeout(
      streamUrl,
      {
        method: 'GET',
        headers: {
          'User-Agent': UPSTREAM_HEADERS['User-Agent'],
          Origin: VIDYAGRAM_SITE_URL,
          Referer: `${VIDYAGRAM_SITE_URL}/`,
          Range: 'bytes=0-255'
        }
      },
      5000
    );
    const ct = (probe.headers.get('content-type') || '').toLowerCase();
    if (ct.includes('mpegurl') || ct.includes('m3u8')) {
      try {
        await probe.body?.cancel();
      } catch {}
      return 'hls';
    }
    if (ct.startsWith('video/')) {
      try {
        await probe.body?.cancel();
      } catch {}
      return 'mp4';
    }
    const text = await probe.text().catch(() => '');
    if (text.trimStart().startsWith('#EXTM3U')) return 'hls';
  } catch {}
  return 'hls';
}

// API: Lecture playback stream resolution via GET /api/classes/:classId/playback
app.get(['/api/video_details', '/get/fetchVideoDetailsById'], async (req: Request, res: Response) => {
  const session = resolveSessionFromReq(req);
  if (!session) {
    return res.status(401).json({ success: false, sessionExpired: true, error: 'Please sign in with your Vidyagram ID and password first.' });
  }

  const valid = await refreshSessionTokenIfNeeded(session);
  if (!valid) {
    return res.status(401).json({ success: false, sessionExpired: true, error: 'Session expired. Please sign in again.' });
  }

  const courseId = String(req.query.course_id || '').trim();
  const videoId = String(req.query.video_id || '').trim();
  const forceRefresh = req.query.force === '1';
  if (!courseId || !videoId) {
    return res.status(400).json({ success: false, error: 'course_id and video_id are required' });
  }

  const meta = classMetaCache.get(`${courseId}_${videoId}`);
  if (meta?.ytUrl) {
    const ytId = extractYoutubeId(meta.ytUrl);
    if (ytId) {
      return res.json({
        success: true,
        video_id: videoId,
        course_id: courseId,
        title: meta.title || 'Lecture Video',
        stream_type: 'youtube',
        decoded_video_link: ytId,
        decoded_pdf_link: meta.pdfUrl || null
      });
    }
  }

  const playbackKey = `${session.userId}_${videoId}`;
  const cachedPlayback = !forceRefresh ? playbackCache.get(playbackKey) : undefined;
  if (cachedPlayback && cachedPlayback.expiresAtMs - 60_000 > Date.now()) {
    return res.json({
      success: true,
      video_id: videoId,
      course_id: courseId,
      title: meta?.title || cachedPlayback.title || 'Lecture Video',
      stream_type: cachedPlayback.streamType,
      decoded_video_link: cachedPlayback.streamUrl,
      file_link: cachedPlayback.streamUrl,
      qualities: [{ quality: 'Auto', url: cachedPlayback.streamUrl }],
      decoded_pdf_link: meta?.pdfUrl || null
    });
  }

  try {
    const upstream = await fetchVidyagramWith401Retry(
      session,
      `${VIDYAGRAM_API_BASE}/classes/${encodeURIComponent(videoId)}/playback`,
      (headers) => ({ headers }),
      { timeoutMs: 12000, maxRetries: 3, label: 'vidyagram/playback', logTextBody: false }
    );

    if (upstream.status === 503) {
      const retryAfter = upstream.headers.get('retry-after');
      if (retryAfter) res.setHeader('Retry-After', retryAfter);
      return res.status(503).json({
        success: false,
        error: 'Vidyagram lecture server returned 503 (Service Temporarily Unavailable). Please wait a moment and try again.'
      });
    }

    const j = (await upstream.json().catch(() => null)) as {
      state?: number;
      msg?: string;
      message?: string;
      url?: string;
      data?: { url?: string; expiresAt?: string; title?: string };
    } | null;

    if (isUpstreamUnauthorized(upstream.status, j)) {
      invalidateSession(session);
      return res.status(401).json({
        success: false,
        sessionExpired: true,
        error: j?.msg || j?.message || 'Session has been terminated. Please login again.'
      });
    }

    let streamUrl = String(j?.data?.url || j?.url || '').trim();

    if ((!upstream.ok || !streamUrl) && meta?.directUrl) {
      streamUrl = meta.directUrl;
    }

    if (!streamUrl) {
      if (!j) {
        return res.status(502).json({
          success: false,
          error: `Vidyagram playback server returned status ${upstream.status}.`
        });
      }
      const errStatus = upstream.status === 403 ? 403 : upstream.status === 404 ? 404 : 502;
      return res.status(errStatus).json({
        success: false,
        error: j.msg || j.message || `Vidyagram returned status ${j.state || upstream.status}`
      });
    }

    const ytId = /youtube\.com|youtu\.be/i.test(streamUrl) ? extractYoutubeId(streamUrl) : '';
    const title = meta?.title || j?.data?.title || 'Lecture Video';

    if (ytId) {
      return res.json({
        success: true,
        video_id: videoId,
        course_id: courseId,
        title,
        stream_type: 'youtube',
        decoded_video_link: ytId,
        decoded_pdf_link: meta?.pdfUrl || null
      });
    }

    const streamType = await detectStreamType(streamUrl);
    let expiresAtMs = Date.now() + 10 * 60 * 1000;
    if (j?.data?.expiresAt) {
      const parsedExp = Date.parse(j.data.expiresAt);
      if (!Number.isNaN(parsedExp)) expiresAtMs = parsedExp;
    } else {
      try {
        const expParam = Number(new URL(streamUrl).searchParams.get('expires') || 0);
        if (expParam > 0) {
          expiresAtMs = expParam < 1e12 ? expParam * 1000 : expParam;
        }
      } catch {}
    }
    playbackCache.set(playbackKey, { streamUrl, streamType, title, expiresAtMs });

    return res.json({
      success: true,
      video_id: videoId,
      course_id: courseId,
      title,
      stream_type: streamType,
      decoded_video_link: streamUrl,
      file_link: streamUrl,
      qualities: [{ quality: 'Auto', url: streamUrl }],
      decoded_pdf_link: meta?.pdfUrl || null
    });
  } catch (err: unknown) {
    const error = err as Error;
    return res.status(502).json({ success: false, error: error.message || 'Failed to resolve lecture playback.' });
  }
});

// API: PDF access & proxy using ONLY the logged-in user's session
app.get(['/api/pdf_proxy', '/pdf'], async (req: Request, res: Response) => {
  const session = resolveSessionFromReq(req);
  if (!session) {
    return res.status(401).json({ sessionExpired: true, error: 'Please sign in with your Vidyagram ID and password first.' });
  }

  const valid = await refreshSessionTokenIfNeeded(session);
  if (!valid) {
    return res.status(401).json({ sessionExpired: true, error: 'Session expired. Please sign in again.' });
  }

  const rawUrl = String(req.query.url || '').trim();
  if (!rawUrl) {
    return res.status(400).json({ error: 'Missing url parameter' });
  }

  try {
    let targetPdfUrl = rawUrl;
    let fileName = 'vidyagram_notes.pdf';

    if (rawUrl.startsWith(VIDYAGRAM_API_BASE) && rawUrl.endsWith('/access')) {
      const upstream = await fetchVidyagramWith401Retry(
        session,
        rawUrl,
        (headers) => ({ headers }),
        { timeoutMs: 12000, maxRetries: 3, label: 'vidyagram/pdf_access', logTextBody: true }
      );
      if (upstream.status === 503) {
        return res.status(503).json({ error: 'Vidyagram PDF server returned 503. Please try again in a moment.' });
      }
      const j = (await upstream.json().catch(() => null)) as {
        state?: number;
        msg?: string;
        message?: string;
        data?: { url?: string; fileName?: string };
      } | null;
      if (isUpstreamUnauthorized(upstream.status, j)) {
        invalidateSession(session);
        return res.status(401).json({
          sessionExpired: true,
          error: j?.msg || j?.message || 'Session has been terminated. Please login again.'
        });
      }
      const resolved = String(j?.data?.url || '').trim();
      if (!upstream.ok || !resolved) {
        return res.status(upstream.status === 403 ? 403 : 404).json({
          error: j?.msg || 'PDF link not available for this account.'
        });
      }
      targetPdfUrl = resolved;
      fileName = j?.data?.fileName || fileName;
    }

    const pdfRes = await fetchWith503Retry(
      targetPdfUrl,
      { headers: { 'User-Agent': UPSTREAM_HEADERS['User-Agent'], Referer: `${VIDYAGRAM_SITE_URL}/` } },
      { timeoutMs: 25000, maxRetries: 3, label: 'vidyagram/pdf_file', logTextBody: false }
    );

    if (pdfRes.status === 503) {
      return res.status(503).json({ error: 'Vidyagram PDF file server returned 503. Please try again in a moment.' });
    }
    if (!pdfRes.ok) {
      return res.status(pdfRes.status).json({ error: `Failed to fetch PDF (${pdfRes.status})` });
    }

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="${fileName.replace(/"/g, '')}"`);
    const buf = Buffer.from(await pdfRes.arrayBuffer());
    return res.end(buf);
  } catch (err: unknown) {
    const error = err as Error;
    return res.status(502).json({ error: error.message || 'Failed to load PDF.' });
  }
});

// API: Streaming HLS/MP4 proxy with Range support & signed token forwarding (requires active session)
app.get(['/video', '/api/video_proxy'], async (req: Request, res: Response) => {
  const session = resolveSessionFromReq(req);
  if (!session) {
    return res.status(401).send('Please sign in first.');
  }

  const rawUrl = String(req.query.url || '').trim();
  if (!rawUrl || !/^https?:\/\//i.test(rawUrl)) {
    return res.status(400).send('Valid stream url parameter is required');
  }

  const clientAbort = new AbortController();
  const onResClose = () => {
    if (!res.writableEnded) clientAbort.abort();
  };
  res.on('close', onResClose);

  try {
    // Always present one consistent single-viewer identity to Vidyagram & its video CDN
    const baseHeaders: Record<string, string> = {
      'User-Agent': UPSTREAM_HEADERS['User-Agent'],
      Origin: VIDYAGRAM_SITE_URL,
      Referer: `${VIDYAGRAM_SITE_URL}/`
    };
    if (req.headers.range) {
      baseHeaders.Range = req.headers.range as string;
    }

    let response = await fetchWith503Retry(
      rawUrl,
      { headers: baseHeaders },
      { timeoutMs: 20000, maxRetries: 3, label: 'video_proxy', logTextBody: false, signal: clientAbort.signal }
    );

    // Some storage CDNs reject requests carrying an unexpected Origin/Referer with 403
    if (response.status === 403) {
      try {
        await response.body?.cancel();
      } catch {}
      const plainHeaders: Record<string, string> = {
        'User-Agent': baseHeaders['User-Agent']
      };
      if (baseHeaders.Range) plainHeaders.Range = baseHeaders.Range;
      response = await fetchWith503Retry(
        rawUrl,
        { headers: plainHeaders },
        { timeoutMs: 20000, maxRetries: 1, label: 'video_proxy_no_ref', logTextBody: false, signal: clientAbort.signal }
      );
    }

    if (!response.ok) {
      const retryAfter = response.headers.get('retry-after');
      if (retryAfter) res.setHeader('Retry-After', retryAfter);
      try {
        await response.body?.cancel();
      } catch {}
      if (response.status === 503) {
        return res.status(503).send('Vidyagram video server returned 503 (Service Temporarily Unavailable). Please try again in a moment.');
      }
      return res.status(response.status).send(`Video stream error (${response.status})`);
    }

    const ct = response.headers.get('content-type') || '';
    const rawLen = Number(response.headers.get('content-length') || '0');
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Headers', 'Origin, X-Requested-With, Content-Type, Accept, Range, X-Session-Id');
    res.setHeader('Access-Control-Expose-Headers', 'Content-Length, Content-Range, Accept-Ranges');

    let isPlaylist = ct.includes('mpegurl') || /\.m3u8(\?|#|$)/i.test(rawUrl);
    let playlistBody = '';
    if (isPlaylist) {
      playlistBody = await response.text();
    } else if (
      (ct.startsWith('text/plain') || (!ct && rawLen > 0 && rawLen < 512 * 1024)) &&
      !/\.(ts|m4s|mp4|webm|aac|key)(\?|#|$)/i.test(rawUrl) &&
      (!rawLen || rawLen < 512 * 1024)
    ) {
      const buf = Buffer.from(await response.arrayBuffer());
      const head = buf.subarray(0, 64).toString('utf8').trimStart();
      if (head.startsWith('#EXTM3U')) {
        isPlaylist = true;
        playlistBody = buf.toString('utf8');
      } else {
        res.setHeader('Content-Type', ct || 'video/mp4');
        res.setHeader('Content-Length', String(buf.length));
        return res.status(response.status === 206 ? 206 : 200).end(buf);
      }
    }

    if (isPlaylist) {
      res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
      res.setHeader('Cache-Control', 'no-store');
      // Extract signed query params (e.g. token, expires, token_path, hdnts, Policy, Signature, Key-Pair-Id)
      // from parent playlist URL and forward them onto sub-playlists, keys, and segments.
      let parentParams: URLSearchParams | null = null;
      try {
        parentParams = new URL(rawUrl).searchParams;
      } catch {}

      const toProxiedUri = (target: string) => {
        const resolved = new URL(target, rawUrl);
        if (parentParams) {
          parentParams.forEach((val, key) => {
            if (!resolved.searchParams.has(key)) {
              resolved.searchParams.set(key, val);
            }
          });
        }
        return `/video?session_id=${encodeURIComponent(session.sessionId)}&url=${encodeURIComponent(resolved.toString())}`;
      };

      const rewritten = playlistBody
        .split(/\r?\n/)
        .map((line) => {
          const trimmed = line.trim();
          if (!trimmed) return line;
          if (trimmed.startsWith('#')) {
            return line.replace(/URI="([^"]+)"/gi, (_m, uri) => {
              try {
                return `URI="${toProxiedUri(uri)}"`;
              } catch {
                return `URI="${uri}"`;
              }
            });
          }
          try {
            return toProxiedUri(trimmed);
          } catch {
            return line;
          }
        })
        .join('\n');
      return res.send(rewritten);
    }

    const contentRange = response.headers.get('content-range');
    const contentLength = response.headers.get('content-length');
    const acceptRanges = response.headers.get('accept-ranges') || 'bytes';

    res.setHeader('Content-Type', ct || 'video/mp2t');
    res.setHeader('Accept-Ranges', acceptRanges);
    if (contentLength) res.setHeader('Content-Length', contentLength);
    if (contentRange) res.setHeader('Content-Range', contentRange);
    res.status(response.status === 206 || contentRange ? 206 : 200);

    if (!response.body) return res.end();

    const nodeStream = Readable.fromWeb(response.body as WebReadableStream);
    res.once('close', () => {
      if (!nodeStream.destroyed) nodeStream.destroy();
    });
    nodeStream.on('error', (streamErr) => {
      console.warn('Video stream pipe error:', streamErr.message);
      if (!res.headersSent) res.status(502).end('Stream error');
      else if (!res.writableEnded) res.end();
    });
    nodeStream.pipe(res);
  } catch (err: unknown) {
    if (clientAbort.signal.aborted) return;
    const error = err as Error;
    if (!res.headersSent) res.status(502).send(error.message || 'Stream proxy failure');
    else if (!res.writableEnded) res.end();
  } finally {
    res.off('close', onResClose);
  }
});

// API: Proxy thumbnails
app.get('/api/img_proxy', async (req: Request, res: Response) => {
  const rawUrl = String(req.query.url || '').trim();
  if (!rawUrl || !/^https?:\/\//i.test(rawUrl)) {
    return res.status(400).send('Invalid url');
  }
  try {
    const response = await fetchWithTimeout(rawUrl, {
      headers: { 'User-Agent': UPSTREAM_HEADERS['User-Agent'], Accept: 'image/*,*/*;q=0.8' }
    }, 10000);
    if (!response.ok) return res.status(response.status).send('Image fetch failed');
    const ct = response.headers.get('content-type') || 'image/jpeg';
    if (!ct.startsWith('image/')) return res.status(404).send('Not an image');
    res.setHeader('Content-Type', ct);
    res.setHeader('Cache-Control', 'public, max-age=86400');
    return res.end(Buffer.from(await response.arrayBuffer()));
  } catch {
    return res.status(502).send('Image proxy failure');
  }
});

async function startServer() {
  const isDev = process.env.NODE_ENV !== 'production';
  if (isDev) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa'
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(__dirname, 'dist');
    app.use(express.static(distPath));
    app.get('*', (_req: Request, res: Response) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`L2R STUDY server running at http://0.0.0.0:${PORT} (Vidyagram: ${VIDYAGRAM_SITE_URL} -> ${VIDYAGRAM_API_BASE})`);
  });
}

startServer();
