import type { AlarmIntensity, AlarmToneId, UserProfile } from '../types/reminder';
import { sendPushNotification } from './pushNotifications';

export interface AlarmToneOption {
  id: AlarmToneId;
  label: string;
  description: string;
}

export const ALARM_TONES: AlarmToneOption[] = [
  {
    id: 'bubble_pop',
    label: 'Bubble Pop',
    description: 'Playful rising droplets ("ding-ding-dong-ding")',
  },
  {
    id: 'little_bell',
    label: 'Little Bell',
    description: 'Bright xylophone & bell chime',
  },
  {
    id: 'sleepy_chime',
    label: 'Sleepy Chime',
    description: 'Soft dreamy marimba chord',
  },
  {
    id: 'oopsie_giggle',
    label: 'Oopsie Giggle',
    description: 'Quick bouncy cheerful melody',
  },
];

const VIBRATION_GENTLE = [200, 100, 200, 100, 400];
const VIBRATION_FIRM = [260, 80, 260, 80, 450, 90, 260];
const DEFAULT_PAGE_TITLE = 'Oopsie: Oops I forgot';
const RING_INTERVAL_MS = 15000;
const MAX_RINGS = 5;
const VOLUME_RAMP = [0.7, 0.85, 0.95, 1.0, 1.0];

let sharedAudioCtx: AudioContext | null = null;
let sharedFallbackAudio: HTMLAudioElement | null = null;
const wavBlobUrlCache = new Map<string, string>();
let alarmLoopTimers: number[] = [];
let titleFlashTimer: number | null = null;
let activeWakeLock: { release: () => Promise<void>; addEventListener?: (t: string, cb: () => void) => void } | null = null;

function getAudioContext(): AudioContext | null {
  if (typeof window === 'undefined') return null;
  const AudioCtx =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!AudioCtx) return null;

  if (!sharedAudioCtx || sharedAudioCtx.state === 'closed') {
    sharedAudioCtx = new AudioCtx();
  }
  return sharedAudioCtx;
}

export async function unlockAudio(): Promise<boolean> {
  try {
    const ctx = getAudioContext();
    if (!ctx) return false;
    if (ctx.state !== 'running') {
      await ctx.resume();
    }
    if ((ctx.state as string) !== 'running') {
      return false;
    }
    // Silent 1-frame buffer kickstarts iOS/Safari audio unlock
    const buffer = ctx.createBuffer(1, 1, 22050);
    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.connect(ctx.destination);
    source.start(0);
    return (ctx.state as string) === 'running';
  } catch {
    return false;
  }
}

export function setupPersistentAudioUnlock(): () => void {
  if (typeof window === 'undefined') return () => {};

  const events: Array<keyof WindowEventMap> = ['pointerdown', 'click', 'touchend', 'keydown'];
  let attached = false;

  const detach = () => {
    if (!attached) return;
    attached = false;
    for (const ev of events) {
      window.removeEventListener(ev, handleGesture);
    }
  };

  const attach = () => {
    if (attached) return;
    attached = true;
    for (const ev of events) {
      window.addEventListener(ev, handleGesture, { passive: true });
    }
  };

  const handleGesture = () => {
    void unlockAudio().then((ok) => {
      if (ok) {
        detach();
        const ctx = getAudioContext();
        if (ctx) {
          ctx.onstatechange = () => {
            if (ctx.state !== 'running') {
              attach();
            }
          };
        }
      }
    });
  };

  attach();
  return () => {
    detach();
    if (sharedAudioCtx) {
      sharedAudioCtx.onstatechange = null;
    }
  };
}

interface NoteEvent {
  freq: number;
  delay: number;
  duration: number;
  wave?: OscillatorType;
  bubbleBend?: number;
  overtoneRatio?: number;
}

function getTonePattern(tone: AlarmToneId, intensity: AlarmIntensity): NoteEvent[] {
  const speed = intensity === 'firm' ? 0.76 : 1;

  if (tone === 'bubble_pop') {
    const base: NoteEvent[] = [
      { freq: 523.25, delay: 0.0, duration: 0.24, wave: 'sine', bubbleBend: 0.92 },
      { freq: 659.25, delay: 0.13 * speed, duration: 0.24, wave: 'sine', bubbleBend: 0.92 },
      { freq: 587.33, delay: 0.26 * speed, duration: 0.24, wave: 'sine', bubbleBend: 0.94 },
      { freq: 783.99, delay: 0.39 * speed, duration: 0.42, wave: 'sine', bubbleBend: 0.91 },
    ];
    if (intensity === 'firm') {
      base.push(
        { freq: 659.25, delay: 0.66, duration: 0.2, wave: 'sine', bubbleBend: 0.92 },
        { freq: 1046.5, delay: 0.78, duration: 0.42, wave: 'sine', bubbleBend: 0.92 }
      );
    }
    return base;
  }

  if (tone === 'little_bell') {
    const base: NoteEvent[] = [
      { freq: 587.33, delay: 0.0, duration: 0.36, wave: 'sine', overtoneRatio: 2.0 },
      { freq: 739.99, delay: 0.14 * speed, duration: 0.36, wave: 'sine', overtoneRatio: 2.0 },
      { freq: 880.0, delay: 0.28 * speed, duration: 0.38, wave: 'sine', overtoneRatio: 2.0 },
      { freq: 1174.66, delay: 0.42 * speed, duration: 0.58, wave: 'sine', overtoneRatio: 2.0 },
    ];
    if (intensity === 'firm') {
      base.push(
        { freq: 880.0, delay: 0.72, duration: 0.25, wave: 'sine', overtoneRatio: 2.0 },
        { freq: 1174.66, delay: 0.86, duration: 0.55, wave: 'sine', overtoneRatio: 2.0 }
      );
    }
    return base;
  }

  if (tone === 'sleepy_chime') {
    const base: NoteEvent[] = [
      { freq: 392.0, delay: 0.0, duration: 0.52, wave: 'triangle' },
      { freq: 493.88, delay: 0.18 * speed, duration: 0.55, wave: 'sine' },
      { freq: 587.33, delay: 0.36 * speed, duration: 0.58, wave: 'sine' },
      { freq: 739.99, delay: 0.54 * speed, duration: 0.78, wave: 'sine' },
    ];
    if (intensity === 'firm') {
      base.push({ freq: 783.99, delay: 0.82, duration: 0.65, wave: 'triangle' });
    }
    return base;
  }

  // oopsie_giggle — quick bouncy melody
  const base: NoteEvent[] = [
    { freq: 523.25, delay: 0.0, duration: 0.16, wave: 'triangle', bubbleBend: 0.95 },
    { freq: 659.25, delay: 0.09 * speed, duration: 0.16, wave: 'triangle', bubbleBend: 0.95 },
    { freq: 783.99, delay: 0.18 * speed, duration: 0.16, wave: 'sine', bubbleBend: 0.95 },
    { freq: 659.25, delay: 0.28 * speed, duration: 0.15, wave: 'sine' },
    { freq: 1046.5, delay: 0.38 * speed, duration: 0.38, wave: 'sine', bubbleBend: 0.93 },
  ];
  if (intensity === 'firm') {
    base.push(
      { freq: 783.99, delay: 0.62, duration: 0.16, wave: 'triangle' },
      { freq: 1046.5, delay: 0.72, duration: 0.36, wave: 'sine', bubbleBend: 0.93 }
    );
  }
  return base;
}

export function buildToneWavBuffer(tone: AlarmToneId, intensity: AlarmIntensity): ArrayBuffer {
  const sampleRate = 22050;
  const notes = getTonePattern(tone, intensity);
  const totalSec = Math.max(1.0, ...notes.map((n) => n.delay + n.duration + 0.06));
  const numSamples = Math.ceil(totalSec * sampleRate);
  const pcm = new Float32Array(numSamples);

  for (const note of notes) {
    const startIdx = Math.floor(note.delay * sampleRate);
    const lenSamples = Math.floor(note.duration * sampleRate);
    const attackSamples = Math.max(1, Math.floor(0.02 * sampleRate));
    let phase = 0;
    let overPhase = 0;

    for (let i = 0; i < lenSamples; i++) {
      const idx = startIdx + i;
      if (idx >= numSamples) break;
      const tSec = i / sampleRate;
      const bendProgress = note.bubbleBend ? Math.min(1, tSec / 0.032) : 1;
      const instantFreq = note.bubbleBend
        ? note.freq * (note.bubbleBend + (1 - note.bubbleBend) * bendProgress)
        : note.freq;

      phase += (2 * Math.PI * instantFreq) / sampleRate;
      let sample =
        note.wave === 'triangle'
          ? (2 / Math.PI) * Math.asin(Math.sin(phase))
          : Math.sin(phase);

      if (note.overtoneRatio) {
        overPhase += (2 * Math.PI * instantFreq * note.overtoneRatio) / sampleRate;
        const overEnv = Math.max(0, 1 - i / (lenSamples * 0.7));
        sample += 0.25 * overEnv * Math.sin(overPhase);
      }

      const env =
        i < attackSamples
          ? i / attackSamples
          : Math.pow(Math.max(0, 1 - (i - attackSamples) / Math.max(1, lenSamples - attackSamples)), 1.6);

      pcm[idx] += sample * env * 0.42;
    }
  }

  const buffer = new ArrayBuffer(44 + numSamples * 2);
  const view = new DataView(buffer);
  const writeStr = (offset: number, s: string) => {
    for (let i = 0; i < s.length; i++) view.setUint8(offset + i, s.charCodeAt(i));
  };

  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + numSamples * 2, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, 'data');
  view.setUint32(40, numSamples * 2, true);

  for (let i = 0; i < numSamples; i++) {
    const clamped = Math.max(-1, Math.min(1, pcm[i]));
    view.setInt16(44 + i * 2, clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff, true);
  }

  return buffer;
}

function getToneWavBlobUrl(tone: AlarmToneId, intensity: AlarmIntensity): string | null {
  if (typeof URL === 'undefined' || typeof Blob === 'undefined') return null;
  const key = `${tone}:${intensity}`;
  const cached = wavBlobUrlCache.get(key);
  if (cached) return cached;

  const buffer = buildToneWavBuffer(tone, intensity);
  const url = URL.createObjectURL(new Blob([buffer], { type: 'audio/wav' }));
  wavBlobUrlCache.set(key, url);
  return url;
}

async function playFallbackWavAudio(
  tone: AlarmToneId,
  intensity: AlarmIntensity,
  gainLevel: number
): Promise<boolean> {
  if (typeof Audio === 'undefined') return false;
  try {
    const url = getToneWavBlobUrl(tone, intensity);
    if (!url) return false;
    if (!sharedFallbackAudio) {
      sharedFallbackAudio = new Audio();
    }
    sharedFallbackAudio.pause();
    sharedFallbackAudio.src = url;
    sharedFallbackAudio.currentTime = 0;
    sharedFallbackAudio.volume = Math.max(0.05, Math.min(1, gainLevel));
    await sharedFallbackAudio.play();
    return true;
  } catch {
    return false;
  }
}

export async function playAlarmTone(
  tone: AlarmToneId = 'bubble_pop',
  options?: {
    volume?: number;
    intensity?: AlarmIntensity;
    rampFactor?: number;
  }
): Promise<boolean> {
  const userVol = Math.max(0, Math.min(1, options?.volume ?? 0.8));
  if (userVol <= 0.001) return true;

  const intensity: AlarmIntensity = options?.intensity ?? 'gentle';
  const ramp = Math.max(0.1, Math.min(1, options?.rampFactor ?? 1));
  const intensityBoost = intensity === 'firm' ? 1.25 : 1.0;
  const peakGain = Math.min(0.55, 0.42 * userVol * ramp * intensityBoost);

  try {
    const ctx = getAudioContext();
    if (ctx) {
      if (ctx.state !== 'running') {
        await ctx.resume().catch(() => {});
      }

      if ((ctx.state as string) === 'running') {
        const now = ctx.currentTime;
        const notes = getTonePattern(tone, intensity);

        notes.forEach((n) => {
          const start = now + n.delay;
          const osc = ctx.createOscillator();
          const gain = ctx.createGain();
          osc.type = n.wave || 'sine';

          if (n.bubbleBend) {
            osc.frequency.setValueAtTime(n.freq * n.bubbleBend, start);
            osc.frequency.exponentialRampToValueAtTime(n.freq, start + 0.032);
          } else {
            osc.frequency.setValueAtTime(n.freq, start);
          }

          gain.gain.setValueAtTime(0.0001, start);
          gain.gain.exponentialRampToValueAtTime(Math.max(0.004, peakGain), start + 0.02);
          gain.gain.exponentialRampToValueAtTime(0.0001, start + n.duration);

          osc.connect(gain);
          gain.connect(ctx.destination);
          osc.start(start);
          osc.stop(start + n.duration + 0.04);

          if (n.overtoneRatio) {
            const over = ctx.createOscillator();
            const overGain = ctx.createGain();
            over.type = 'sine';
            over.frequency.setValueAtTime(n.freq * n.overtoneRatio, start);
            overGain.gain.setValueAtTime(0.0001, start);
            overGain.gain.exponentialRampToValueAtTime(Math.max(0.002, peakGain * 0.28), start + 0.015);
            overGain.gain.exponentialRampToValueAtTime(0.0001, start + n.duration * 0.65);
            over.connect(overGain);
            overGain.connect(ctx.destination);
            over.start(start);
            over.stop(start + n.duration + 0.02);
          }
        });

        return true;
      }
    }
  } catch {
    // Fall back to HTMLAudioElement below
  }

  return playFallbackWavAudio(tone, intensity, Math.min(1, userVol * ramp * intensityBoost));
}

export function triggerAlarmVibration(intensity: AlarmIntensity = 'gentle'): boolean {
  try {
    if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
      return navigator.vibrate(intensity === 'firm' ? VIBRATION_FIRM : VIBRATION_GENTLE);
    }
  } catch {
    // Ignore unsupported vibration hardware
  }
  return false;
}

export function stopAlarmVibration(): void {
  try {
    if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
      navigator.vibrate(0);
    }
  } catch {
    // Ignore
  }
}

export function startAlarmLoop(params: {
  tone: AlarmToneId;
  volume: number;
  intensity: AlarmIntensity;
  soundEnabled: boolean;
  onRing?: (ringIndex: number, totalRings: number) => void;
  onAudioBlocked?: () => void;
  onAudioPlayed?: () => void;
}): void {
  stopAlarmLoop();

  const triggerRing = async (ringIdx: number) => {
    const ramp = VOLUME_RAMP[Math.min(ringIdx, VOLUME_RAMP.length - 1)];
    if (params.soundEnabled) {
      const ok = await playAlarmTone(params.tone, {
        volume: params.volume,
        intensity: params.intensity,
        rampFactor: ramp,
      });
      if (ok) {
        params.onAudioPlayed?.();
      } else {
        params.onAudioBlocked?.();
      }
    }
    triggerAlarmVibration(params.intensity);
    params.onRing?.(ringIdx + 1, MAX_RINGS);
  };

  void triggerRing(0);
  for (let i = 1; i < MAX_RINGS; i++) {
    const timerId = window.setTimeout(() => {
      void triggerRing(i);
    }, i * RING_INTERVAL_MS);
    alarmLoopTimers.push(timerId);
  }
}

export function stopAlarmLoop(): void {
  alarmLoopTimers.forEach((id) => window.clearTimeout(id));
  alarmLoopTimers = [];
  if (sharedFallbackAudio) {
    try {
      sharedFallbackAudio.pause();
      sharedFallbackAudio.currentTime = 0;
    } catch {
      // Ignore
    }
  }
  stopAlarmVibration();
}

export function startTitleFlash(reminderTitle: string): void {
  stopTitleFlash();
  if (typeof document === 'undefined') return;

  const shortTitle =
    reminderTitle.length > 36 ? `${reminderTitle.slice(0, 35).trimEnd()}…` : reminderTitle;
  let showOopsie = true;
  document.title = '⏰ Oopsie!';

  titleFlashTimer = window.setInterval(() => {
    showOopsie = !showOopsie;
    document.title = showOopsie ? '⏰ Oopsie!' : `⏰ ${shortTitle}`;
  }, 950);
}

export function stopTitleFlash(): void {
  if (titleFlashTimer !== null) {
    window.clearInterval(titleFlashTimer);
    titleFlashTimer = null;
  }
  if (typeof document !== 'undefined') {
    document.title = DEFAULT_PAGE_TITLE;
  }
}

export async function acquireWakeLock(): Promise<void> {
  try {
    const nav = navigator as Navigator & {
      wakeLock?: {
        request: (type: 'screen') => Promise<{
          release: () => Promise<void>;
          addEventListener?: (t: string, cb: () => void) => void;
        }>;
      };
    };
    if (!nav.wakeLock || activeWakeLock) return;
    activeWakeLock = await nav.wakeLock.request('screen');
    activeWakeLock.addEventListener?.('release', () => {
      activeWakeLock = null;
    });
  } catch {
    // Wake Lock unsupported or battery saver blocked — safe no-op
  }
}

export async function releaseWakeLock(): Promise<void> {
  try {
    if (activeWakeLock) {
      await activeWakeLock.release();
      activeWakeLock = null;
    }
  } catch {
    activeWakeLock = null;
  }
}

export async function showAlarmNotification(params: {
  itemId: string;
  title: string;
  body: string;
  tag?: string;
}): Promise<boolean> {
  return sendPushNotification(params);
}

export async function testAlarm(profile: UserProfile): Promise<{
  audioOk: boolean;
  vibrateSupported: boolean;
  notificationSent: boolean;
  permission: NotificationPermission | 'unsupported';
}> {
  await unlockAudio();
  const audioOk = profile.soundEnabled
    ? await playAlarmTone(profile.alarmTone, {
        volume: profile.alarmVolume,
        intensity: profile.alarmIntensity,
        rampFactor: 1,
      })
    : false;
  const vibrateSupported = triggerAlarmVibration(profile.alarmIntensity);

  const permission: NotificationPermission | 'unsupported' =
    typeof window !== 'undefined' && 'Notification' in window
      ? Notification.permission
      : 'unsupported';

  let notificationSent = false;
  if (permission === 'granted') {
    notificationSent = await sendPushNotification({
      itemId: 'test-alarm',
      title: 'Oopsie push & alarm test',
      body: 'Sound, vibration, and push notifications are ready.',
      tag: `oopsie-test-${Date.now()}`,
      ignoreDisabledPref: true,
    });
  }

  return {
    audioOk,
    vibrateSupported,
    notificationSent,
    permission,
  };
}
