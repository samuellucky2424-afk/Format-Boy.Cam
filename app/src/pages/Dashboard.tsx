import { useState, useRef, useEffect, useCallback, useSyncExternalStore } from 'react';
import { useNavigate } from 'react-router-dom';
import { Upload, Play, Square, Zap, Monitor, Plus, Coins, Minus, X, Settings, Eye, EyeOff, Camera } from 'lucide-react';
import { toast } from 'sonner';
import { useAuth } from '@/context/AuthContext';
import { useApp } from '@/context/AppContext';
import { apiFetch } from '@/lib/api-client';
import { ROUTES } from '@/lib/routes';
import { VirtualCameraService } from '@/services/VirtualCameraService';
import { isFiniteNumber } from '@/lib/utils';
import { supabase } from '@/lib/supabase';
import { liveSession, liveDiagnostic, liveErrorMessage } from '@/lib/live-session';
import { connectViduLive, type ViduSessionCredentials } from '@/lib/vidu-live';
import { buildMixedEditing, editingFor, fileToDataUrl, sceneIsComplete } from '@/lib/vidu-input';
import type { ViduEditing } from '@/lib/vidu-live';
import { MixedModeButton, type MixedScene } from '@/components/MixedModeButton';
import { prepareReferenceImage } from '@/lib/reference-image';
import { ThemeToggle } from '@/components/ThemeToggle';

const PREVIEW_WINDOW_NAME = 'format-boy-preview';
const PREVIEW_WINDOW_FEATURES = 'popup=yes,width=1280,height=720,minWidth=640,minHeight=360,resizable=yes,scrollbars=no';
// Camera capture sent to Vidu S3; the selected quality sets the output resolution.
const LIVE_CAPTURE_WIDTH = 1280;
const LIVE_CAPTURE_HEIGHT = 720;
const LIVE_CAPTURE_FPS = 30;
const LIVE_FIRST_FRAME_TIMEOUT_MS = 30_000;

function isVirtualCameraSource(device: MediaDeviceInfo) {
  const label = device.label.toLowerCase();
  return label.includes('call me') || label.includes('format-boy cam') || label.includes('windows virtual camera');
}

function getPreferredCameraId(devices: MediaDeviceInfo[]) {
  const builtin = devices.find((device) => {
    const label = device.label.toLowerCase();
    return label.includes('integrated') ||
      label.includes('built-in') ||
      label.includes('facetime') ||
      label.includes('internal');
  });

  return builtin?.deviceId || devices[0]?.deviceId || '';
}

async function apiRequest<T>(endpoint: string, options?: RequestInit): Promise<T> {
  const response = await apiFetch(endpoint, {
    retries: options?.method === 'POST' ? 0 : undefined,
    ...options,
    headers: {
      'Content-Type': 'application/json',
      ...options?.headers,
    },
  });
  if (!response.ok) {
    const errorData = await response.json().catch(() => ({}));
    throw Object.assign(new Error(errorData.error || errorData.message || `API Error: ${response.statusText}`), {
      code: errorData.code, status: response.status,
    });
  }
  return response.json();
}

async function viduRequest<T>(op: 'create' | 'image' | 'status', userId: string, init?: RequestInit, query: Record<string, string> = {}): Promise<T> {
  const { data: { session } } = await supabase.auth.getSession();
  if (!session) throw Object.assign(new Error(), { code: 'APP_LOGIN_REQUIRED', status: 401 });
  const params = new URLSearchParams({ op, userId, ...query });
  return apiRequest<T>(`/vidu?${params}`, {
    ...init,
    headers: { Authorization: `Bearer ${session.access_token}`, ...init?.headers },
  });
}

function emitElectronLog(level: 'log' | 'info' | 'warn' | 'error', message: string, data?: unknown) {
  try {
    if (typeof window !== 'undefined' && typeof window.require !== 'undefined') {
      const { ipcRenderer } = window.require('electron');
      ipcRenderer.send('renderer-log', { level, message, data });
    }
  } catch {
    // Ignore logging bridge failures.
  }
}


function Dashboard() {
  const { user } = useAuth();
  const { credits, access, setCredits, setSessionStatus } = useApp();
  const navigate = useNavigate();
  const phase = useSyncExternalStore(liveSession.subscribe, liveSession.getSnapshot);
  const isStreaming = phase === 'live';
  const isLoading = phase === 'starting';
  const isStopping = phase === 'stopping';
  const stopPending = phase === 'stop-pending';
  const mountedRef = useRef(true);
  const [isObsMode, setIsObsMode] = useState(false);
  const [isGhostMode, setIsGhostMode] = useState(false);
  const [uploadedImage, setUploadedImage] = useState<File | null>(null);
  const uploadedImageRef = useRef<File | null>(null);
  const [uploadedImagePreview, setUploadedImagePreview] = useState<string | null>(null);
  useEffect(() => {
    if (!uploadedImage) { setUploadedImagePreview(null); return; }
    const url = URL.createObjectURL(uploadedImage);
    setUploadedImagePreview(url);
    return () => URL.revokeObjectURL(url);
  }, [uploadedImage]);
  const imageSelectionRef = useRef(0);
  const [cameraDevices, setCameraDevices] = useState<MediaDeviceInfo[]>([]);
  const [selectedCameraId, setSelectedCameraId] = useState<string>('');
  const [cameraDiscoveryMessage, setCameraDiscoveryMessage] = useState('Finding cameras...');
  // Single effect = character replacement from one photo. Mixed mode = several scenes in one update.
  const [effectMode, setEffectMode] = useState<'single' | 'mixed'>('single');
  const effectModeRef = useRef<'single' | 'mixed'>('single');
  const [mixedScenes, setMixedScenes] = useState<MixedScene[]>([]);
  const mixedScenesRef = useRef<MixedScene[]>([]);
  const [sendingMixed, setSendingMixed] = useState(false);
  const uploadedUrisRef = useRef(new WeakMap<File, string>());
  const fileInputRef = useRef<HTMLInputElement>(null);
  const webcamVideoRef = useRef<HTMLVideoElement>(null);
  const outputVideoRef = useRef<HTMLVideoElement>(null);
  const liveSessionIdRef = useRef<string | null>(null);
  const webcamStreamRef = useRef<MediaStream | null>(null);
  const virtualCameraRef = useRef<VirtualCameraService | null>(null);
  const pollIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const previewWindowRef = useRef<Window | null>(null);

  const POLLING_INTERVAL = 1000;

  const getPreviewUrl = useCallback(() => {
    const previewUrl = new URL(window.location.href);
    previewUrl.hash = '/preview';
    return previewUrl.toString();
  }, []);

  const closeObsPreviewWindow = useCallback((updateState = true) => {
    const previewWindow = previewWindowRef.current;

    if (previewWindow && !previewWindow.closed) {
      previewWindow.close();
    }

    previewWindowRef.current = null;

    if (updateState) {
      setIsObsMode(false);
    }
  }, []);

  const openObsPreviewWindow = useCallback(() => {
    const existingWindow = previewWindowRef.current;

    if (existingWindow && !existingWindow.closed) {
      existingWindow.focus();
      setIsObsMode(true);
      return;
    }

    const previewWindow = window.open(
      getPreviewUrl(),
      PREVIEW_WINDOW_NAME,
      PREVIEW_WINDOW_FEATURES
    );

    if (!previewWindow) {
      toast.error('Could not open the OBS preview window.');
      return;
    }

    previewWindowRef.current = previewWindow;
    previewWindow.focus();
    setIsObsMode(true);
    toast.success('OBS can now capture the "CALL ME preview" window.');
  }, [getPreviewUrl]);

  const handleObsPreviewToggle = useCallback(() => {
    if (previewWindowRef.current && !previewWindowRef.current.closed) {
      closeObsPreviewWindow();
      return;
    }

    openObsPreviewWindow();
  }, [closeObsPreviewWindow, openObsPreviewWindow]);

  const handleGhostModeToggle = useCallback(() => {
    const newValue = !isGhostMode;
    setIsGhostMode(newValue);
    
    if (typeof window.require !== 'undefined') {
      const { ipcRenderer } = window.require('electron');
      ipcRenderer.send('toggle-capture-protection', { isProtected: newValue });
      
      if (newValue) {
        toast.success("Ghost Mode ON: App is now invisible to OBS Display Capture");
      } else {
        toast.info("Ghost Mode OFF: App is visible again");
      }
    }
  }, [isGhostMode]);

  const handleWindowControl = (action: 'minimize' | 'maximize' | 'close') => {
    if (typeof window.require !== 'undefined') {
      const { ipcRenderer } = window.require('electron');
      ipcRenderer.send(`window-${action}`);
    }
  };

  const startVirtualCamera = useCallback((video: HTMLVideoElement | null) => {
    if (!video) {
      return;
    }

    if (!virtualCameraRef.current) {
      virtualCameraRef.current = new VirtualCameraService();
    }

    void virtualCameraRef.current.start(video).catch((error) => {
      console.error('Virtual camera start error:', error);
    });
  }, []);

  const stopVirtualCamera = useCallback(() => {
    virtualCameraRef.current?.stop();
    virtualCameraRef.current = null;
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (pollIntervalRef.current) clearInterval(pollIntervalRef.current);
      void liveSession.stop().catch(() => {
        toast.error('Stop is pending. Return to the camera to Retry Stop.', {
          id: 'live-stop-pending',
          duration: Infinity,
          action: { label: 'Retry Stop', onClick: () => { void liveSession.stop().catch(() => {}); } },
        });
      });
      webcamStreamRef.current?.getTracks().forEach((track) => track.stop());
      stopVirtualCamera();
      closeObsPreviewWindow(false);
    };
  }, [closeObsPreviewWindow, stopVirtualCamera, user?.id]);

  useEffect(() => {
    setSessionStatus(isStreaming ? 'LIVE' : 'IDLE');
  }, [isStreaming, setSessionStatus]);

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && isObsMode) {
        closeObsPreviewWindow();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [closeObsPreviewWindow, isObsMode]);

  useEffect(() => {
    const intervalId = window.setInterval(() => {
      if (previewWindowRef.current && previewWindowRef.current.closed) {
        previewWindowRef.current = null;
        setIsObsMode(false);
      }
    }, 500);

    return () => window.clearInterval(intervalId);
  }, []);

  useEffect(() => {
    const mediaDevices = navigator.mediaDevices;
    let isCancelled = false;

    if (!mediaDevices?.enumerateDevices || !mediaDevices?.getUserMedia) {
      setCameraDiscoveryMessage('Camera access is unavailable');
      return;
    }

    const applyCameraList = (devices: MediaDeviceInfo[]) => {
      const videoDevices = devices
        .filter((device) => device.kind === 'videoinput')
        .filter((device) => !isVirtualCameraSource(device));

      if (!isCancelled) {
        setCameraDevices(videoDevices);
        setCameraDiscoveryMessage(videoDevices.length > 0 ? '' : 'No camera detected');
        setSelectedCameraId((currentCameraId) => {
          const selectedStillAvailable = videoDevices.some(
            (device) => device.deviceId === currentCameraId
          );
          return selectedStillAvailable ? currentCameraId : getPreferredCameraId(videoDevices);
        });
      }

      return videoDevices;
    };

    const enumerateCameras = async () => {
      const devices = await mediaDevices.enumerateDevices();
      return {
        allVideoDevices: devices.filter((device) => device.kind === 'videoinput'),
        selectableCameras: applyCameraList(devices)
      };
    };

    const refreshCameras = async () => {
      try {
        await enumerateCameras();
      } catch (error) {
        console.error('Failed to enumerate cameras:', error);
        if (!isCancelled) {
          setCameraDevices([]);
          setSelectedCameraId('');
          setCameraDiscoveryMessage('Could not load cameras');
        }
      }
    };

    const initializeCameras = async () => {
      try {
        const initialResult = await enumerateCameras();
        const permissionIsNeeded =
          initialResult.allVideoDevices.length === 0 ||
          initialResult.allVideoDevices.some((device) => !device.label);

        if (!permissionIsNeeded) {
          return;
        }

        // Request camera access only from Start. Labels are refreshed after
        // permission is granted; opening the dashboard does not start capture.
        if (!isCancelled) {
          setCameraDiscoveryMessage('Press Start to allow camera access');
        }
      } catch (error) {
        console.error('Failed to initialize cameras:', error);
        if (!isCancelled) {
          setCameraDevices([]);
          setSelectedCameraId('');
          setCameraDiscoveryMessage('Could not load cameras');
        }
      }
    };

    const handleDeviceChange = () => {
      void refreshCameras();
    };

    void initializeCameras();
    mediaDevices.addEventListener('devicechange', handleDeviceChange);

    return () => {
      isCancelled = true;
      mediaDevices.removeEventListener('devicechange', handleDeviceChange);
    };
  }, []);

    useEffect(() => {
    if (isStreaming && outputVideoRef.current) {
      outputVideoRef.current.play().catch((err) => console.error('Play failed after streaming activated:', err));
    }
  }, [isStreaming]);

    const playPreviewVideo = useCallback(async (video: HTMLVideoElement | null, context: string) => {
      if (!video) return;

      try {
        await video.play();
      } catch (error) {
        console.error(`${context} play failed:`, error);
      }
    }, []);

  const startWebcam = async () => {
    try {
        const buildVideoConstraints = (): MediaTrackConstraints => {
          const videoConstraints: MediaTrackConstraints = {
            width: { ideal: LIVE_CAPTURE_WIDTH },
            height: { ideal: LIVE_CAPTURE_HEIGHT },
            frameRate: { ideal: LIVE_CAPTURE_FPS, max: LIVE_CAPTURE_FPS }
          };

          if (selectedCameraId) {
            videoConstraints.deviceId = { exact: selectedCameraId };
          } else {
            videoConstraints.facingMode = 'user';
          }

          return videoConstraints;
        };

        const stream = await navigator.mediaDevices.getUserMedia({
          video: buildVideoConstraints(),
          audio: false,
        });

      const [videoTrack] = stream.getVideoTracks();
      if (videoTrack) {
        videoTrack.contentHint = 'motion';
        emitElectronLog('info', '[Live] Camera input ready', videoTrack.getSettings());
      }

      webcamStreamRef.current = stream;
      liveSession.own(stream);
      // Camera labels may have been hidden before this user-granted capture.
      void navigator.mediaDevices.enumerateDevices().then((devices) => {
        if (mountedRef.current) {
          setCameraDevices(devices.filter((device) => device.kind === 'videoinput' && !isVirtualCameraSource(device)));
          setCameraDiscoveryMessage('');
        }
      }).catch(() => {});
      if (webcamVideoRef.current) {
        webcamVideoRef.current.srcObject = stream;
          void playPreviewVideo(webcamVideoRef.current, 'Hidden webcam preview');
      }
      if (outputVideoRef.current) {
        // Never expose the unprocessed camera through the visible output or
        // virtual camera while live video is connecting.
        outputVideoRef.current.pause();
        outputVideoRef.current.srcObject = null;
      }
      return stream;
    } catch (error) {
      console.error('Webcam error:', error);
      toast.error('Failed to access webcam. Please allow camera permissions.');
      return null;
    }
  };

  const stopWebcam = () => {
    if (webcamStreamRef.current) {
      webcamStreamRef.current.getTracks().forEach(track => track.stop());
      webcamStreamRef.current = null;
    }
    if (webcamVideoRef.current) {
      webcamVideoRef.current.srcObject = null;
    }
  };

  /** Upload once per chosen file; Vidu wants its own `ssupload:` URIs in `images`. */
  const uploadReferenceImage = async (file: File, userId: string) => {
    const cached = uploadedUrisRef.current.get(file);
    if (cached) return cached;
    const { dataUrl, width, height } = await fileToDataUrl(file);
    const { uri } = await viduRequest<{ uri: string }>('image', userId, {
      method: 'POST',
      body: JSON.stringify({ userId, image: dataUrl, width, height }),
    });
    uploadedUrisRef.current.set(file, uri);
    return uri;
  };

  /** The full editing state for the current mode (Vidu replaces, never merges). */
  const currentEditing = async (userId: string): Promise<ViduEditing> => {
    if (effectModeRef.current === 'mixed') {
      const scenes = mixedScenesRef.current.filter((scene) =>
        sceneIsComplete({ kind: scene.kind, text: scene.text, hasImage: Boolean(scene.image) }));
      if (scenes.length > 0) {
        const inputs = [];
        for (const scene of scenes) {
          inputs.push({ kind: scene.kind, text: scene.text, imageUri: scene.image ? await uploadReferenceImage(scene.image, userId) : null });
        }
        return buildMixedEditing(inputs);
      }
    }
    const image = uploadedImageRef.current;
    return editingFor(image ? await uploadReferenceImage(image, userId) : null);
  };

  const selectEffectMode = (mode: 'single' | 'mixed') => {
    effectModeRef.current = mode;
    setEffectMode(mode);
  };

  const updateMixedScenes = (scenes: MixedScene[]) => {
    mixedScenesRef.current = scenes;
    setMixedScenes(scenes);
  };

  const sendMixedScenes = async () => {
    selectEffectMode('mixed');
    const session = liveSession.session;
    if (!session || !user?.id) {
      toast.success('Mixed scenes saved. They apply when you press Start.');
      return;
    }
    setSendingMixed(true);
    try {
      await session.update(await currentEditing(user.id));
      toast.success('Mixed scenes applied.');
    } catch (err) {
      emitElectronLog('error', '[Live] Mixed update failed', liveDiagnostic(err));
      toast.error(liveErrorMessage(err));
      throw err;
    } finally {
      if (mountedRef.current) setSendingMixed(false);
    }
  };

  const connectToVidu = async (stream: MediaStream, userId: string) => {
    const attempt = liveSession.attempt;
    const video = outputVideoRef.current;
    if (!video) throw Object.assign(new Error(), { code: 'VIDEO_PLAYBACK_FAILED' });
    const startedAt = Date.now();

    // 1. Reference image (if any) → Vidu upload URI, then create the live on our server.
    const initialImage = uploadedImageRef.current;
    const initialMode = effectModeRef.current;
    const initialScenes = mixedScenesRef.current;
    const editing = await currentEditing(userId);
    if (liveSession.cancelled) return;
    const creds = await viduRequest<ViduSessionCredentials>('create', userId, {
      method: 'POST',
      body: JSON.stringify({ userId, ...editing, resolution: '720p' }),
    });
    if (liveSession.cancelled) return;
    liveSessionIdRef.current = creds.live_id;

    // 2+3. Control WebSocket, then RTC. The RTC SDK opens the camera itself,
    // so release our permission/preview capture first to free the device.
    const cameraDeviceId = stream.getVideoTracks()[0]?.getSettings().deviceId || selectedCameraId;
    stream.getTracks().forEach((track) => track.stop());
    if (webcamVideoRef.current) webcamVideoRef.current.srcObject = null;
    const session = await connectViduLive({
      creds,
      output: video,
      cameraDeviceId,
      width: LIVE_CAPTURE_WIDTH,
      height: LIVE_CAPTURE_HEIGHT,
      frameRate: LIVE_CAPTURE_FPS,
      onEnded: (reason) => {
        if (attempt !== liveSession.attempt || liveSession.cancelled) return;
        emitElectronLog('warn', '[Live] Session ended by provider', {
          reason, elapsedSeconds: Math.floor((Date.now() - startedAt) / 1000),
        });
        if (mountedRef.current) {
          toast.error(liveErrorMessage({ code: reason === 'audit_violation' ? 'audit_violation' : 'SESSION_ENDED' }));
        }
        void handleStop(false);
      },
    });
    liveSession.attach(session);
    if (liveSession.cancelled) return;

    // 4. Wait for the first edited frame from render_uid.
    await new Promise<void>((resolve, reject) => {
      const waitStarted = Date.now();
      const timer = window.setInterval(() => {
        if (liveSession.cancelled) {
          window.clearInterval(timer);
          resolve();
        } else if (video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA && video.videoWidth > 0 && video.videoHeight > 0) {
          window.clearInterval(timer);
          resolve();
        } else if (Date.now() - waitStarted >= LIVE_FIRST_FRAME_TIMEOUT_MS) {
          window.clearInterval(timer);
          reject(Object.assign(new Error(), { code: 'OUTPUT_TIMEOUT' }));
        }
      }, 100);
    });
    if (liveSession.cancelled) return;
    void video.play().catch(() => {});

    // An image chosen while connecting is applied now (full replacement update).
    if (uploadedImageRef.current !== initialImage || effectModeRef.current !== initialMode ||
        mixedScenesRef.current !== initialScenes) {
      await session.update(await currentEditing(userId));
    }
    if (!liveSession.cancelled) startVirtualCamera(video);
  };

  /** Provider-side usage, logged for support after a session ends. */
  const logProviderUsage = async (userId: string, liveId: string) => {
    for (let i = 0; i < 5; i++) {
      try {
        const status = await viduRequest<{ status: string | null; close_reason: string | null; billed_seconds: number | null; credits_cost: number | null; trace_id: string | null }>(
          'status', userId, { cache: 'no-store' }, { liveId },
        );
        if (status.status === 'ended' || i === 4) {
          emitElectronLog('info', '[Live] Provider usage', status);
          return;
        }
      } catch {
        return;
      }
      await new Promise((r) => setTimeout(r, 2000));
    }
  };

  const pollSessionStatus = async (userId: string, sessionId: string, attempt: number) => {
    try {
      const params = new URLSearchParams({ userId, sessionId });
      const response = await apiRequest<{ credits?: number; secondsUsed: number; creditsUsed?: number; remainingCredits?: number; shouldStop: boolean; forceEnd?: boolean }>(`/session-status?${params}`, { cache: 'no-store' });
      if (attempt !== liveSession.attempt || liveSession.cancelled) return;
      const latestCredits = isFiniteNumber(response.remainingCredits)
        ? response.remainingCredits
        : isFiniteNumber(response.credits)
          ? response.credits
          : null;

      if (isFiniteNumber(latestCredits)) {
        setCredits(latestCredits);
      } else {
        console.error('Invalid credit response', response);
      }

      if (response.shouldStop || response.forceEnd) {
        emitElectronLog('warn', '[Session] Auto-stopping from status poll', response);
        await handleStop(false);
        if (mountedRef.current) toast.error('The app wallet ran out of credits.');
      }
    } catch (error) {
      console.error('Poll error:', error);
      emitElectronLog('error', '[Session] Poll error', String(error));
    }
  };

  const handleStart = async () => {
    if (!user?.id) {
      toast.error('Please sign in before starting a session.');
      return;
    }
    if (!liveSession.begin()) return; // Synchronous guard against double clicks.
    let live = false;
    try {
      const stream = await startWebcam();
      if (!stream || liveSession.cancelled) return;
      const sessionResponse = await apiRequest<{ allowed: boolean; error?: string; credits?: number; sessionId: string }>('/start-session', {
        method: 'POST',
        body: JSON.stringify({ userId: user.id }),
      });
      if (!sessionResponse.allowed) {
        throw Object.assign(new Error(sessionResponse.error || 'Unable to start the session.'), {
          code: 'APP_SESSION_REJECTED',
        });
      }
      liveSession.onCleanup(async () => {
        const response = await apiRequest<{ remainingCredits?: number }>('/end-session', {
          method: 'POST', body: JSON.stringify({ userId: user.id }),
        });
        if (isFiniteNumber(response.remainingCredits)) setCredits(response.remainingCredits);
      });
      if (isFiniteNumber(sessionResponse.credits)) setCredits(sessionResponse.credits);
      if (liveSession.cancelled) return;
      await connectToVidu(stream, user.id);
      if (liveSession.cancelled) return;
      live = true;
      if (pollIntervalRef.current) clearInterval(pollIntervalRef.current);
      // The first output frame starts app-wallet billing.
      const attempt = liveSession.attempt;
      const userId = user.id;
      let polling = false;
      const poll = async () => {
        if (polling) return;
        polling = true;
        try {
          await pollSessionStatus(userId, sessionResponse.sessionId, attempt);
        } finally {
          polling = false;
        }
      };
      pollIntervalRef.current = setInterval(() => { void poll(); }, POLLING_INTERVAL);
      void poll();
      toast.success('Live video connected');
    } catch (error) {
      const message = liveErrorMessage(error);
      emitElectronLog('error', '[Live] Start failed', liveDiagnostic(error));
      if (mountedRef.current) {
        toast.error(message);
      }
    } finally {
      liveSession.finishStart(live);
      if (!live || liveSession.cancelled) await handleStop(false);
    }
  };

  async function handleStop(showToast = true) {
    if (pollIntervalRef.current) {
      clearInterval(pollIntervalRef.current);
      pollIntervalRef.current = null;
    }
    stopVirtualCamera();
    stopWebcam();
    const endedLiveId = liveSessionIdRef.current;
    try {
      await liveSession.stop();
      toast.dismiss('live-stop-pending');
      liveSessionIdRef.current = null;
      if (endedLiveId && user?.id) void logProviderUsage(user.id, endedLiveId);
      if (outputVideoRef.current) outputVideoRef.current.srcObject = null;
      if (mountedRef.current && showToast) {
        toast.info('Session stopped.');
      }
    } catch (error) {
      if (mountedRef.current) {
        toast.error(liveErrorMessage(error));
      }
    }
  }

  const applyTransformation = async (image: File) => {
    const session = liveSession.session;
    if (!session || !user?.id) return;
    try {
      toast.info('Applying character...');
      const uri = await uploadReferenceImage(image, user.id);
      await session.update(editingFor(uri));
      toast.success('Reference image applied.');
    } catch (err) {
      emitElectronLog('error', '[Live] Image update failed', liveDiagnostic(err));
      toast.error(liveErrorMessage(err));
    }
  };

  const handleFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    const selection = ++imageSelectionRef.current;
    selectEffectMode('single');
    uploadedImageRef.current = file;
    setUploadedImage(file);
    let prepared = file;
    try {
      prepared = await prepareReferenceImage(file);
    } catch (error) {
      if (selection !== imageSelectionRef.current) return;
      if (uploadedImageRef.current === file) {
        uploadedImageRef.current = null;
        setUploadedImage(null);
      }
      emitElectronLog('error', '[Session] Reference image rejected', liveDiagnostic(error));
      toast.error(liveErrorMessage(error));
      return;
    }
    if (selection !== imageSelectionRef.current) return;
    uploadedImageRef.current = prepared;
    setUploadedImage(prepared);
    // Apply while connecting as well as while live. Phase is still "starting"
    // during the first-frame wait, after the post-connect send has finished.
    if (liveSession.session) {
      await applyTransformation(prepared);
    } else {
      toast.success(isLoading ? 'Image selected. It will be applied when connected.' : 'Image selected. Click Start to begin streaming.');
    }
  };

  return (
    <div className="w-screen h-screen bg-transparent flex flex-col font-sans text-fg overflow-hidden">
      {/* Header */}
      <header className="flex items-center justify-between px-6 py-4 flex-shrink-0 relative z-10 app-region-drag">
        <div className="flex items-center gap-[2px]">
          <img src="./logo.png" alt="Logo" className="w-8 h-8 object-cover rounded-full mr-2" />
          <span className="text-xl font-bold tracking-widest text-fg">CALL ME</span>
        </div>
        <div className="flex items-center gap-1 app-region-no-drag">
          <ThemeToggle size="sm" className="mr-2" />
          <button title="Minimize" aria-label="Minimize" onClick={() => handleWindowControl('minimize')} className="p-2 text-fg-4 hover:text-fg transition-colors focus:outline-none">
            <Minus className="w-[18px] h-[18px]" />
          </button>
          <button title="Maximize" aria-label="Maximize" onClick={() => handleWindowControl('maximize')} className="p-2 text-fg-4 hover:text-fg transition-colors focus:outline-none">
            <Square className="w-[15px] h-[15px]" />
          </button>
          <button title="Close" aria-label="Close" onClick={() => handleWindowControl('close')} className="p-2 text-fg-4 hover:text-white hover:bg-red-500 rounded transition-colors focus:outline-none">
            <X className="w-[18px] h-[18px]" />
          </button>
        </div>
      </header>

      {/* Main Content Area */}
      <main className="glass flex-1 relative flex items-center justify-center rounded-2xl mx-3 mt-1 overflow-hidden">
        <video
          ref={webcamVideoRef}
          autoPlay
          playsInline
          muted
          className="hidden"
         />

         <video 
            id="output"
            ref={outputVideoRef}
            autoPlay 
            playsInline
            muted
            className={`w-full h-full object-contain ${isStreaming || isLoading ? 'block' : 'hidden'} will-change-transform [transform:translateZ(0)] [backface-visibility:hidden] [image-rendering:auto]`}
          />

         {!isStreaming && !isLoading && (
            <div className="flex flex-col items-center justify-center gap-6 p-8">
               <div className="w-16 h-16 rounded-2xl glass flex items-center justify-center overflow-hidden">
                 <img src="./logo.png" alt="Logo" className="w-full h-full object-cover" />
               </div>
               <div className="flex flex-col items-center gap-2">
                 <h2 className="text-lg font-semibold text-fg">
                   {user?.name ? `Welcome, ${user.name}` : 'Welcome to CALL ME'}
                 </h2>
                 <p className="text-sm text-fg-4 text-center max-w-xs">
                   Click <span className="text-emerald-500 font-semibold">Start</span> below to begin your AI-powered camera session
                 </p>
               </div>
               <div className="flex items-center gap-2 mt-2 px-4 py-2 rounded-md bg-glass/40 border border-line/10">
                 <Monitor className="w-4 h-4 text-fg-4/70" />
                 <span className="text-xs font-medium tracking-wider text-fg-4/70 uppercase">Camera Feed Offline</span>
               </div>
            </div>
         )}
         
         <input
            type="file"
            title="Upload image"
            ref={fileInputRef}
            onChange={handleFileChange}
            accept="image/*"
            className="hidden"
            id="image-upload"
          />
      </main>

      {/* Bottom Bar */}
      <footer className="glass min-h-[52px] m-3 rounded-2xl flex flex-wrap items-stretch justify-between px-0 flex-shrink-0 relative z-10">
         <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5 px-3 py-2">
            <button 
              onClick={handleStart}
              disabled={phase !== 'idle'}
              className="btn-white h-[34px] shrink-0 px-3.5 rounded-lg flex items-center gap-2"
            >
              <Play className="w-3.5 h-3.5 fill-emerald-500 text-emerald-500" />
              <span className="font-semibold text-[13px] tracking-wide">{isLoading ? 'STARTING' : 'Start'}</span>
            </button>

            <button 
              onClick={() => { void handleStop(); }}
              disabled={phase === 'idle' || isStopping}
              className="btn-white h-[34px] shrink-0 px-3.5 flex items-center gap-2 rounded-lg"
            >
              <Square className="w-3.5 h-3.5 fill-red-500 text-red-500" />
              <span className="font-medium text-[13px]">{stopPending ? 'Retry Stop' : isStopping ? 'Stopping...' : 'Stop'}</span>
            </button>

            <div className="btn-white ml-1 flex h-[34px] min-w-[140px] max-w-[220px] flex-1 items-center rounded-lg">
              <Camera className="ml-2 h-3.5 w-3.5 shrink-0 opacity-80" />
              <select
                value={selectedCameraId}
                onChange={(event) => setSelectedCameraId(event.target.value)}
                disabled={cameraDevices.length === 0 || phase !== 'idle'}
                title={isStreaming ? 'Stop the session to change camera' : cameraDiscoveryMessage || 'Select camera'}
                aria-label="Camera input"
                className="h-full min-w-0 flex-1 cursor-pointer bg-transparent px-2 text-[12px] text-zinc-900 focus:outline-none disabled:cursor-not-allowed disabled:text-zinc-400"
              >
                {cameraDevices.length === 0 ? (
                  <option value="">{cameraDiscoveryMessage}</option>
                ) : (
                  cameraDevices.map((device, index) => (
                    <option
                      key={device.deviceId || `${device.groupId}-${index}`}
                      value={device.deviceId}
                    >
                      {device.label || `Camera ${index + 1}`}
                    </option>
                  ))
                )}
              </select>
            </div>


            <button 
              onClick={handleObsPreviewToggle}
              title={isObsMode ? 'Close OBS preview' : 'Open OBS preview'}
              className={`btn-white h-[34px] shrink-0 px-3 flex items-center gap-2 rounded-lg ml-1 ${
                isObsMode ? '!text-emerald-600 ring-2 ring-emerald-500/60' : ''
              }`}
            >
              <Monitor className="w-3.5 h-3.5 opacity-80" />
              <span className="hidden font-medium text-[13px] min-[1200px]:inline">{isObsMode ? 'OBS Preview On' : 'OBS Preview'}</span>
            </button>

             <button 
               onClick={handleGhostModeToggle}
               title={isGhostMode ? "Make app visible to OBS again" : "Hide app from OBS Screen Capture"}
               className={`btn-white h-[34px] shrink-0 px-3 flex items-center gap-2 rounded-lg ml-1 ${
                 isGhostMode ? '!text-red-600 ring-2 ring-red-500/60' : ''
               }`}
             >
               {isGhostMode ? <EyeOff className="w-3.5 h-3.5 opacity-80" /> : <Eye className="w-3.5 h-3.5 opacity-80" />}
               <span className="hidden font-medium text-[13px] min-[1200px]:inline">{isGhostMode ? 'Ghost Mode On' : 'Ghost Mode'}</span>
              </button>

             <span className="mx-1 h-5 w-px shrink-0 bg-line/15" />
             <button
               type="button"
               onClick={() => {
                 const wasMixed = effectModeRef.current === 'mixed';
                 selectEffectMode('single');
                 if (wasMixed && uploadedImageRef.current && liveSession.session) {
                   void applyTransformation(uploadedImageRef.current);
                 } else {
                   fileInputRef.current?.click();
                 }
               }}
               title={uploadedImage ? `Single effect: character swap (${uploadedImage.name}). Click to change.` : 'Single effect: upload a character photo'}
               className={`btn-white h-[34px] shrink-0 px-3 flex items-center gap-2 rounded-lg ml-1 ${
                 effectMode === 'single' ? 'ring-2 ring-violet-500/70' : ''
               }`}
             >
               {uploadedImage ? (
                 <img src={uploadedImagePreview ?? undefined} alt="" className="h-5 w-5 rounded-full object-cover" />
               ) : (
                 <Upload className="w-3.5 h-3.5 opacity-80" />
               )}
               <span className="font-medium text-[13px]">Single effect</span>
             </button>
             <MixedModeButton
               active={effectMode === 'mixed'}
               scenes={mixedScenes}
               onScenesChange={updateMixedScenes}
               onActivate={() => selectEffectMode('mixed')}
               onSend={sendMixedScenes}
               prepareImage={prepareReferenceImage}
               sending={sendingMixed}
               live={phase === 'live'}
             />
         </div>

         <div className="flex shrink-0 items-center h-full">
             <div className="flex items-center h-full gap-2 px-3 min-[1360px]:px-5">
                <div className="hidden items-center gap-2 min-[1360px]:flex">
                  <Zap className="w-3.5 h-3.5 text-[#F59E0B] fill-[#F59E0B]" />
                  <div className="flex flex-col justify-center gap-[2px]">
                   <span className="text-[8px] text-fg-3 font-bold tracking-widest uppercase">App usage rate</span>
                   <div className="flex items-baseline gap-1">
                      <span className="text-xs font-bold text-fg uppercase">2 credits</span>
                      <span className="text-[9px] text-fg-4 font-medium">/sec</span>
                   </div>
                  </div>
                </div>
                <button
                  onClick={() => navigate(ROUTES.PROTECTED.SETTINGS)}
                  title="Open settings"
                  aria-label="Open settings"
                  className="btn-white ml-2 h-[30px] w-[30px] rounded-full flex items-center justify-center"
                >
                  <Settings className="w-3.5 h-3.5" />
                </button>
             </div>
            
            <div className="flex items-center h-full gap-3 px-3 border-l border-line/10 min-[1200px]:px-5">
               <div className="flex flex-col justify-center gap-[2px]">
                  <span className="text-[8px] text-fg-3 font-bold tracking-widest uppercase">{access.active ? access.label : 'No active plan'}</span>
                  <div className="flex items-center gap-1.5">
                    <Coins className="w-3.5 h-3.5 text-blue-400" />
                    <span className="text-xs font-bold text-emerald-500">{access.active ? access.planName || access.label : `${Math.round(credits).toLocaleString()} credits left`}</span>
                  </div>
               </div>
               <button 
                  onClick={() => navigate('/subscription')}
                  className="btn-white h-[30px] px-3 rounded-lg text-[11px] font-bold flex items-center gap-1 ml-1"
               >
                  <Plus className="w-3.5 h-3.5 stroke-[3]" />
                  Plans
               </button>
            </div>

          </div>
       </footer>


     </div>
  );
}

export default Dashboard;

