// @ts-nocheck -- Vercel/Express route follows the repository's untyped server convention.
//
// Vidu S3 real-time editing — server side.
// Docs: https://platform.vidu.com/vidu-stream/doc (S3 Editing → Real-time Edition)
//
//   POST /api/vidu?op=create  → create a live session (POST /live/v1/streams, model=vidu-s3)
//   POST /api/vidu?op=image   → upload a reference image, returns an `ssupload:?id=` URI
//   GET  /api/vidu?op=status&liveId=…  → query a live session (GET /live/v1/lives/{id})
//
// The Vidu API key never leaves the server. The browser only receives the
// per-session `client_secret` (WebSocket) and the RTC room credentials, which
// Vidu designs to be used by the browser.
import { supabaseAdmin, supabaseAdminConfigError } from '../api/supabase.js';
import { getWalletByUserId } from '../api/credit-utils.js';
import { getActiveAccess } from '../api/access.js';

export const VIDU_API_BASE = 'https://api.vidu.com';
export const VIDU_MODEL = 'vidu-s3';
export const VIDU_RESOLUTIONS = new Set(['720p', '1080p']);
const MAX_PROMPT_BYTES = 8192;
const MAX_IMAGES = 2;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const IMAGE_DATA_URL = /^data:image\/(jpeg|jpg|png|webp);base64,([A-Za-z0-9+/]+={0,2})$/;
const UPLOAD_URI = /^ssupload:\?id=[A-Za-z0-9_-]{1,128}$/;
const LIVE_ID = /^[A-Za-z0-9_-]{1,64}$/;
const CODE = /^[A-Za-z0-9_]{1,64}$/;

// ── Pure helpers (unit-tested) ────────────────────────────────────────────────

export function normalizeViduApiKey(value) {
  if (typeof value !== 'string') return '';
  let key = value.trim();
  if (key.length >= 2 && ((key[0] === '"' && key.endsWith('"')) || (key[0] === "'" && key.endsWith("'")))) {
    key = key.slice(1, -1).trim();
  }
  key = key.replace(/^(Bearer|Token)\s+/i, '').trim();
  return key && !/\s/.test(key) ? key : '';
}

/** Live endpoints: `Authorization: vda_<api_key>`. Accept keys stored with or without the prefix. */
export function liveAuthHeader(key) {
  return key.startsWith('vda_') ? key : `vda_${key}`;
}

/** File upload endpoints: `Authorization: Token <api_key>`. */
export function uploadAuthHeader(key) {
  return `Token ${key}`;
}

export function byteLength(text) {
  return new TextEncoder().encode(text).length;
}

export function normalizePrompt(value) {
  if (typeof value !== 'string') return null;
  const prompt = value.trim();
  if (!prompt || byteLength(prompt) > MAX_PROMPT_BYTES) return null;
  return prompt;
}

export function normalizeImageUris(value) {
  if (value == null) return [];
  if (!Array.isArray(value) || value.length > MAX_IMAGES) return null;
  const images = value.map((item) => (typeof item === 'string' ? item.trim() : ''));
  return images.every((item) => UPLOAD_URI.test(item)) ? images : null;
}

export function parseImageDataUrl(value) {
  if (typeof value !== 'string') return null;
  const match = value.replace(/\s+/g, '').match(IMAGE_DATA_URL);
  if (!match) return null;
  const bytes = Buffer.from(match[2], 'base64');
  if (bytes.length < 1 || bytes.length > MAX_IMAGE_BYTES) return null;
  const type = match[1] === 'jpg' ? 'jpeg' : match[1];
  return { bytes, contentType: `image/${type}` };
}

export function buildCreateBody({ prompt, images, resolution }) {
  return {
    model: VIDU_MODEL, // Explicit: an omitted model silently falls back to S2.
    prompt,
    images,
    enhance: true,
    resolution,
    moderation: 'strict',
  };
}

/** Only what the browser needs; never forward unknown upstream fields. */
export function browserSessionFields(result) {
  const live = result?.live ?? {};
  const rtc = result?.rtc ?? {};
  return {
    live_id: String(live.id ?? ''),
    model: live.model ?? null,
    resolution: live.resolution ?? null,
    client_secret: typeof result?.client_secret === 'string' ? result.client_secret : '',
    render_uid: result?.render_uid != null ? String(result.render_uid) : '',
    rtc: {
      provider: rtc.provider ?? null,
      app_id: rtc.app_id != null ? String(rtc.app_id) : '',
      channel_id: rtc.channel_id != null ? String(rtc.channel_id) : '',
      user_id: rtc.user_id != null ? String(rtc.user_id) : '',
      token: typeof rtc.token === 'string' ? rtc.token : '',
      token_expire_at: Number(rtc.token_expire_at) || 0,
    },
  };
}

export function isCompleteSession(fields) {
  return Boolean(fields.live_id && fields.client_secret && fields.render_uid &&
    fields.rtc.app_id && fields.rtc.channel_id && fields.rtc.user_id && fields.rtc.token);
}

export function liveStatusFields(result) {
  const live = result?.live ?? {};
  const num = (value) => (Number.isFinite(Number(value)) ? Number(value) : null);
  return {
    live_id: String(live.id ?? ''),
    status: typeof live.status === 'string' ? live.status : null,
    close_reason: typeof live.close_reason === 'string' ? live.close_reason : null,
    billed_seconds: num(live.billed_seconds),
    credits_cost: num(live.credits_cost),
    trace_id: typeof live.trace_id === 'string' ? live.trace_id : null,
  };
}

function upstreamCode(result) {
  const candidates = [result?.code, result?.error_code, result?.reason, result?.error?.code];
  const code = candidates.find((value) => typeof value === 'string' && CODE.test(value));
  return code ? String(code) : null;
}

export function sanitizeTimeline(value) {
  if (!Array.isArray(value)) return [];
  return value.slice(0, 120).map((item) => ({
    t: Number.isFinite(Number(item?.t)) ? Math.max(0, Math.round(Number(item.t))) : null,
    e: typeof item?.e === 'string' ? item.e.replace(/[^\w.-]/g, '').slice(0, 40) : '',
    d: typeof item?.d === 'string' ? item.d.replace(/(token|secret|authorization)[^,}]*/gi, '[redacted]').slice(0, 200) : undefined,
  })).filter((item) => item.e);
}

function sanitizeFlatObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const out = {};
  for (const [key, val] of Object.entries(value).slice(0, 12)) {
    if (!/^\w{1,30}$/.test(key)) continue;
    if (typeof val === 'number' || typeof val === 'boolean') out[key] = val;
    else if (typeof val === 'string') out[key] = val.slice(0, 60);
  }
  return out;
}

function sanitizeVersion(value) {
  return typeof value === 'string' && /^[\w.+-]{1,32}$/.test(value) ? value : null;
}

export function normalizeRequestedOrigin(value) {
  if (typeof value !== 'string') return '';
  const requested = value.trim();
  if (!requested || requested === 'null') return '';
  try {
    const parsed = new URL(requested);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.origin : '';
  } catch {
    return '';
  }
}

// ── Vidu HTTP calls ───────────────────────────────────────────────────────────

async function readJson(response) {
  return response.json().catch(() => ({}));
}

export async function viduCreateLive({ apiKey, body, fetchImplementation = fetch }) {
  const response = await fetchImplementation(`${VIDU_API_BASE}/live/v1/streams`, {
    method: 'POST',
    headers: {
      authorization: liveAuthHeader(apiKey),
      'content-type': 'application/json',
      'x-request-id': crypto.randomUUID(),
    },
    body: JSON.stringify(body),
    cache: 'no-store',
    signal: AbortSignal.timeout(20_000),
  });
  return { response, result: await readJson(response) };
}

export async function viduQueryLive({ apiKey, liveId, fetchImplementation = fetch }) {
  const response = await fetchImplementation(`${VIDU_API_BASE}/live/v1/lives/${encodeURIComponent(liveId)}`, {
    headers: { authorization: liveAuthHeader(apiKey) },
    cache: 'no-store',
    signal: AbortSignal.timeout(15_000),
  });
  return { response, result: await readJson(response) };
}

/** Three-step upload: create → PUT bytes → finish. Returns `ssupload:?id=<id>`. */
export async function viduUploadImage({ apiKey, bytes, contentType, width, height, fetchImplementation = fetch }) {
  const auth = uploadAuthHeader(apiKey);
  const created = await fetchImplementation(`${VIDU_API_BASE}/tools/v2/files/uploads`, {
    method: 'POST',
    headers: { authorization: auth, 'content-type': 'application/json' },
    body: JSON.stringify({
      metadata: { 'image-width': String(width), 'image-height': String(height) },
      scene: 'vidu',
    }),
    signal: AbortSignal.timeout(15_000),
  });
  const createResult = await readJson(created);
  const id = createResult?.id != null ? String(createResult.id) : '';
  const putUrl = typeof createResult?.put_url === 'string' ? createResult.put_url : '';
  if (!created.ok || !id || !putUrl) {
    throw Object.assign(new Error('Vidu upload could not start.'), {
      code: upstreamCode(createResult) || 'VIDU_UPLOAD_FAILED', status: created.status || 502,
    });
  }

  const put = await fetchImplementation(putUrl, {
    method: 'PUT',
    headers: {
      'content-type': contentType,
      'x-amz-meta-image-width': String(width),
      'x-amz-meta-image-height': String(height),
    },
    body: bytes,
    signal: AbortSignal.timeout(30_000),
  });
  const etag = put.headers.get('etag') || '';
  if (!put.ok || !etag) {
    throw Object.assign(new Error('Vidu upload failed.'), { code: 'VIDU_UPLOAD_FAILED', status: 502 });
  }

  const finished = await fetchImplementation(`${VIDU_API_BASE}/tools/v2/files/uploads/${encodeURIComponent(id)}/finish`, {
    method: 'PUT',
    headers: { authorization: auth, 'content-type': 'application/json' },
    body: JSON.stringify({ etag, id }),
    signal: AbortSignal.timeout(15_000),
  });
  const finishResult = await readJson(finished);
  const uri = typeof finishResult?.uri === 'string' ? finishResult.uri : `ssupload:?id=${id}`;
  if (!finished.ok || !UPLOAD_URI.test(uri)) {
    throw Object.assign(new Error('Vidu upload could not finish.'), {
      code: upstreamCode(finishResult) || 'VIDU_UPLOAD_FAILED', status: finished.status || 502,
    });
  }
  return uri;
}

// ── Request handler ───────────────────────────────────────────────────────────

const PUBLIC_UPSTREAM_STATUSES = new Set([400, 403, 404, 429, 503]);

export default async function handler(req, res, options = {}) {
  const admin = options.admin || supabaseAdmin;
  const fetchImplementation = options.fetchImplementation;
  const op = String((Array.isArray(req.query?.op) ? req.query.op[0] : req.query?.op) || '');
  const reply = (status, body) => {
    console.info('[vidu]', { op, status, code: body?.code || null });
    return res.status(status).json(body);
  };

  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Vary', 'Origin');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');

  // Exact server-configured origins only (same policy as the previous provider route).
  const appOrigin = options.appOrigin ?? process.env.APP_ORIGIN;
  const desktopOrigin = options.desktopOrigin ?? process.env.APP_DESKTOP_ORIGIN;
  const allowedOrigins = [appOrigin, desktopOrigin].filter(Boolean);
  if (!appOrigin || allowedOrigins.some((origin) => normalizeRequestedOrigin(origin) !== origin) ||
      (desktopOrigin && desktopOrigin !== 'http://localhost:5173')) {
    return reply(503, { error: 'Configure the exact application origins on the server.', code: 'APP_ORIGIN_MISSING' });
  }
  const origin = allowedOrigins.find((value) => value === req.headers?.origin);
  if (!origin) return reply(403, { error: 'This app origin is not allowed.', code: 'ORIGIN_NOT_ALLOWED' });
  res.setHeader('Access-Control-Allow-Origin', origin);

  if (req.method === 'OPTIONS') return res.status(200).end();
  const expectedMethod = op === 'status' ? 'GET' : 'POST';
  if (!['create', 'image', 'status', 'diag'].includes(op)) return reply(404, { error: 'Unknown live video action.', code: 'UNKNOWN_ACTION' });
  if (req.method !== expectedMethod) return reply(405, { error: 'Method not allowed', code: 'METHOD_NOT_ALLOWED' });
  if (op !== 'status' && (req.body == null || typeof req.body !== 'object' || Array.isArray(req.body))) {
    return reply(400, { error: 'Send a JSON object.', code: 'INVALID_SESSION_REQUEST' });
  }
  if (!admin) return reply(503, { error: supabaseAdminConfigError, code: 'SERVER_CONFIGURATION_ERROR' });

  const apiKey = normalizeViduApiKey(options.viduApiKey ?? process.env.VIDU_API_KEY);
  if (!apiKey) return reply(500, { error: 'Live video is not configured on the server.', code: 'VIDU_API_KEY_MISSING' });

  const bearer = String(req.headers?.authorization || '').match(/^Bearer (\S+)$/i)?.[1];
  if (!bearer) return reply(401, { error: 'Sign in before starting.', code: 'APP_LOGIN_REQUIRED' });

  try {
    const { data, error: authError } = await admin.auth.getUser(bearer);
    if (authError || !data?.user) return reply(401, { error: 'Sign in again before starting.', code: 'APP_LOGIN_REQUIRED' });
    const authUser = data.user;
    const requestedUserId = String((Array.isArray(req.query?.userId) ? req.query.userId[0] : req.query?.userId) || req.body?.userId || '').trim();
    const userId = requestedUserId || authUser.id;
    // Canonical-account linking, verified server-side (same rule as before).
    if (userId !== authUser.id) {
      const { data: linked, error } = await admin.auth.admin.getUserById(userId);
      if (error || !authUser.email_confirmed_at || !linked?.user?.email_confirmed_at ||
          !authUser.email || authUser.email.toLowerCase() !== linked.user.email?.toLowerCase()) {
        return reply(403, { error: 'This account does not match your login.', code: 'ACCOUNT_NOT_ALLOWED' });
      }
    }

    const { data: activeSession, error: activeSessionError } = await admin
      .from('sessions')
      .select('id, metadata')
      .eq('user_id', userId)
      .eq('status', 'active')
      .order('start_time', { ascending: false })
      .limit(1)
      .maybeSingle();
    if (activeSessionError) return reply(500, { error: 'Could not verify the active session', code: 'ACTIVE_SESSION_LOOKUP_FAILED' });

    // ── status ──
    if (op === 'status') {
      const liveId = String((Array.isArray(req.query?.liveId) ? req.query.liveId[0] : req.query?.liveId) || '');
      if (!LIVE_ID.test(liveId)) return reply(400, { error: 'Missing live session id.', code: 'INVALID_LIVE_ID' });
      // Ownership: the live id must have been issued to this user.
      const { data: owned, error: ownedError } = await admin
        .from('sessions')
        .select('id')
        .eq('user_id', userId)
        .eq('metadata->>vidu_live_id', liveId)
        .limit(1)
        .maybeSingle();
      if (ownedError) return reply(500, { error: 'Could not verify the live session.', code: 'ACTIVE_SESSION_LOOKUP_FAILED' });
      if (!owned) return reply(404, { error: 'Live session not found.', code: 'LIVE_NOT_FOUND' });
      const { response, result } = await viduQueryLive({ apiKey, liveId, fetchImplementation });
      if (!response.ok) {
        return reply(response.status === 404 ? 404 : 502, { error: 'Could not read the live session.', code: upstreamCode(result) || 'VIDU_STATUS_FAILED' });
      }
      const fields = liveStatusFields(result);
      console.info('[vidu-status]', fields);
      return reply(200, fields);
    }

    // ── diag ── client-side timeline of a session, written to the server log for support.
    if (op === 'diag') {
      const timeline = sanitizeTimeline(req.body.timeline);
      const liveId = typeof req.body.liveId === 'string' && LIVE_ID.test(req.body.liveId) ? req.body.liveId : null;
      const outcome = typeof req.body.outcome === 'string' && CODE.test(req.body.outcome) ? req.body.outcome : 'unknown';
      const video = sanitizeFlatObject(req.body.video);
      console.info('[vidu-diag]', JSON.stringify({ userId, liveId, outcome, app: sanitizeVersion(req.body.app), video, timeline }));
      return reply(200, { ok: true });
    }

    // create and image both require a running app session (billing starts there).
    if (!activeSession && op !== 'diag') return reply(409, { error: 'Start an app session before requesting live video.', code: 'APP_SESSION_REQUIRED' });

    // ── image ──
    if (op === 'image') {
      const parsed = parseImageDataUrl(req.body.image);
      const width = Number(req.body.width);
      const height = Number(req.body.height);
      if (!parsed || !Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1 ||
          Math.max(width, height) / Math.min(width, height) >= 4) {
        return reply(400, { error: 'Use a JPEG, PNG, or WebP reference image under 10 MB.', code: 'REFERENCE_IMAGE_INVALID' });
      }
      try {
        const uri = await viduUploadImage({ apiKey, ...parsed, width, height, fetchImplementation });
        return reply(200, { uri });
      } catch (error) {
        return reply(502, { error: 'The reference image could not be uploaded.', code: error?.code || 'VIDU_UPLOAD_FAILED' });
      }
    }

    // ── create ──
    const prompt = normalizePrompt(req.body.prompt);
    const images = normalizeImageUris(req.body.images);
    const resolution = req.body.resolution ?? '720p';
    if (!prompt || !images || !VIDU_RESOLUTIONS.has(resolution)) {
      return reply(400, { error: 'Send a prompt, up to two uploaded images, and 720p or 1080p.', code: 'INVALID_SESSION_REQUEST' });
    }

    const wallet = await (options.getWallet || getWalletByUserId)(userId, { createIfMissing: true });
    const access = await (options.getAccess || getActiveAccess)(admin, userId);
    if ((!wallet || wallet.credits <= 0) && !access) {
      return reply(402, { error: 'Your plan has expired. Choose a plan to keep streaming.', code: 'PLAN_EXPIRED' });
    }

    const { response: upstream, result } = await viduCreateLive({
      apiKey, body: buildCreateBody({ prompt, images, resolution }), fetchImplementation,
    });
    if (!upstream.ok) {
      const code = upstreamCode(result);
      console.error('Vidu session creation failed:', { status: upstream.status, code, images: images.length, resolution });
      if (upstream.status === 401) return reply(401, { error: 'The live video key on the server was rejected.', code: 'VIDU_API_KEY_REJECTED' });
      if (upstream.status === 429) return reply(429, { error: 'The live video service is busy. Wait a moment and try again.', code: code || 'VIDU_CONCURRENCY_LIMIT' });
      if (upstream.status === 400 && code && /credit/i.test(code)) {
        return reply(503, { error: 'The live video provider account is out of credits.', code: 'VIDU_CREDIT_INSUFFICIENT' });
      }
      const status = PUBLIC_UPSTREAM_STATUSES.has(upstream.status) ? upstream.status : 502;
      return reply(status, { error: 'The live session could not be created.', code: code || `VIDU_HTTP_${upstream.status}` });
    }

    const session = browserSessionFields(result);
    if (session.model && session.model !== VIDU_MODEL) {
      return reply(502, { error: 'The live service started the wrong model.', code: 'VIDU_MODEL_MISMATCH' });
    }
    if (!isCompleteSession(session) || !LIVE_ID.test(session.live_id)) {
      return reply(502, { error: 'The live session response was incomplete.', code: 'INVALID_TOKEN_RESPONSE' });
    }

    // Record issuance (billing reference) and the live id (ownership for status).
    const metadata = activeSession.metadata && typeof activeSession.metadata === 'object' ? activeSession.metadata : {};
    const { error: activationError } = await admin
      .from('sessions')
      .update({
        metadata: {
          ...metadata,
          provider: 'vidu',
          vidu_live_id: session.live_id,
          realtime_credential_issued_at: new Date().toISOString(),
        },
      })
      .eq('id', activeSession.id)
      .eq('status', 'active');
    if (activationError) return reply(500, { error: 'Could not prepare the realtime session.', code: 'SESSION_ACTIVATION_FAILED' });

    console.info('[vidu-create]', { liveId: session.live_id, resolution: session.resolution, images: images.length });
    return reply(201, session);
  } catch (error) {
    console.error('Vidu route error:', error?.name || 'Error');
    return reply(502, { error: 'Could not reach the live video service.', code: 'VIDU_UNAVAILABLE' });
  }
}
