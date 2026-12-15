import test from 'node:test';
import assert from 'node:assert/strict';
import handler, {
  browserSessionFields, buildCreateBody, liveAuthHeader, normalizeImageUris, normalizePrompt,
  normalizeViduApiKey, parseImageDataUrl, uploadAuthHeader, viduUploadImage,
} from '../server/vidu.ts';

const ORIGIN = 'https://app.example.com';

function fakeRes() {
  const res: any = { statusCode: 0, body: undefined, headers: {} as Record<string, string> };
  res.setHeader = (k: string, v: string) => { res.headers[k] = v; };
  res.status = (code: number) => { res.statusCode = code; return res; };
  res.json = (body: unknown) => { res.body = body; return res; };
  res.end = () => res;
  return res;
}

function fakeAdmin({ activeSession = { id: 's1', metadata: {} } as any, ownedLive = true } = {}) {
  const updates: any[] = [];
  const admin = {
    updates,
    auth: {
      getUser: async (token: string) => token === 'good'
        ? { data: { user: { id: 'u1', email: 'a@b.c', email_confirmed_at: 'x' } }, error: null }
        : { data: null, error: new Error('bad') },
      admin: { getUserById: async () => ({ data: null, error: new Error('nope') }) },
    },
    from: () => {
      const filters: Record<string, unknown> = {};
      const q: any = {
        select: () => q, order: () => q, limit: () => q,
        eq: (col: string, val: unknown) => { filters[col] = val; return q; },
        maybeSingle: async () => {
          if ('metadata->>vidu_live_id' in filters) return { data: ownedLive ? { id: 's1' } : null, error: null };
          return { data: activeSession, error: null };
        },
        update: (value: unknown) => { updates.push(value); return { eq: () => ({ eq: async () => ({ error: null }) }) }; },
      };
      return q;
    },
  };
  return admin;
}

const createResponse = {
  live: { id: 'live_1', model: 'vidu-s3', resolution: '720p', status: 'waiting' },
  client_secret: 'cs', render_uid: 'r1',
  rtc: { provider: 'artc', app_id: 'a', channel_id: 'c', user_id: 'u', token: 'tk', token_expire_at: 1900000000 },
  extra_secret_field: 'must not leak',
};

function req(op: string, body?: unknown, method = 'POST', query: Record<string, string> = {}) {
  return { method, query: { op, ...query }, body, headers: { origin: ORIGIN, authorization: 'Bearer good' } };
}

const baseOptions = (fetchImplementation: typeof fetch, admin = fakeAdmin()) => ({
  admin, fetchImplementation, appOrigin: ORIGIN, desktopOrigin: 'http://localhost:5173', viduApiKey: 'key123',
  getWallet: async () => ({ credits: 100 }), getAccess: async () => null,
});

test('auth headers follow the docs (vda_ for live, Token for uploads)', () => {
  assert.equal(liveAuthHeader('abc'), 'vda_abc');
  assert.equal(liveAuthHeader('vda_abc'), 'vda_abc');
  assert.equal(uploadAuthHeader('abc'), 'Token abc');
  assert.equal(normalizeViduApiKey(' "Token abc" '), 'abc');
  assert.equal(normalizeViduApiKey('a b'), '');
});

test('validation helpers', () => {
  assert.equal(normalizePrompt('  hi '), 'hi');
  assert.equal(normalizePrompt(''), null);
  assert.equal(normalizePrompt('x'.repeat(8193)), null);
  assert.deepEqual(normalizeImageUris(['ssupload:?id=abc']), ['ssupload:?id=abc']);
  assert.equal(normalizeImageUris(['https://evil.example/x.png']), null);
  assert.equal(normalizeImageUris(['ssupload:?id=1', 'ssupload:?id=2', 'ssupload:?id=3']), null);
  assert.equal(parseImageDataUrl('data:image/gif;base64,AAAA'), null);
  assert.equal(parseImageDataUrl('data:image/jpeg;base64,/9j/AA==')?.contentType, 'image/jpeg');
  assert.deepEqual(buildCreateBody({ prompt: 'p', images: [], resolution: '720p' }).model, 'vidu-s3');
});

test('create: forwards an explicit vidu-s3 body and returns only browser fields', async () => {
  let sent: any;
  const fetchImpl = (async (url: string, init: any) => {
    sent = { url, init };
    return new Response(JSON.stringify(createResponse), { status: 200 });
  }) as unknown as typeof fetch;
  const admin = fakeAdmin();
  const res = fakeRes();
  await handler(req('create', { prompt: 'Become X', images: ['ssupload:?id=9'], resolution: '1080p' }), res, baseOptions(fetchImpl, admin));
  assert.equal(res.statusCode, 201);
  assert.equal(sent.url, 'https://api.vidu.com/live/v1/streams');
  assert.equal(sent.init.headers.authorization, 'vda_key123');
  const body = JSON.parse(sent.init.body);
  assert.equal(body.model, 'vidu-s3');
  assert.equal(body.resolution, '1080p');
  assert.deepEqual(body.images, ['ssupload:?id=9']);
  assert.equal(body.image_url, undefined);
  assert.equal(res.body.live_id, 'live_1');
  assert.equal(res.body.extra_secret_field, undefined);
  assert.equal(admin.updates[0].metadata.vidu_live_id, 'live_1');
  assert.ok(admin.updates[0].metadata.realtime_credential_issued_at);
});

test('create: rejects a session that came back as a different model', async () => {
  const fetchImpl = (async () => new Response(JSON.stringify({ ...createResponse, live: { ...createResponse.live, model: 'vidu-s2' } }), { status: 200 })) as unknown as typeof fetch;
  const res = fakeRes();
  await handler(req('create', { prompt: 'p' }), res, baseOptions(fetchImpl));
  assert.equal(res.statusCode, 502);
  assert.equal(res.body.code, 'VIDU_MODEL_MISMATCH');
});

test('create: requires login, allowed origin, app session and a valid body', async () => {
  const neverFetch = (async () => { throw new Error('should not call Vidu'); }) as unknown as typeof fetch;
  let res = fakeRes();
  await handler({ ...req('create', { prompt: 'p' }), headers: { origin: ORIGIN } }, res, baseOptions(neverFetch));
  assert.equal(res.body.code, 'APP_LOGIN_REQUIRED');
  res = fakeRes();
  await handler({ ...req('create', { prompt: 'p' }), headers: { origin: 'https://evil.example', authorization: 'Bearer good' } }, res, baseOptions(neverFetch));
  assert.equal(res.body.code, 'ORIGIN_NOT_ALLOWED');
  res = fakeRes();
  await handler(req('create', { prompt: 'p' }), res, baseOptions(neverFetch, fakeAdmin({ activeSession: null })));
  assert.equal(res.body.code, 'APP_SESSION_REQUIRED');
  res = fakeRes();
  await handler(req('create', { prompt: '', resolution: '540p' }), res, baseOptions(neverFetch));
  assert.equal(res.body.code, 'INVALID_SESSION_REQUEST');
});

test('create: maps upstream errors without leaking the key', async () => {
  const fetchImpl = (async () => new Response(JSON.stringify({ code: 'CreditInsufficient' }), { status: 400 })) as unknown as typeof fetch;
  const res = fakeRes();
  await handler(req('create', { prompt: 'p' }), res, baseOptions(fetchImpl));
  assert.equal(res.body.code, 'VIDU_CREDIT_INSUFFICIENT');
  assert.ok(!JSON.stringify(res.body).includes('key123'));
});

test('status: only for live ids issued to this user', async () => {
  const fetchImpl = (async (url: string) => {
    assert.equal(url, 'https://api.vidu.com/live/v1/lives/live_1');
    return new Response(JSON.stringify({ live: { id: 'live_1', status: 'ended', close_reason: 'user_end', billed_seconds: 42, credits_cost: 84 } }), { status: 200 });
  }) as unknown as typeof fetch;
  let res = fakeRes();
  await handler(req('status', undefined, 'GET', { liveId: 'live_1' }), res, baseOptions(fetchImpl));
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.billed_seconds, 42);
  res = fakeRes();
  await handler(req('status', undefined, 'GET', { liveId: 'live_1' }), res, baseOptions(fetchImpl, fakeAdmin({ ownedLive: false })));
  assert.equal(res.statusCode, 404);
});

test('upload: create → PUT → finish returns an ssupload URI', async () => {
  const calls: { url: string; method?: string; headers?: any; body?: any }[] = [];
  const fetchImpl = (async (url: string, init: any) => {
    calls.push({ url, method: init?.method, headers: init?.headers, body: init?.body });
    if (url.endsWith('/tools/v2/files/uploads')) return new Response(JSON.stringify({ id: 'abc123', put_url: 'https://upload.example/put' }), { status: 200 });
    if (url === 'https://upload.example/put') return new Response('', { status: 200, headers: { etag: '"e1"' } });
    return new Response(JSON.stringify({ uri: 'ssupload:?id=abc123' }), { status: 200 });
  }) as unknown as typeof fetch;
  const uri = await viduUploadImage({ apiKey: 'k', bytes: Buffer.from([1, 2, 3]), contentType: 'image/jpeg', width: 10, height: 20, fetchImplementation: fetchImpl });
  assert.equal(uri, 'ssupload:?id=abc123');
  assert.equal(calls[0].headers.authorization, 'Token k');
  assert.equal(calls[1].headers['content-type'], 'image/jpeg');
  assert.equal(calls[2].url, 'https://api.vidu.com/tools/v2/files/uploads/abc123/finish');
  assert.deepEqual(JSON.parse(calls[2].body), { etag: '"e1"', id: 'abc123' });
});

test('browserSessionFields keeps only what the browser needs', () => {
  const fields = browserSessionFields(createResponse);
  assert.deepEqual(Object.keys(fields).sort(), ['client_secret', 'live_id', 'model', 'render_uid', 'resolution', 'rtc']);
});
