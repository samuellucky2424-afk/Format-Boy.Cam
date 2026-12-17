// Vidu S3 real-time editing — browser client.
//
// Flow (https://platform.vidu.com/vidu-stream/doc, S3 Editing → Real-time Edition):
//   1. Server creates the live (POST /live/v1/streams) → live_id, client_secret, rtc, render_uid
//   2. WebSocket wss://api.vidu.com/live/s_editing/realtime/{live_id}/stream
//      → send conn_init (type 1), wait for conn_init_ack (type 2, success=true)
//   3. Join the RTC room, publish the camera, show the video of `render_uid`
//   4. Updates: type 19 (full prompt/images replacement) → result type 104
//   5. End: hangup (type 5), leave RTC, close WebSocket
//
// The WebSocket logic is independent from the RTC SDK so it can be unit-tested.

export const VIDU_WS_BASE = 'wss://api.vidu.com';

export const MSG = {
  CONN_INIT: 1,
  CONN_INIT_ACK: 2,
  HANGUP: 5,
  SERVER_HANGUP: 6,
  EDITING_UPDATE: 19,
  EDITING_RESULT: 104,
} as const;

export interface ViduRtcCredentials {
  provider: string | null;
  app_id: string;
  channel_id: string;
  user_id: string;
  token: string;
  token_expire_at: number;
}

export interface ViduSessionCredentials {
  live_id: string;
  client_secret: string;
  render_uid: string;
  model: string | null;
  resolution: string | null;
  rtc: ViduRtcCredentials;
}

export interface ViduEditing {
  prompt: string;
  images?: string[];
  enhance?: boolean;
}

export interface ViduEnvelope {
  type: number;
  live_id: string;
  conn_id?: string;
  seq_id: number;
  payload: Record<string, unknown>;
}

type SocketEvent = { data?: unknown; code?: number };

type SocketLike = {
  readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: 'open' | 'message' | 'close' | 'error', listener: (event: SocketEvent) => void): void;
};

export type SocketFactory = (url: string) => SocketLike;

export function viduError(code: string, message = '', extra: Record<string, unknown> = {}) {
  return Object.assign(new Error(message || code), { code, ...extra });
}

export function buildSocketUrl(liveId: string, connId: number, clientSecret: string, base = VIDU_WS_BASE) {
  const params = new URLSearchParams({ conn_id: String(connId), client_secret: clientSecret });
  return `${base}/live/s_editing/realtime/${encodeURIComponent(liveId)}/stream?${params}`;
}

export function envelope(type: number, liveId: string, connId: number, seqId: number, payload: Record<string, unknown>): ViduEnvelope {
  return { type, live_id: liveId, conn_id: String(connId), seq_id: seqId, payload };
}

export function editingPayload(editing: ViduEditing) {
  // Every update is a FULL replacement: resend the prompt and all images to keep.
  return {
    editing: {
      prompt: editing.prompt,
      images: (editing.images ?? []).slice(0, 2),
      enhance: editing.enhance ?? true,
    },
  };
}

interface Pending {
  resolve: () => void;
  reject: (error: unknown) => void;
  timer: ReturnType<typeof setTimeout>;
}

export interface ControlEvents {
  /** The platform ended the session (type 6) or the connection could not be kept. */
  onEnded?: (reason: string) => void;
}

const INIT_TIMEOUT_MS = 20_000;
const UPDATE_TIMEOUT_MS = 20_000;
const RECONNECT_GRACE_MS = 15_000;
const NOT_READY_RETRIES = 5;

/**
 * Control channel: conn_init handshake, editing updates, hangup, reconnects.
 * conn_id is a strictly increasing integer per (re)connection, as the docs require.
 */
export class ViduControlChannel {
  private socket: SocketLike | null = null;
  private connId = 0;
  private seq = 1;
  private pending = new Map<number, Pending>();
  private closedByUs = false;
  private ended = false;
  private reconnectDeadline = 0;

  private readonly creds: Pick<ViduSessionCredentials, 'live_id' | 'client_secret'>;
  private readonly events: ControlEvents;
  private readonly createSocket: SocketFactory;
  private readonly wsBase: string;

  constructor(
    creds: Pick<ViduSessionCredentials, 'live_id' | 'client_secret'>,
    events: ControlEvents = {},
    createSocket: SocketFactory = (url) => new WebSocket(url) as unknown as SocketLike,
    wsBase = VIDU_WS_BASE,
  ) {
    this.creds = creds;
    this.events = events;
    this.createSocket = createSocket;
    this.wsBase = wsBase;
  }

  private nextSeq() {
    this.seq += 1;
    return this.seq;
  }

  /** Open + conn_init. Retries NOT_READY with backoff (the render side may still be warming up). */
  async connect(): Promise<void> {
    for (let attempt = 0; ; attempt++) {
      try {
        await this.openOnce();
        return;
      } catch (error) {
        const code = (error as { code?: string })?.code;
        if (code === 'NOT_READY' && attempt < NOT_READY_RETRIES && !this.closedByUs) {
          await new Promise((r) => setTimeout(r, 1000 * (attempt + 1)));
          continue;
        }
        throw error;
      }
    }
  }

  private openOnce(): Promise<void> {
    this.connId += 1;
    const connId = this.connId;
    const socket = this.createSocket(buildSocketUrl(this.creds.live_id, connId, this.creds.client_secret, this.wsBase));
    this.socket = socket;
    const initSeq = this.nextSeq();

    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const finish = (error?: unknown) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (error) {
          try { socket.close(); } catch { /* already closed */ }
          reject(error);
        } else {
          resolve();
        }
      };
      const timer = setTimeout(() => finish(viduError('CONN_INIT_TIMEOUT')), INIT_TIMEOUT_MS);

      socket.addEventListener('open', () => {
        socket.send(JSON.stringify(envelope(MSG.CONN_INIT, this.creds.live_id, connId, initSeq, { conn_init: { version: 1 } })));
      });
      socket.addEventListener('message', (event) => {
        const message = parseMessage(event.data);
        if (!message) return;
        if (!settled && message.type === MSG.CONN_INIT_ACK) {
          const ack = (message.payload?.conn_init_ack ?? {}) as { success?: unknown; error_code?: unknown; error_msg?: unknown };
          if (ack.success === true) finish();
          else finish(viduError(typeof ack.error_code === 'string' && ack.error_code ? ack.error_code : 'LIVE_CONN_INIT_FAILED',
            typeof ack.error_msg === 'string' ? ack.error_msg : ''));
          return;
        }
        this.handleMessage(message);
      });
      socket.addEventListener('close', (event) => {
        if (!settled) {
          finish(viduError(event?.code === 4409 ? 'CONN_VERSION_STALE' : 'REALTIME_CONNECTION_FAILED'));
          return;
        }
        if (socket === this.socket) void this.handleUnexpectedClose(event?.code);
      });
      socket.addEventListener('error', () => {
        if (!settled) finish(viduError('REALTIME_CONNECTION_FAILED'));
      });
    });
  }

  private handleMessage(message: ViduEnvelope) {
    if (message.type === MSG.EDITING_RESULT) {
      const msg = (message.payload?.msg ?? {}) as { success?: unknown; code?: unknown; message?: unknown; source?: unknown };
      const pending = this.pending.get(message.seq_id);
      if (!pending) return;
      this.pending.delete(message.seq_id);
      clearTimeout(pending.timer);
      if (msg.success === true) pending.resolve();
      else pending.reject(viduError(typeof msg.code === 'string' && msg.code ? msg.code : 'EDITING_FAILED',
        typeof msg.message === 'string' ? msg.message : ''));
      return;
    }
    if (message.type === MSG.SERVER_HANGUP) {
      const hangup = (message.payload?.hangup ?? {}) as { hangup_reason?: unknown };
      this.end(typeof hangup.hangup_reason === 'string' ? hangup.hangup_reason : 'server_hangup');
    }
  }

  private async handleUnexpectedClose(code?: number) {
    if (this.closedByUs || this.ended) return;
    // 4001: a newer connection replaced this one — never auto-reconnect.
    if (code === 4001) {
      this.end('CONN_REPLACED');
      return;
    }
    // The platform keeps the live for a 15 s reconnection grace period.
    if (!this.reconnectDeadline) this.reconnectDeadline = Date.now() + RECONNECT_GRACE_MS;
    while (!this.closedByUs && !this.ended && Date.now() < this.reconnectDeadline) {
      try {
        await this.openOnce();
        this.reconnectDeadline = 0;
        return;
      } catch (error) {
        const errCode = (error as { code?: string })?.code;
        if (errCode === 'LIVE_ENDED' || errCode === 'LIVE_CONN_INIT_FAILED') break;
        await new Promise((r) => setTimeout(r, 1500));
      }
    }
    this.end('SESSION_DISCONNECTED');
  }

  private end(reason: string) {
    if (this.ended) return;
    this.ended = true;
    this.rejectAllPending(viduError('SESSION_ENDED', reason));
    this.events.onEnded?.(reason);
  }

  private rejectAllPending(error: unknown) {
    for (const [, pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
  }

  /** Type 19 update; resolves when the matching type 104 reports success. */
  update(editing: ViduEditing): Promise<void> {
    const socket = this.socket;
    if (!socket || socket.readyState !== 1 || this.ended) return Promise.reject(viduError('SESSION_DISCONNECTED'));
    const seq = this.nextSeq();
    return new Promise<void>((resolve, reject) => {
      // No automatic resend on timeout (the docs warn against it).
      const timer = setTimeout(() => {
        this.pending.delete(seq);
        reject(viduError('EDITING_RESULT_TIMEOUT'));
      }, UPDATE_TIMEOUT_MS);
      this.pending.set(seq, { resolve, reject, timer });
      socket.send(JSON.stringify(envelope(MSG.EDITING_UPDATE, this.creds.live_id, this.connId, seq, editingPayload(editing))));
    });
  }

  /** Send hangup (type 5) and close. Safe to call more than once. */
  hangup() {
    const socket = this.socket;
    this.closedByUs = true;
    this.rejectAllPending(viduError('SESSION_ENDED', 'user_hangup'));
    if (socket && socket.readyState === 1) {
      try {
        socket.send(JSON.stringify(envelope(MSG.HANGUP, this.creds.live_id, this.connId, this.nextSeq(), { hangup: { hangup_reason: 'user_hangup' } })));
      } catch { /* closing anyway */ }
    }
    try { socket?.close(1000, 'user_hangup'); } catch { /* already closed */ }
    this.socket = null;
  }
}

export function parseMessage(data: unknown): ViduEnvelope | null {
  if (typeof data !== 'string') return null;
  try {
    const value = JSON.parse(data);
    if (!value || typeof value !== 'object' || typeof value.type !== 'number') return null;
    return { payload: {}, ...value } as ViduEnvelope;
  } catch {
    return null;
  }
}

// ── RTC media (Alibaba Cloud RTC, Vidu's default managed provider) ────────────

export interface RtcMedia {
  join(): Promise<void>;
  leave(): Promise<void>;
}

export type DiagEvent = { t: number; e: string; d?: string };

export interface RtcOptions {
  creds: ViduSessionCredentials;
  output: HTMLVideoElement;
  cameraDeviceId?: string;
  /** The app's own camera track (1280x720). Handed to the SDK so it sends this exact feed. */
  cameraTrack?: MediaStreamTrack;
  /** Diagnostic timeline hook (no secrets). */
  onEvent?: (name: string, detail?: unknown) => void;
  width: number;
  height: number;
  frameRate: number;
  onDisconnected?: (reason: string) => void;
}

/** True when `token` is Alibaba's base64-encoded JSON join token. */
export function isSingleParameterToken(token: string) {
  try {
    const decoded = JSON.parse(atob(token.replace(/-/g, '+').replace(/_/g, '/')));
    return Boolean(decoded && typeof decoded === 'object' && (decoded.appid || decoded.appId) && decoded.token);
  } catch {
    return false;
  }
}

export async function createAliRtcMedia(options: RtcOptions): Promise<RtcMedia> {
  const { creds, output } = options;
  if (creds.rtc.provider && creds.rtc.provider !== 'artc') {
    throw viduError('RTC_PROVIDER_UNSUPPORTED', `Unsupported RTC provider: ${creds.rtc.provider}`);
  }
  const sdk = await import('aliyun-rtc-sdk').catch(() => { throw viduError('SDK_LOAD_FAILED'); });
  const AliRtcEngine = sdk.default;
  const engine = AliRtcEngine.getInstance();
  let left = false;

  const attachRender = (uid: string, videoTrack: number) => {
    if (uid !== creds.render_uid) return; // Never show our own (unedited) stream.
    if (videoTrack === sdk.AliRtcVideoTrack.AliRtcVideoTrackNo) {
      engine.setRemoteViewConfig(null, uid, sdk.AliRtcVideoTrack.AliRtcVideoTrackCamera);
      return;
    }
    engine.setRemoteViewConfig(output, uid, sdk.AliRtcVideoTrack.AliRtcVideoTrackCamera);
  };

  const ev = options.onEvent ?? (() => {});
  const role = (uid: string) => (uid === creds.render_uid ? 'render' : uid === creds.rtc.user_id ? 'self' : 'other');
  engine.on('remoteTrackAvailableNotify', (uid: string, audioTrack: number, videoTrack: number) => {
    ev('remote_track', { who: role(uid), audioTrack, videoTrack });
    attachRender(uid, videoTrack);
  });
  engine.on('remoteUserOnLineNotify', (uid: string) => ev('remote_online', { who: role(uid) }));
  engine.on('remoteUserOffLineNotify', (uid: string, reason: unknown) => ev('remote_offline', { who: role(uid), reason }));
  engine.on('videoPublishStateChanged', (oldState: number, newState: number) => ev('publish_state', { from: oldState, to: newState }));
  engine.on('videoSubscribeStateChanged', (uid: string, oldState: number, newState: number) =>
    ev('subscribe_state', { who: role(uid), from: oldState, to: newState }));
  engine.on('bye', (code: number) => { ev('bye', { code }); if (!left) options.onDisconnected?.(`RTC_BYE_${code}`); });
  engine.on('connectionStatusChange', (status: number, reason: unknown) => {
    ev('connection', { status, reason });
    if (!left && status === sdk.AliRtcConnectionStatus.AliRtcConnectionStatusFailed) options.onDisconnected?.('RTC_CONNECTION_FAILED');
  });
  engine.on('authInfoWillExpire', () => { /* Sessions are shorter than the token lifetime. */ });

  return {
    async join() {
      // Video only: no microphone, no remote audio.
      engine.setDefaultSubscribeAllRemoteAudioStreams(false);
      engine.subscribeAllRemoteAudioStreams(false);
      await engine.publishLocalAudioStream(false);
      await engine.setCameraCapturerConfiguration({
        deviceId: options.cameraDeviceId || undefined,
        width: options.width,
        height: options.height,
        frameRate: options.frameRate,
      });
      // Open the camera now. Setting the capture config alone does NOT start capture;
      // without this the room is joined with no video and Vidu edits nothing but
      // the reference image.
      try {
        await engine.startPreview();
      } catch (error) {
        const name = (error as { name?: string })?.name;
        throw viduError(name === 'NotReadableError' ? 'CAMERA_IN_USE' : 'CAMERA_START_FAILED', (error as Error)?.message ?? '');
      }
      if (!engine.isCameraOn()) throw viduError('CAMERA_START_FAILED', 'camera did not open');
      ev('camera_on', { sdkDevice: engine.getCurrentCameraDeviceId() === options.cameraDeviceId ? 'selected' : 'other' });
      // startPreview opens the default camera at the browser's default size (often 640x480)
      // and ignores the capture config. Hand the SDK the app's own 1280x720 track instead,
      // which is also the camera picked in the app.
      const track = options.cameraTrack;
      try {
        if (track && track.readyState === 'live') {
          await engine.switchCamera(options.cameraDeviceId, track as MediaStreamVideoTrack);
          const settings = track.getSettings();
          ev('camera_track', { width: settings.width, height: settings.height, fps: settings.frameRate });
        } else if (options.cameraDeviceId && engine.getCurrentCameraDeviceId() !== options.cameraDeviceId) {
          await engine.switchCamera(options.cameraDeviceId);
          ev('camera_switched', {});
        }
      } catch (error) {
        ev('camera_switch_failed', { message: String((error as Error)?.message ?? '').slice(0, 120) });
      }
      await engine.publishLocalVideoStream(true);
      if (creds.rtc.token_expire_at && creds.rtc.token_expire_at * 1000 < Date.now()) {
        throw viduError('RTC_TOKEN_EXPIRED');
      }
      // Alibaba accepts two token forms: a "single-parameter" token (base64 JSON
      // that already holds appid/channel/user/nonce/timestamp) passed as a string,
      // or a signature token passed with the separate fields. Vidu's docs don't
      // say which one it issues, so detect it and fall back to the other form.
      const authInfo = {
        appId: creds.rtc.app_id,
        channelId: creds.rtc.channel_id,
        userId: creds.rtc.user_id,
        token: creds.rtc.token,
        timestamp: creds.rtc.token_expire_at,
        nonce: '',
      };
      const attempts: Array<() => Promise<void>> = isSingleParameterToken(creds.rtc.token)
        ? [() => engine.joinChannel(creds.rtc.token, creds.rtc.user_id), () => engine.joinChannel(authInfo, creds.rtc.user_id)]
        : [() => engine.joinChannel(authInfo, creds.rtc.user_id), () => engine.joinChannel(creds.rtc.token, creds.rtc.user_id)];
      // Report the error of the form we expected to work (the first attempt).
      let firstError: unknown = null;
      let joined = false;
      for (const attempt of attempts) {
        try {
          await attempt();
          joined = true;
          ev('joined', { form: attempts.indexOf(attempt) === 0 ? 'preferred' : 'fallback' });
          break;
        } catch (error) {
          ev('join_failed', { code: (error as { code?: unknown })?.code });
          firstError ??= error;
          try { await engine.leaveChannel(); } catch { /* not joined */ }
        }
      }
      if (joined) {
        // Wait briefly for the camera stream to be published into the room.
        const deadline = Date.now() + 8000;
        while (!engine.isLocalVideoStreamPublished() && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 200));
        }
        ev('published', { cameraOn: engine.isCameraOn(), published: engine.isLocalVideoStreamPublished() });
        if (!engine.isCameraOn() || !engine.isLocalVideoStreamPublished()) {
          throw viduError('CAMERA_NOT_PUBLISHED', 'camera video was not sent to the live room');
        }
      }
      if (!joined) {
        const sdkError = firstError as { code?: unknown; errorCode?: unknown; message?: unknown; reason?: unknown };
        const sdkCode = sdkError?.code ?? sdkError?.errorCode;
        throw viduError('RTC_JOIN_FAILED', String(sdkError?.message ?? sdkError?.reason ?? ''), {
          sdkCode: typeof sdkCode === 'number' || typeof sdkCode === 'string' ? String(sdkCode) : undefined,
        });
      }
    },
    async leave() {
      if (left) return;
      left = true;
      try { await engine.stopPreview?.(); } catch { /* not previewing */ }
      try { await engine.leaveChannel(); } catch { /* already left */ }
      try { await engine.destroy(); } catch { /* already destroyed */ }
    },
  };
}

// ── Full session ──────────────────────────────────────────────────────────────

export interface ViduLiveSession {
  liveId: string;
  timeline: () => DiagEvent[];
  update(editing: ViduEditing): Promise<void>;
  disconnect(): Promise<void>;
}

export async function connectViduLive(options: RtcOptions & {
  onEnded?: (reason: string) => void;
  createMedia?: (options: RtcOptions) => Promise<RtcMedia>;
  createSocket?: SocketFactory;
}): Promise<ViduLiveSession> {
  let disconnected = false;
  let media: RtcMedia | null = null;
  const started = Date.now();
  const events: DiagEvent[] = [];
  const record = (name: string, detail?: unknown) => {
    if (events.length >= 120) return;
    let d: string | undefined;
    try { d = detail === undefined ? undefined : JSON.stringify(detail).slice(0, 200); } catch { d = undefined; }
    events.push({ t: Date.now() - started, e: name.slice(0, 40), d });
    options.onEvent?.(name, detail);
  };
  const ended = (reason: string) => {
    if (disconnected) return;
    options.onEnded?.(reason);
  };
  const control = new ViduControlChannel(options.creds, {
    onEnded: (reason) => { record('ended', { reason }); ended(reason); },
  }, options.createSocket);
  const disconnect = async () => {
    if (disconnected) return;
    disconnected = true;
    // Order from the docs: hangup → stop capture / leave RTC → close WS.
    control.hangup();
    await media?.leave();
  };
  try {
    record('ws_connecting');
    await control.connect();
    record('ws_ready');
    media = await (options.createMedia ?? createAliRtcMedia)({
      ...options,
      onEvent: record,
      onDisconnected: (reason) => { record('rtc_disconnected', { reason }); ended(reason); },
    });
    await media.join();
    record('rtc_ready');
  } catch (error) {
    record('start_failed', { code: (error as { code?: unknown })?.code });
    await disconnect();
    if (error && typeof error === 'object') Object.assign(error, { timeline: events.slice() });
    throw error;
  }
  return {
    liveId: options.creds.live_id,
    timeline: () => events.slice(),
    update: (editing) => { record('update', { images: editing.images?.length ?? 0 }); return control.update(editing); },
    disconnect,
  };
}
