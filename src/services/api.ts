import { auth } from '../firebase';
import type {
  BrainQueryResponse,
  CheckInResponse,
  ChatTurn,
  ConnectImportMethod,
  ConnectPlatformId,
  ConversationAnalysisResult,
  DailyBriefingResponse,
  DetectedResponseCandidate,
  GmailMessageSummary,
  ParseInputResponse,
  ReminderItem,
  SnoozeCheckResponse,
  UpdateSummaryResponse,
  UserProfile,
} from '../types/reminder';

let clientAiPausedOverride = false;

export function setClientAiAnalysisPaused(paused: boolean): void {
  clientAiPausedOverride = Boolean(paused);
}

export function isClientAiAnalysisPaused(): boolean {
  return clientAiPausedOverride;
}

function resolveClientTimezone(profileTimezone?: string): string {
  try {
    const browserTz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (browserTz && browserTz !== 'UTC') {
      return browserTz;
    }
    return profileTimezone || browserTz || 'UTC';
  } catch {
    return profileTimezone || 'UTC';
  }
}

export class ApiClientError extends Error {
  status: number;
  code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'ApiClientError';
    this.status = status;
    this.code = code;
  }
}

async function getVerifiedAuthHeaders(forceRefresh = false): Promise<Record<string, string>> {
  const currentUser = auth.currentUser;
  if (!currentUser) {
    throw new ApiClientError(401, 'AUTH_REQUIRED', 'Please sign in with Google to use Oopsie AI features.');
  }
  let idToken: string;
  try {
    idToken = await currentUser.getIdToken(forceRefresh);
  } catch {
    throw new ApiClientError(
      401,
      'AUTH_INVALID',
      'Your Google sign-in session could not be refreshed. Please sign in again.'
    );
  }
  return {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${idToken}`,
    ...(clientAiPausedOverride ? { 'X-Oopsie-AI-Paused': 'true' } : {}),
  };
}

function mapNonJsonGatewayError(status: number): ApiClientError {
  if (status === 504) {
    return new ApiClientError(
      504,
      'NETWORK_TIMEOUT',
      'The Gemini AI parser timed out while responding. Please tap Retry.'
    );
  }
  if (status === 502 || status === 503) {
    return new ApiClientError(
      status,
      'MODEL_UNAVAILABLE',
      'Oopsie AI service is temporarily unavailable right now. Please tap Retry in a few seconds.'
    );
  }
  if (status === 404) {
    return new ApiClientError(
      404,
      'ENDPOINT_NOT_FOUND',
      'The Oopsie AI endpoint could not be found on the server.'
    );
  }
  return new ApiClientError(
    status,
    'AI_ERROR',
    `The AI server returned an unexpected response (${status}). Please tap Retry.`
  );
}

async function postJson<T>(url: string, body: unknown, timeoutMs = 35000): Promise<T> {
  const maxAttempts = 2;
  let forceTokenRefresh = false;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), timeoutMs);
    try {
      const headers = await getVerifiedAuthHeaders(forceTokenRefresh);
      const res = await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: controller.signal,
      });

      const rawText = await res.text().catch(() => '');
      let data: { error?: string; code?: string } = {};
      if (rawText.trim()) {
        try {
          data = JSON.parse(rawText) as { error?: string; code?: string };
        } catch {
          data = {};
        }
      }

      if (!res.ok) {
        const errCode = typeof data?.code === 'string' ? data.code : '';
        if (
          res.status === 401 &&
          (errCode === 'AUTH_INVALID' || errCode === 'AUTH_REQUIRED') &&
          attempt === 0 &&
          auth.currentUser
        ) {
          forceTokenRefresh = true;
          continue;
        }
        if (data?.error) {
          throw new ApiClientError(res.status, errCode || 'AI_ERROR', data.error);
        }
        throw mapNonJsonGatewayError(res.status);
      }

      if (!rawText.trim() || Object.keys(data).length === 0) {
        throw new ApiClientError(
          502,
          'INVALID_AI_RESPONSE',
          'Oopsie received an empty response from the AI server. Please tap Retry.'
        );
      }

      return data as T;
    } catch (err) {
      if (err instanceof ApiClientError) {
        throw err;
      }
      if (err instanceof DOMException && err.name === 'AbortError') {
        throw new ApiClientError(
          504,
          'NETWORK_TIMEOUT',
          'The request to the Gemini AI parser timed out. Please tap Retry.'
        );
      }
      if (err instanceof TypeError) {
        const offline = typeof navigator !== 'undefined' && navigator.onLine === false;
        throw new ApiClientError(
          0,
          'NETWORK_ERROR',
          offline
            ? 'You appear to be offline right now. Reconnect to use AI parsing, or save smartly on-device.'
            : 'Could not reach Oopsie’s server over the network. Please check your connection and tap Retry.'
        );
      }
      throw err;
    } finally {
      window.clearTimeout(timer);
    }
  }

  throw new ApiClientError(503, 'AI_ERROR', 'Oopsie could not reach the AI parser right now.');
}

function readHeaderSampleBase64(file: File): Promise<string> {
  return new Promise((resolve) => {
    const slice = file.slice(0, 64);
    const reader = new FileReader();
    reader.onloadend = () => {
      const res = typeof reader.result === 'string' ? reader.result : '';
      resolve(res.includes(',') ? res.split(',').pop() || '' : '');
    };
    reader.onerror = () => resolve('');
    reader.readAsDataURL(slice);
  });
}

export async function validateConnectUploadFile(params: {
  file: File;
  kind: 'text' | 'audio';
  textPreview?: string;
}): Promise<{ ok: boolean; safeFileName: string }> {
  // Always enforce baseline client checks first (works in guest mode too), then server check when signed in
  const rawName = params.file.name || '';
  if (
    !rawName ||
    rawName.length > 180 ||
    rawName.includes('..') ||
    rawName.includes('/') ||
    rawName.includes('\\')
  ) {
    throw new Error('File name contains disallowed path characters.');
  }

  const headerSampleBase64 = await readHeaderSampleBase64(params.file);

  if (auth.currentUser) {
    return postJson<{ ok: boolean; safeFileName: string }>('/api/connect/validate-file', {
      fileName: rawName,
      kind: params.kind,
      sizeBytes: params.file.size,
      headerSampleBase64,
      textPreview: params.textPreview?.slice(0, 4000),
    });
  }

  return { ok: true, safeFileName: rawName };
}

export function parseNaturalInput(params: {
  input: string;
  userProfile: UserProfile;
  existingItems?: ReminderItem[];
  conversationHistory?: ChatTurn[];
  skipOptionsPrompt?: boolean;
}): Promise<ParseInputResponse> {
  const compactExisting = (params.existingItems || []).slice(0, 25).map((it) => ({
    id: it.id,
    title: it.title,
    person: it.person,
    status: it.status,
    dueAt: it.dueAt,
    lastNote: it.timeline.length > 0 ? it.timeline[it.timeline.length - 1].text : null,
  }));

  const recentHistory = (params.conversationHistory ?? []).slice(-10);

  const tz = resolveClientTimezone(params.userProfile.timezone);

  return postJson<ParseInputResponse>('/api/assistant/parse', {
    input: params.input,
    nowIso: new Date().toISOString(),
    timezone: tz,
    userProfile: { ...params.userProfile, timezone: tz },
    existingItems: compactExisting,
    conversationHistory: recentHistory,
    skipOptionsPrompt: Boolean(params.skipOptionsPrompt),
    aiAnalysisPaused: clientAiPausedOverride,
  });
}

export function generateCheckInQuestion(
  item: ReminderItem,
  userProfile: UserProfile
): Promise<CheckInResponse> {
  return postJson<CheckInResponse>('/api/assistant/checkin', {
    item,
    userProfile,
    nowIso: new Date().toISOString(),
    aiAnalysisPaused: clientAiPausedOverride,
  });
}

export function submitFollowUpUpdate(params: {
  item: ReminderItem;
  userReply: string;
  userProfile: UserProfile;
}): Promise<UpdateSummaryResponse> {
  const tz = resolveClientTimezone(params.userProfile.timezone);
  return postJson<UpdateSummaryResponse>('/api/assistant/update', {
    item: params.item,
    userReply: params.userReply,
    nowIso: new Date().toISOString(),
    timezone: tz,
    userProfile: { ...params.userProfile, timezone: tz },
    aiAnalysisPaused: clientAiPausedOverride,
  });
}

export function querySecondBrain(params: {
  query: string;
  items: ReminderItem[];
  userProfile: UserProfile;
}): Promise<BrainQueryResponse> {
  return postJson<BrainQueryResponse>('/api/assistant/brain', {
    query: params.query,
    items: params.items,
    userProfile: params.userProfile,
    nowIso: new Date().toISOString(),
    aiAnalysisPaused: clientAiPausedOverride,
  });
}

export function fetchDailyBriefing(params: {
  items: ReminderItem[];
  userProfile: UserProfile;
}): Promise<DailyBriefingResponse> {
  return postJson<DailyBriefingResponse>('/api/assistant/briefing', {
    items: params.items,
    userProfile: params.userProfile,
    nowIso: new Date().toISOString(),
    aiAnalysisPaused: clientAiPausedOverride,
  });
}

export function checkRepeatedSnooze(
  item: ReminderItem,
  userProfile: UserProfile
): Promise<SnoozeCheckResponse> {
  return postJson<SnoozeCheckResponse>('/api/assistant/snooze-check', {
    item,
    userProfile,
    aiAnalysisPaused: clientAiPausedOverride,
  });
}

export function transcribeConnectAudio(params: {
  audioBase64: string;
  mimeType: string;
}): Promise<{ transcript: string }> {
  return postJson<{ transcript: string }>(
    '/api/connect/transcribe',
    { ...params, aiAnalysisPaused: clientAiPausedOverride },
    45000
  );
}

export function analyzeConnectConversation(params: {
  rawText: string;
  platform: ConnectPlatformId;
  method: ConnectImportMethod;
  userProfile: UserProfile;
  existingPeople: string[];
  existingItems: ReminderItem[];
}): Promise<ConversationAnalysisResult> {
  const compactItems = params.existingItems
    .filter((i) => i.status !== 'closed')
    .slice(0, 20)
    .map((i) => ({
      id: i.id,
      title: i.title,
      person: i.person,
      dueAt: i.dueAt,
      status: i.status,
    }));

  const tz = resolveClientTimezone(params.userProfile.timezone);
  return postJson<ConversationAnalysisResult>('/api/connect/analyze', {
    rawText: params.rawText,
    platform: params.platform,
    method: params.method,
    userProfile: { ...params.userProfile, timezone: tz },
    existingPeople: params.existingPeople,
    existingItems: compactItems,
    nowIso: new Date().toISOString(),
    timezone: tz,
    aiAnalysisPaused: clientAiPausedOverride,
  });
}

export function detectConnectResponses(params: {
  messages: GmailMessageSummary[];
  activeItems: ReminderItem[];
  userProfile: UserProfile;
}): Promise<{ candidates: DetectedResponseCandidate[] }> {
  return postJson<{ candidates: DetectedResponseCandidate[] }>(
    '/api/connect/detect-responses',
    {
      messages: params.messages.slice(0, 15),
      activeItems: params.activeItems
        .filter((it) => it.status !== 'closed')
        .slice(0, 25)
        .map((it) => ({
          id: it.id,
          title: it.title,
          person: it.person,
          status: it.status,
          dueAt: it.dueAt,
          followUpRule: it.followUpRule,
        })),
      userProfile: params.userProfile,
      nowIso: new Date().toISOString(),
      aiAnalysisPaused: clientAiPausedOverride,
    }
  );
}
