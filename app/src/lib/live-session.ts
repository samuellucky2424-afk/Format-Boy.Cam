import type { ViduLiveSession } from './vidu-live';

export type LiveSession = ViduLiveSession;

export type LivePhase = 'idle' | 'starting' | 'live' | 'stopping' | 'stop-pending';

// Module lifetime deliberately survives route changes. A rejected stop must keep
// the exact SDK object (and its opaque credentials) available for Retry Stop.
export class LiveSessionOwner {
  session: LiveSession | null = null;
  cancelled = false;
  attempt = 0;
  private phase: LivePhase = 'idle';
  private listeners = new Set<() => void>();
  private stream: MediaStream | null = null;
  private startFinished: Promise<void> = Promise.resolve();
  private finishStarting: (() => void) | null = null;
  private stopping: Promise<void> | null = null;
  private cleanup: (() => Promise<void>) | null = null;

  getSnapshot = () => this.phase;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };
  private publish(phase: LivePhase) {
    this.phase = phase;
    this.listeners.forEach((listener) => listener());
  }
  begin() {
    if (this.phase !== 'idle') return false;
    this.cancelled = false;
    this.attempt++;
    this.startFinished = new Promise((resolve) => { this.finishStarting = resolve; });
    this.publish('starting');
    return true;
  }
  own(stream: MediaStream) {
    this.stream = stream;
    if (this.cancelled) stream.getTracks().forEach((track) => track.stop());
  }
  onCleanup(cleanup: () => Promise<void>) { this.cleanup = cleanup; }
  attach(session: LiveSession) { this.session = session; }
  finishStart(live: boolean) {
    this.finishStarting?.();
    this.finishStarting = null;
    if (live && !this.cancelled) this.publish('live');
  }
  stop(): Promise<void> {
    if (this.stopping) return this.stopping;
    if (this.phase === 'idle') return Promise.resolve();
    this.cancelled = true;
    this.publish('stopping');
    this.stream?.getTracks().forEach((track) => track.stop());
    this.stopping = (async () => {
      await this.startFinished;
      try {
        await this.session?.disconnect();
        this.session = null; // Only a confirmed stop releases the SDK object.
        try {
          await this.cleanup?.();
        } catch {
          throw Object.assign(new Error(), { code: 'APP_SESSION_STOP_PENDING' });
        }
        this.cleanup = null;
        this.publish('idle');
      } catch (error) {
        this.publish('stop-pending');
        throw error;
      } finally {
        this.stream?.getTracks().forEach((track) => track.stop());
        this.stream = null;
        this.stopping = null;
      }
    })();
    return this.stopping;
  }
}

export const liveSession = new LiveSessionOwner();

const CODE_PATTERN = /^[A-Z0-9_]{1,64}$/;

export function liveDiagnostic(error: unknown) {
  const value = error as { code?: unknown; name?: unknown; status?: unknown; cause?: { code?: unknown; name?: unknown } } | null;
  const candidates = [value?.code, value?.cause?.code, value?.name, value?.cause?.name];
  const rawCode = candidates.find((candidate) => typeof candidate === 'string' && CODE_PATTERN.test(candidate));
  return {
    code: typeof rawCode === 'string' ? rawCode : 'LIVE_ERROR',
    status: typeof value?.status === 'number' ? value.status : undefined,
  };
}

function safeErrorDetail(error: unknown): string | undefined {
  const message = error instanceof Error ? error.message.trim() : '';
  if (!message || message === 'Error') return undefined;
  if (/bearer|token|secret|api[_ -]?key|authorization/i.test(message)) return undefined;
  return message.replace(/vidu/gi, 'live video').slice(0, 180);
}

const PUBLIC_CODES: Record<string, string> = {
  VIDU_API_KEY_MISSING: 'LIVE_NOT_CONFIGURED',
  VIDU_API_KEY_REJECTED: 'LIVE_KEY_REJECTED',
  VIDU_UNAVAILABLE: 'LIVE_UNAVAILABLE',
};

function shownCode(code: string) {
  return PUBLIC_CODES[code] || code;
}

export function liveErrorMessage(error: unknown) {
  const { code, status } = liveDiagnostic(error);
  const messages: Record<string, string> = {
    APP_SESSION_REQUIRED: 'The app session is no longer active. Stop, then start a new session.',
    REALTIME_SETUP_REQUIRED: 'Live video needs a server update. Contact support with REALTIME_SETUP_REQUIRED.',
    SESSION_STOP_PENDING: 'Stop is unconfirmed. Retry Stop; usage and refunds may remain pending.',
    APP_SESSION_STOP_PENDING: 'The live session stopped, but the app session could not close. Use Retry Stop to finish.',
    SDK_LOAD_FAILED: 'Could not load the live video component. Reinstall or update the app.',
    OUTPUT_TIMEOUT: 'No video frame arrived. Check the camera and network, then try again.',
    APP_LOGIN_REQUIRED: 'Sign in again before starting.',
    APP_ORIGIN_MISSING: 'Configure the application origins in server settings.',
    VIDU_API_KEY_MISSING: 'Live video is not configured on the server.',
    TOO_MANY_IMAGES: 'Mixed mode can use up to 2 images in total. Remove one and try again.',
    NO_SCENES: 'Add at least one scene with a description or image.',
    PROMPT_TOO_LONG: 'The scene descriptions are too long. Shorten them and try again.',
    VIDU_API_KEY_REJECTED: 'The live video key on the server was rejected. The server administrator needs to update VIDU_API_KEY.',
    VIDU_CREDIT_INSUFFICIENT: 'Live video is temporarily unavailable (provider account balance). Contact support.',
    VIDU_CONCURRENCY_LIMIT: 'Live video is busy right now. Wait a moment and try again.',
    VIDU_UPLOAD_FAILED: 'The reference image could not be uploaded. Try another image.',
    VIDU_MODEL_MISMATCH: 'The live service started the wrong model. Try again.',
    CAMERA_IN_USE: 'Your camera is being used by another app (OBS, Zoom, Teams, a browser tab). Close it and press Start again.',
    CAMERA_START_FAILED: 'The camera could not start for live video. Pick another camera or restart the app.',
    CAMERA_NOT_PUBLISHED: 'Your camera video could not be sent to the live service. Check your network and try again.',
    RTC_JOIN_FAILED: 'Could not join the live video room. Try again; if it keeps failing, send support this code.',
    RTC_TOKEN_EXPIRED: 'The live video credentials expired before connecting. Try Start again.',
    RTC_CONNECTION_FAILED: 'The live video connection dropped. Start a new session.',
    RTC_PROVIDER_UNSUPPORTED: 'The live video room type is not supported by this app version.',
    CONN_INIT_TIMEOUT: 'The live service did not answer. Try Start again.',
    LIVE_CONN_INIT_FAILED: 'The live service could not open the session. Try Start again.',
    NOT_READY: 'The live service is still warming up. Try Start again in a moment.',
    SIP_READY_TIMEOUT: 'The live service took too long to get ready. Try Start again.',
    LIVE_ENDED: 'The live session already ended. Start a new session.',
    CONN_REPLACED: 'This session was opened somewhere else.',
    EDITING_RESULT_TIMEOUT: 'The effect update was sent, but no result came back yet.',
    EDITING_PARAM_INVALID: 'The effect settings were rejected. Try another image.',
    audit_violation: 'The live session was ended by content review. Use a different image.',
    RATE_LIMIT_UNAVAILABLE: 'The start service is temporarily unavailable.',
    VIDEO_PLAYBACK_BLOCKED: 'Playback was blocked. Allow muted video playback and try again.',
    VIDEO_PLAYBACK_FAILED: 'The output video could not play. Check the video element and try again.',
    CAMERA_UNAVAILABLE: 'The camera needs permission and HTTPS or localhost.',
    BILLING_UNAVAILABLE: 'The session stopped because billing could not be verified. Stop confirmation may be pending.',
    REALTIME_CONNECTION_FAILED: 'The live connection could not stay open. Try Start again.',
    INVALID_TOKEN_RESPONSE: 'The live session response was incomplete. Try Start again.',
    MEDIA_STREAM_ENDED: 'The camera stopped before the session could connect.',
    SESSION_DISCONNECTED: 'The live session disconnected. Start a new session.',
    SESSION_ENDED: 'The live video provider ended the session. Start a new session.',
    IMAGE_UNAVAILABLE: 'The reference image could not be loaded.',
    PLAN_EXPIRED: 'Your access plan has expired. Choose a plan to keep streaming.',
    REFERENCE_IMAGE_INVALID: 'Use a JPEG, PNG, or WebP reference image under 10 MB.',
  };
  const statuses: Record<number, string> = {
    400: 'The live session request was rejected.',
    401: 'The live video key on the server was rejected. The server administrator needs to create a new key and update the server settings.',
    402: 'Not enough credits to start. Check your access plan and credit balance.',
    403: 'Live video access was denied. Check the account and allowed origins.',
    409: 'Start an app session first, then try again.',
    429: 'The start limit was reached. Wait before trying again.',
    502: 'The live session could not be created. Try again shortly.',
    503: 'Live sessions are currently unavailable.',
  };
  const known = messages[code] || (status ? statuses[status] : undefined);
  const text = known || safeErrorDetail(error) || 'The live session could not be completed.';
  const sdkCode = (error as { sdkCode?: unknown } | null)?.sdkCode;
  const rtc = typeof sdkCode === 'string' && /^[\w-]{1,32}$/.test(sdkCode) ? `, RTC ${sdkCode}` : '';
  return `${text} (${shownCode(code)}${status ? `, HTTP ${status}` : ''}${rtc})`;
}
