import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MSG, ViduControlChannel, buildSocketUrl, connectViduLive, editingPayload, type ViduSessionCredentials,
} from '../src/lib/vidu-live.ts';
import { editingFor, REFERENCE_PROMPT, PASSTHROUGH_PROMPT } from '../src/lib/vidu-input.ts';

type Listener = (event: { data?: unknown; code?: number }) => void;

class FakeSocket {
  readyState = 0;
  sent: Record<string, any>[] = [];
  listeners: Record<string, Listener[]> = {};
  constructor(public url: string, private script: (socket: FakeSocket, message: Record<string, any>) => void) {
    queueMicrotask(() => { this.readyState = 1; this.emit('open', {}); });
  }
  addEventListener(type: string, listener: Listener) { (this.listeners[type] ??= []).push(listener); }
  emit(type: string, event: { data?: unknown; code?: number }) { (this.listeners[type] ?? []).forEach((l) => l(event)); }
  send(data: string) { const message = JSON.parse(data); this.sent.push(message); this.script(this, message); }
  reply(message: Record<string, unknown>) { queueMicrotask(() => this.emit('message', { data: JSON.stringify(message) })); }
  close(code = 1000) { if (this.readyState === 3) return; this.readyState = 3; queueMicrotask(() => this.emit('close', { code })); }
}

const creds: ViduSessionCredentials = {
  live_id: 'live_123', client_secret: 'secret/+=', render_uid: 'render_9', model: 'vidu-s3', resolution: '720p',
  rtc: { provider: 'artc', app_id: 'app', channel_id: 'ch', user_id: 'u1', token: 't', token_expire_at: 9999999999 },
};

function acking(socket: FakeSocket, message: Record<string, any>) {
  if (message.type === MSG.CONN_INIT) {
    socket.reply({ type: MSG.CONN_INIT_ACK, live_id: creds.live_id, conn_id: message.conn_id, seq_id: message.seq_id + 1, payload: { conn_init_ack: { success: true } } });
  }
  if (message.type === MSG.EDITING_UPDATE) {
    socket.reply({ type: MSG.EDITING_RESULT, live_id: creds.live_id, conn_id: message.conn_id, seq_id: message.seq_id, payload: { msg: { source: 'editing', success: true } } });
  }
}

test('socket URL carries conn_id and an encoded client_secret', () => {
  const url = new URL(buildSocketUrl('live_123', 1, 'secret/+='));
  assert.equal(url.origin + url.pathname, 'wss://api.vidu.com/live/s_editing/realtime/live_123/stream');
  assert.equal(url.searchParams.get('conn_id'), '1');
  assert.equal(url.searchParams.get('client_secret'), 'secret/+=');
});

test('conn_init handshake, then type 19 update resolves on matching type 104', async () => {
  const sockets: FakeSocket[] = [];
  const channel = new ViduControlChannel(creds, {}, (url) => { const s = new FakeSocket(url, acking); sockets.push(s); return s; });
  await channel.connect();
  const init = sockets[0].sent[0];
  assert.deepEqual(init.payload, { conn_init: { version: 1 } });
  assert.equal(init.type, MSG.CONN_INIT);
  assert.equal(init.live_id, 'live_123');

  await channel.update({ prompt: 'p', images: ['ssupload:?id=1'] });
  const update = sockets[0].sent[1];
  assert.equal(update.type, MSG.EDITING_UPDATE);
  assert.deepEqual(update.payload, { editing: { prompt: 'p', images: ['ssupload:?id=1'], enhance: true } });
  assert.ok(update.seq_id > init.seq_id);
});

test('failed conn_init surfaces the platform error code', async () => {
  const channel = new ViduControlChannel(creds, {}, (url) => new FakeSocket(url, (socket, message) => {
    if (message.type === MSG.CONN_INIT) {
      socket.reply({ type: MSG.CONN_INIT_ACK, seq_id: 2, payload: { conn_init_ack: { success: false, error_code: 'LIVE_ENDED' } } });
    }
  }));
  await assert.rejects(channel.connect(), { code: 'LIVE_ENDED' });
});

test('editing failure rejects with the reported code', async () => {
  const channel = new ViduControlChannel(creds, {}, (url) => new FakeSocket(url, (socket, message) => {
    if (message.type === MSG.EDITING_UPDATE) {
      socket.reply({ type: MSG.EDITING_RESULT, seq_id: message.seq_id, payload: { msg: { success: false, code: 'EDITING_PARAM_INVALID' } } });
      return;
    }
    acking(socket, message);
  }));
  await channel.connect();
  await assert.rejects(channel.update({ prompt: 'x' }), { code: 'EDITING_PARAM_INVALID' });
});

test('server hangup (type 6) ends the session with its reason', async () => {
  let socket!: FakeSocket;
  let endedWith = '';
  const channel = new ViduControlChannel(creds, { onEnded: (r) => { endedWith = r; } }, (url) => (socket = new FakeSocket(url, acking)));
  await channel.connect();
  socket.reply({ type: MSG.SERVER_HANGUP, seq_id: 9, payload: { hangup: { hangup_reason: 'audit_violation' } } });
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(endedWith, 'audit_violation');
});

test('unexpected close reconnects with a larger conn_id', async () => {
  const sockets: FakeSocket[] = [];
  const channel = new ViduControlChannel(creds, {}, (url) => { const s = new FakeSocket(url, acking); sockets.push(s); return s; });
  await channel.connect();
  sockets[0].close(1006);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(sockets.length, 2);
  assert.equal(new URL(sockets[1].url).searchParams.get('conn_id'), '2');
  await channel.update({ prompt: 'still works' });
});

test('close 4001 (replaced) never reconnects', async () => {
  const sockets: FakeSocket[] = [];
  let endedWith = '';
  const channel = new ViduControlChannel(creds, { onEnded: (r) => { endedWith = r; } }, (url) => { const s = new FakeSocket(url, acking); sockets.push(s); return s; });
  await channel.connect();
  sockets[0].close(4001);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(sockets.length, 1);
  assert.equal(endedWith, 'CONN_REPLACED');
});

test('hangup sends type 5 user_hangup and closes', async () => {
  let socket!: FakeSocket;
  const channel = new ViduControlChannel(creds, {}, (url) => (socket = new FakeSocket(url, acking)));
  await channel.connect();
  channel.hangup();
  const last = socket.sent.at(-1)!;
  assert.equal(last.type, MSG.HANGUP);
  assert.deepEqual(last.payload, { hangup: { hangup_reason: 'user_hangup' } });
  assert.equal(socket.readyState, 3);
});

test('connectViduLive: WS first, then RTC; disconnect hangs up then leaves the room', async () => {
  const order: string[] = [];
  let socket!: FakeSocket;
  const session = await connectViduLive({
    creds, output: {} as HTMLVideoElement, width: 1280, height: 720, frameRate: 30,
    createSocket: (url) => { order.push('ws'); return (socket = new FakeSocket(url, acking)); },
    createMedia: async (options) => {
      assert.equal(options.creds.render_uid, 'render_9');
      return { join: async () => { order.push('rtc-join'); }, leave: async () => { order.push('rtc-leave'); } };
    },
  });
  await session.disconnect();
  assert.deepEqual(order, ['ws', 'rtc-join', 'rtc-leave']);
  assert.equal(socket.sent.at(-1)!.type, MSG.HANGUP);
});

test('connectViduLive cleans up when the RTC join fails', async () => {
  let socket!: FakeSocket;
  let left = false;
  await assert.rejects(connectViduLive({
    creds, output: {} as HTMLVideoElement, width: 1280, height: 720, frameRate: 30,
    createSocket: (url) => (socket = new FakeSocket(url, acking)),
    createMedia: async () => ({
      join: async () => { throw Object.assign(new Error(), { code: 'RTC_JOIN_FAILED' }); },
      leave: async () => { left = true; },
    }),
  }), { code: 'RTC_JOIN_FAILED' });
  assert.equal(left, true);
  assert.equal(socket.sent.at(-1)!.type, MSG.HANGUP);
});

test('editing state is a full replacement', () => {
  assert.deepEqual(editingFor('ssupload:?id=5'), { prompt: REFERENCE_PROMPT, images: ['ssupload:?id=5'], enhance: true });
  assert.deepEqual(editingFor(null), { prompt: PASSTHROUGH_PROMPT, images: [], enhance: true });
  assert.deepEqual(editingPayload({ prompt: 'a', images: ['1', '2', '3'] }).editing.images, ['1', '2']);
});

import { buildMixedEditing } from '../src/lib/vidu-input.ts';

test('mixed mode: scenes combine into one prompt with <ImageN> references in image order', () => {
  const editing = buildMixedEditing([
    { kind: 'character', text: '', imageUri: 'ssupload:?id=a' },
    { kind: 'background', text: 'a neon Tokyo street at night', imageUri: null },
    { kind: 'tryon', text: '', imageUri: 'ssupload:?id=b' },
    { kind: 'style', text: '', imageUri: null }, // incomplete → skipped
  ]);
  assert.deepEqual(editing.images, ['ssupload:?id=a', 'ssupload:?id=b']);
  assert.match(editing.prompt, /^Apply all of these edits together/);
  assert.match(editing.prompt, /character in <Image1>/);
  assert.match(editing.prompt, /background with a neon Tokyo street at night/);
  assert.match(editing.prompt, /outfit from <Image2>/);
  assert.doesNotMatch(editing.prompt, /<Image3>/);
});

test('mixed mode: single scene has no wrapper; limits are enforced', () => {
  assert.equal(buildMixedEditing([{ kind: 'local', text: 'add sunglasses', imageUri: null }]).prompt, 'add sunglasses.');
  assert.throws(() => buildMixedEditing([
    { kind: 'character', text: '', imageUri: 'ssupload:?id=1' },
    { kind: 'tryon', text: '', imageUri: 'ssupload:?id=2' },
    { kind: 'background', text: '', imageUri: 'ssupload:?id=3' },
  ]), { code: 'TOO_MANY_IMAGES' });
  assert.throws(() => buildMixedEditing([{ kind: 'local', text: '  ', imageUri: 'ssupload:?id=1' }]), { code: 'NO_SCENES' });
  assert.throws(() => buildMixedEditing([{ kind: 'local', text: 'x'.repeat(9000), imageUri: null }]), { code: 'PROMPT_TOO_LONG' });
});

import { isSingleParameterToken } from '../src/lib/vidu-live.ts';

test('RTC token form detection', () => {
  const single = btoa(JSON.stringify({ appid: 'a', channelid: 'c', userid: 'u', nonce: '', timestamp: 1, token: 'abc', gslb: ['x'] }));
  assert.equal(isSingleParameterToken(single), true);
  assert.equal(isSingleParameterToken('3f6a9c0e1b2d4f5a6b7c8d9e0f1a2b3c4d5e6f708192a3b4c5d6e7f8091a2b3c'), false);
  assert.equal(isSingleParameterToken(''), false);
});
