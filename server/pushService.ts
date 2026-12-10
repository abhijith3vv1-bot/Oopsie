import crypto from "crypto";
import { FieldValue } from "firebase-admin/firestore";
import * as webPush from "web-push";
import { getAdminFirestore } from "./firebaseAdmin.ts";

export interface PushSubscriptionInput {
  endpoint: string;
  keys: {
    p256dh: string;
    auth: string;
  };
  deviceLabel?: string;
  platform?: string;
  userAgent?: string;
}

export interface SanitizedPushSubscription {
  id: string;
  deviceLabel: string;
  platform: string;
  endpointHost: string;
  enabled: boolean;
  failureCount: number;
  lastSuccessAt: string | null;
  lastError: string | null;
  createdAt: string | null;
  updatedAt: string | null;
}

interface StoredPushSubscriptionDoc {
  id: string;
  ownerId: string;
  userId: string;
  endpoint: string;
  keys: {
    p256dh: string;
    auth: string;
  };
  deviceLabel: string;
  platform: string;
  userAgent?: string | null;
  enabled: boolean;
  failureCount: number;
  lastSuccessAt?: string | null;
  lastError?: string | null;
}

export interface DueDeliverySummary {
  ok: boolean;
  scannedUsers: number;
  dueCount: number;
  sentCount: number;
  failedCount: number;
  removedSubscriptions: number;
  skippedDuplicates: number;
  checkedAt: string;
}

export function getVapidPublicKey(): string {
  return (process.env.VAPID_PUBLIC_KEY || process.env.VITE_VAPID_PUBLIC_KEY || "").trim();
}

export function getVapidPrivateKey(): string {
  return (process.env.VAPID_PRIVATE_KEY || "").trim();
}

export function getVapidSubject(): string {
  const raw = (process.env.VAPID_SUBJECT || "mailto:notifications@oopsie.app").trim();
  if (raw.startsWith("mailto:") || raw.startsWith("https://")) {
    return raw;
  }
  return `mailto:${raw}`;
}

export function isVapidConfigured(): boolean {
  return Boolean(getVapidPublicKey() && getVapidPrivateKey());
}

function configureWebPush(): void {
  const publicKey = getVapidPublicKey();
  const privateKey = getVapidPrivateKey();
  if (!publicKey || !privateKey) {
    throw new Error("VAPID_NOT_CONFIGURED");
  }
  webPush.setVapidDetails(getVapidSubject(), publicKey, privateKey);
}

export function verifyCronSecretHeader(authHeader?: string): { ok: true } | { ok: false; status: number; code: string; error: string } {
  const expected = (process.env.CRON_SECRET || "").trim();
  if (!expected) {
    return {
      ok: false,
      status: 503,
      code: "CRON_SECRET_NOT_CONFIGURED",
      error: "CRON_SECRET environment variable is not configured on the server.",
    };
  }

  const header = (authHeader || "").trim();
  if (!header.startsWith("Bearer ")) {
    return {
      ok: false,
      status: 401,
      code: "CRON_UNAUTHORIZED",
      error: "Missing Bearer CRON_SECRET authorization header.",
    };
  }

  const provided = header.slice("Bearer ".length).trim();
  const expectedDigest = crypto.createHash("sha256").update(expected).digest();
  const providedDigest = crypto.createHash("sha256").update(provided).digest();
  if (!crypto.timingSafeEqual(expectedDigest, providedDigest)) {
    return {
      ok: false,
      status: 401,
      code: "CRON_UNAUTHORIZED",
      error: "Invalid CRON_SECRET token.",
    };
  }

  return { ok: true };
}

function getActionSigningSecret(): string | null {
  const secret = (
    process.env.PUSH_ACTION_SECRET ||
    process.env.CRON_SECRET ||
    process.env.VAPID_PRIVATE_KEY ||
    ""
  ).trim();
  return secret || null;
}

export function createPushActionToken(params: {
  uid: string;
  reminderId: string;
  scheduledFor?: string;
}): string | null {
  const secret = getActionSigningSecret();
  if (!secret) return null;

  const payload = {
    uid: params.uid,
    reminderId: params.reminderId,
    scheduledFor: params.scheduledFor || null,
    exp: Math.floor(Date.now() / 1000) + 24 * 3600,
  };
  const payloadB64 = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const sigB64 = crypto
    .createHmac("sha256", secret)
    .update(payloadB64)
    .digest("base64url");
  return `${payloadB64}.${sigB64}`;
}

export function verifyPushActionToken(token: string): {
  uid: string;
  reminderId: string;
  scheduledFor: string | null;
} | null {
  const secret = getActionSigningSecret();
  if (!secret || !token || !token.includes(".")) return null;

  const [payloadB64, sigB64] = token.split(".");
  if (!payloadB64 || !sigB64) return null;

  const expectedSig = crypto
    .createHmac("sha256", secret)
    .update(payloadB64)
    .digest("base64url");

  const a = Buffer.from(sigB64, "utf8");
  const b = Buffer.from(expectedSig, "utf8");
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return null;
  }

  try {
    const parsed = JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf8")) as {
      uid?: string;
      reminderId?: string;
      scheduledFor?: string | null;
      exp?: number;
    };
    if (
      typeof parsed.uid !== "string" ||
      typeof parsed.reminderId !== "string" ||
      typeof parsed.exp !== "number" ||
      parsed.exp < Math.floor(Date.now() / 1000)
    ) {
      return null;
    }
    return {
      uid: parsed.uid,
      reminderId: parsed.reminderId,
      scheduledFor: typeof parsed.scheduledFor === "string" ? parsed.scheduledFor : null,
    };
  } catch {
    return null;
  }
}

export function computeSubscriptionId(endpoint: string): string {
  const digest = crypto.createHash("sha256").update(endpoint).digest("hex").slice(0, 28);
  return `sub_${digest}`;
}

function safeEndpointHost(endpoint: string): string {
  try {
    return new URL(endpoint).host;
  } catch {
    return "push-service";
  }
}

function sanitizeTimeZone(tz?: string | null): string {
  const candidate = (tz || "UTC").trim();
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: candidate });
    return candidate;
  } catch {
    return "UTC";
  }
}

function getZonedDateParts(date: Date, timeZone: string) {
  const fmt = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });
  const map: Record<string, string> = {};
  for (const p of fmt.formatToParts(date)) {
    if (p.type !== "literal") map[p.type] = p.value;
  }
  return {
    year: Number(map.year),
    month: Number(map.month),
    day: Number(map.day),
    hour: Number(map.hour) % 24,
    minute: Number(map.minute),
    second: Number(map.second),
  };
}

function zonedWallClockToIso(
  parts: { year: number; month: number; day: number; hour: number; minute: number; second: number },
  timeZone: string
): string {
  const targetWallMs = Date.UTC(
    parts.year,
    parts.month - 1,
    parts.day,
    parts.hour,
    parts.minute,
    parts.second
  );
  let guess = new Date(targetWallMs);
  for (let i = 0; i < 4; i++) {
    const z = getZonedDateParts(guess, timeZone);
    const actualWallMs = Date.UTC(z.year, z.month - 1, z.day, z.hour, z.minute, z.second);
    const diffMs = targetWallMs - actualWallMs;
    if (Math.abs(diffMs) < 1000) break;
    guess = new Date(guess.getTime() + diffMs);
  }
  return guess.toISOString();
}

/**
 * Advances a recurring reminder by `intervalDays` while preserving the user's wall-clock
 * hour and minute across Daylight Saving Time transitions in their IANA timezone.
 */
export function computeNextRecurringSchedule(
  baseIso: string,
  intervalDays: number,
  timeZoneRaw?: string | null,
  now = new Date()
): string {
  const safeDays = Math.max(1, Math.round(intervalDays));
  const tz = sanitizeTimeZone(timeZoneRaw);
  const baseDate = new Date(baseIso);
  const startDate = Number.isNaN(baseDate.getTime()) ? now : baseDate;

  const baseParts = getZonedDateParts(startDate, tz);
  let stepMultiplier = 1;
  let candidateIso = zonedWallClockToIso(
    {
      ...baseParts,
      day: baseParts.day + safeDays * stepMultiplier,
    },
    tz
  );

  const nowMs = now.getTime();
  // Catch up cleanly to the next future slot if the reminder missed several cycles while offline,
  // avoiding a burst of duplicate catch-up alerts.
  if (Date.parse(candidateIso) <= nowMs) {
    const daysBehind = Math.max(1, Math.ceil((nowMs - startDate.getTime()) / 86400000));
    stepMultiplier = Math.max(2, Math.ceil(daysBehind / safeDays));
    candidateIso = zonedWallClockToIso(
      {
        ...baseParts,
        day: baseParts.day + safeDays * stepMultiplier,
      },
      tz
    );
    while (Date.parse(candidateIso) <= nowMs) {
      stepMultiplier += 1;
      candidateIso = zonedWallClockToIso(
        {
          ...baseParts,
          day: baseParts.day + safeDays * stepMultiplier,
        },
        tz
      );
    }
  }

  return candidateIso;
}

export function validatePushSubscriptionInput(
  raw: Partial<PushSubscriptionInput>
): { ok: true; value: PushSubscriptionInput } | { ok: false; error: string } {
  const endpoint = typeof raw.endpoint === "string" ? raw.endpoint.trim() : "";
  if (!endpoint || endpoint.length > 2048 || !endpoint.startsWith("https://")) {
    return { ok: false, error: "Push subscription endpoint must be a valid HTTPS URL." };
  }
  try {
    new URL(endpoint);
  } catch {
    return { ok: false, error: "Malformed push subscription endpoint URL." };
  }

  const p256dh = typeof raw.keys?.p256dh === "string" ? raw.keys.p256dh.trim() : "";
  const auth = typeof raw.keys?.auth === "string" ? raw.keys.auth.trim() : "";
  if (!p256dh || p256dh.length > 512 || !auth || auth.length > 256) {
    return { ok: false, error: "Push subscription cryptographic keys (p256dh, auth) are required." };
  }

  const deviceLabel =
    (typeof raw.deviceLabel === "string" ? raw.deviceLabel.trim() : "").slice(0, 120) ||
    "Web Device";
  const platform =
    (typeof raw.platform === "string" ? raw.platform.trim() : "").slice(0, 40) || "web";
  const userAgent =
    (typeof raw.userAgent === "string" ? raw.userAgent.trim() : "").slice(0, 256) || undefined;

  return {
    ok: true,
    value: {
      endpoint,
      keys: { p256dh, auth },
      deviceLabel,
      platform,
      userAgent,
    },
  };
}

export async function saveUserPushSubscription(
  uid: string,
  subInput: PushSubscriptionInput
): Promise<SanitizedPushSubscription> {
  const db = getAdminFirestore();
  const subId = computeSubscriptionId(subInput.endpoint);
  const subRef = db.collection("users").doc(uid).collection("pushSubscriptions").doc(subId);
  const nowIso = new Date().toISOString();

  const snap = await subRef.get();
  if (snap.exists) {
    await subRef.update({
      endpoint: subInput.endpoint,
      keys: subInput.keys,
      deviceLabel: subInput.deviceLabel || "Web Device",
      platform: subInput.platform || "web",
      userAgent: subInput.userAgent || null,
      enabled: true,
      failureCount: 0,
      lastError: null,
      updatedAt: FieldValue.serverTimestamp(),
    });
  } else {
    await subRef.set({
      id: subId,
      ownerId: uid,
      userId: uid,
      endpoint: subInput.endpoint,
      keys: subInput.keys,
      deviceLabel: subInput.deviceLabel || "Web Device",
      platform: subInput.platform || "web",
      userAgent: subInput.userAgent || null,
      enabled: true,
      failureCount: 0,
      lastSuccessAt: null,
      lastError: null,
      createdAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    });
  }

  return {
    id: subId,
    deviceLabel: subInput.deviceLabel || "Web Device",
    platform: subInput.platform || "web",
    endpointHost: safeEndpointHost(subInput.endpoint),
    enabled: true,
    failureCount: 0,
    lastSuccessAt: null,
    lastError: null,
    createdAt: nowIso,
    updatedAt: nowIso,
  };
}

export async function listUserPushSubscriptions(uid: string): Promise<SanitizedPushSubscription[]> {
  const db = getAdminFirestore();
  const snap = await db.collection("users").doc(uid).collection("pushSubscriptions").get();
  return snap.docs.map((docSnap) => {
    const data = docSnap.data() as Record<string, unknown>;
    const createdTs = data.createdAt as { toDate?: () => Date } | undefined;
    const updatedTs = data.updatedAt as { toDate?: () => Date } | undefined;
    return {
      id: typeof data.id === "string" ? data.id : docSnap.id,
      deviceLabel: typeof data.deviceLabel === "string" ? data.deviceLabel : "Web Device",
      platform: typeof data.platform === "string" ? data.platform : "web",
      endpointHost:
        typeof data.endpoint === "string" ? safeEndpointHost(data.endpoint) : "push-service",
      enabled: data.enabled !== false,
      failureCount: typeof data.failureCount === "number" ? data.failureCount : 0,
      lastSuccessAt: typeof data.lastSuccessAt === "string" ? data.lastSuccessAt : null,
      lastError: typeof data.lastError === "string" ? data.lastError : null,
      createdAt: createdTs?.toDate ? createdTs.toDate().toISOString() : null,
      updatedAt: updatedTs?.toDate ? updatedTs.toDate().toISOString() : null,
    };
  });
}

export async function deleteUserPushSubscription(
  uid: string,
  params: { subscriptionId?: string; endpoint?: string }
): Promise<boolean> {
  const db = getAdminFirestore();
  const col = db.collection("users").doc(uid).collection("pushSubscriptions");

  let targetId = params.subscriptionId?.trim();
  if (!targetId && params.endpoint?.trim()) {
    targetId = computeSubscriptionId(params.endpoint.trim());
  }

  if (targetId) {
    const ref = col.doc(targetId);
    const snap = await ref.get();
    if (!snap.exists) return false;
    await ref.delete();
    return true;
  }

  // Delete all device subscriptions for user if no specific device ID or endpoint given
  const allSnap = await col.get();
  if (allSnap.empty) return false;
  await Promise.all(allSnap.docs.map((d) => d.ref.delete()));
  return true;
}

async function writeNotificationLog(params: {
  uid: string;
  reminderId: string;
  subscriptionId: string | null;
  status: "sent" | "failed" | "expired_removed" | "skipped_duplicate" | "test_sent";
  scheduledFor?: string | null;
  attemptCount: number;
  errorMessage?: string | null;
  sentAt?: string | null;
}) {
  try {
    const db = getAdminFirestore();
    const logId = `nlog_${Date.now()}_${crypto.randomUUID().slice(0, 8)}`;
    await db
      .collection("users")
      .doc(params.uid)
      .collection("notificationLogs")
      .doc(logId)
      .set({
        id: logId,
        ownerId: params.uid,
        userId: params.uid,
        reminderId: params.reminderId.slice(0, 128),
        subscriptionId: params.subscriptionId ? params.subscriptionId.slice(0, 128) : null,
        status: params.status,
        scheduledFor: params.scheduledFor ? params.scheduledFor.slice(0, 64) : null,
        attemptCount: Math.max(0, Math.min(20, params.attemptCount)),
        errorMessage: params.errorMessage ? params.errorMessage.slice(0, 300) : null,
        sentAt: params.sentAt ? params.sentAt.slice(0, 64) : null,
        createdAt: FieldValue.serverTimestamp(),
      });
  } catch (err) {
    console.warn("[Oopsie notification log write failed]", err);
  }
}

async function sendWebPushWithRetry(
  sub: StoredPushSubscriptionDoc,
  payloadString: string,
  uid: string,
  reminderId: string,
  scheduledFor: string | null,
  isTest = false
): Promise<{ ok: boolean; expired: boolean; attempts: number; error?: string }> {
  configureWebPush();
  const db = getAdminFirestore();
  const subRef = db.collection("users").doc(uid).collection("pushSubscriptions").doc(sub.id);

  let lastErrMsg = "";
  let attempts = 0;

  for (let attempt = 1; attempt <= 3; attempt++) {
    attempts = attempt;
    try {
      await webPush.sendNotification(
        {
          endpoint: sub.endpoint,
          keys: sub.keys,
        },
        payloadString,
        {
          TTL: 3600,
          urgency: "high",
        }
      );

      const nowIso = new Date().toISOString();
      await subRef
        .update({
          failureCount: 0,
          lastSuccessAt: nowIso,
          lastError: null,
          updatedAt: FieldValue.serverTimestamp(),
        })
        .catch(() => {});

      await writeNotificationLog({
        uid,
        reminderId,
        subscriptionId: sub.id,
        status: isTest ? "test_sent" : "sent",
        scheduledFor,
        attemptCount: attempt,
        sentAt: nowIso,
      });

      return { ok: true, expired: false, attempts };
    } catch (err) {
      const statusCode = Number((err as { statusCode?: unknown })?.statusCode || 0);
      lastErrMsg = err instanceof Error ? err.message : String(err);

      // Permanent invalid / expired / unsubscribed endpoint
      if (statusCode === 404 || statusCode === 410 || statusCode === 403 || statusCode === 401) {
        await subRef.delete().catch(() => {});
        await writeNotificationLog({
          uid,
          reminderId,
          subscriptionId: sub.id,
          status: "expired_removed",
          scheduledFor,
          attemptCount: attempt,
          errorMessage: `HTTP ${statusCode}: ${lastErrMsg}`,
        });
        return { ok: false, expired: true, attempts, error: lastErrMsg };
      }

      const retryable = statusCode === 429 || statusCode >= 500 || statusCode === 0;
      if (retryable && attempt < 3) {
        await new Promise((r) => setTimeout(r, attempt * 300));
        continue;
      }
      break;
    }
  }

  const nextFailures = (sub.failureCount || 0) + 1;
  await subRef
    .update({
      failureCount: nextFailures,
      enabled: nextFailures < 5,
      lastError: lastErrMsg.slice(0, 240),
      updatedAt: FieldValue.serverTimestamp(),
    })
    .catch(() => {});

  await writeNotificationLog({
    uid,
    reminderId,
    subscriptionId: sub.id,
    status: "failed",
    scheduledFor,
    attemptCount: attempts,
    errorMessage: lastErrMsg,
  });

  return { ok: false, expired: false, attempts, error: lastErrMsg };
}

export async function sendTestWebPushToUser(uid: string): Promise<{
  deviceCount: number;
  sentCount: number;
  removedCount: number;
  failedCount: number;
}> {
  configureWebPush();
  const db = getAdminFirestore();
  const subsSnap = await db
    .collection("users")
    .doc(uid)
    .collection("pushSubscriptions")
    .where("enabled", "==", true)
    .get();

  const subs = subsSnap.docs.map((d) => d.data() as StoredPushSubscriptionDoc);
  if (subs.length === 0) {
    return { deviceCount: 0, sentCount: 0, removedCount: 0, failedCount: 0 };
  }

  const payload = JSON.stringify({
    appName: "Oopsie",
    title: "Oopsie: Test Background Push",
    reminderTitle: "Test Background Push",
    body: "Push notifications are working on this device, even when Oopsie is in the background.",
    itemId: "test-alarm",
    tag: `oopsie-test-${Date.now()}`,
    url: "/",
  });

  let sentCount = 0;
  let removedCount = 0;
  let failedCount = 0;

  for (const sub of subs) {
    const res = await sendWebPushWithRetry(
      sub,
      payload,
      uid,
      "test-alarm",
      new Date().toISOString(),
      true
    );
    if (res.ok) sentCount += 1;
    else if (res.expired) removedCount += 1;
    else failedCount += 1;
  }

  return {
    deviceCount: subs.length,
    sentCount,
    removedCount,
    failedCount,
  };
}

export async function deliverDueReminders(now = new Date()): Promise<DueDeliverySummary> {
  configureWebPush();
  const db = getAdminFirestore();
  const nowMs = now.getTime();
  const nowIso = now.toISOString();
  const userRefs = await db.collection("users").listDocuments();

  let scannedUsers = 0;
  let dueCount = 0;
  let sentCount = 0;
  let failedCount = 0;
  let removedSubscriptions = 0;
  let skippedDuplicates = 0;

  for (const userRef of userRefs) {
    scannedUsers += 1;
    const uid = userRef.id;

    const subsSnap = await userRef
      .collection("pushSubscriptions")
      .where("enabled", "==", true)
      .get();

    if (subsSnap.empty) continue;
    const activeSubs = subsSnap.docs.map((d) => d.data() as StoredPushSubscriptionDoc);

    const userDocSnap = await userRef.get().catch(() => null);
    const userTimezone = sanitizeTimeZone(
      (userDocSnap?.data()?.timezone as string | undefined) || "UTC"
    );

    const remindersSnap = await userRef
      .collection("reminders")
      .where("status", "in", ["needs_action", "waiting"])
      .get();

    for (const remDoc of remindersSnap.docs) {
      const data = remDoc.data() as Record<string, unknown>;
      const preEffectiveIso =
        (typeof data.snoozeUntil === "string" && data.snoozeUntil) ||
        (typeof data.scheduledAt === "string" && data.scheduledAt) ||
        (typeof data.dueAt === "string" && data.dueAt) ||
        "";
      const preDueMs = Date.parse(preEffectiveIso);
      if (Number.isNaN(preDueMs) || preDueMs > nowMs) continue;

      const preLastSent =
        (typeof data.notificationSentAt === "string" && data.notificationSentAt) ||
        (typeof data.lastNotifiedAt === "string" && data.lastNotifiedAt) ||
        "";
      if (preLastSent && Date.parse(preLastSent) >= preDueMs) {
        continue;
      }
      if (
        typeof data.claimLockUntil === "string" &&
        Date.parse(data.claimLockUntil) > nowMs
      ) {
        skippedDuplicates += 1;
        continue;
      }

      // Atomically claim the reminder in a Firestore transaction so concurrent cron invocations never double-deliver
      const claimed = await db.runTransaction(async (tx) => {
        const freshSnap = await tx.get(remDoc.ref);
        if (!freshSnap.exists) return null;
        const fresh = freshSnap.data() as Record<string, unknown>;
        if (fresh.status === "closed") return null;

        const effectiveIso =
          (typeof fresh.snoozeUntil === "string" && fresh.snoozeUntil) ||
          (typeof fresh.scheduledAt === "string" && fresh.scheduledAt) ||
          (typeof fresh.dueAt === "string" && fresh.dueAt) ||
          "";
        const effectiveMs = Date.parse(effectiveIso);
        if (Number.isNaN(effectiveMs) || effectiveMs > nowMs) return null;

        const lastSentIso =
          (typeof fresh.notificationSentAt === "string" && fresh.notificationSentAt) ||
          (typeof fresh.lastNotifiedAt === "string" && fresh.lastNotifiedAt) ||
          "";
        if (lastSentIso && Date.parse(lastSentIso) >= effectiveMs) {
          return { duplicate: true as const };
        }

        if (
          typeof fresh.claimLockUntil === "string" &&
          Date.parse(fresh.claimLockUntil) > nowMs
        ) {
          return { duplicate: true as const };
        }

        const rule = (fresh.followUpRule as Record<string, unknown> | undefined) || {};
        const intervalDays =
          rule.enabled === true &&
          typeof rule.intervalDays === "number" &&
          rule.intervalDays > 0
            ? rule.intervalDays
            : null;
        const remTimezone = sanitizeTimeZone(
          (typeof fresh.timezone === "string" && fresh.timezone) || userTimezone
        );

        const existingTimeline = Array.isArray(fresh.timeline)
          ? fresh.timeline.slice(-199)
          : [];
        const lockUntilIso = new Date(nowMs + 90_000).toISOString();

        const nextPatch: Record<string, unknown> = {
          notificationSentAt: nowIso,
          lastNotifiedAt: nowIso,
          claimLockUntil: lockUntilIso,
          snoozeUntil: null,
          lastActivityAt: nowIso,
          updatedAt: FieldValue.serverTimestamp(),
        };

        if (intervalDays) {
          const nextIso = computeNextRecurringSchedule(
            effectiveIso,
            intervalDays,
            remTimezone,
            now
          );
          nextPatch.dueAt = nextIso;
          nextPatch.scheduledAt = nextIso;
          nextPatch.timeline = [
            ...existingTimeline,
            {
              id: crypto.randomUUID(),
              type: "reminded",
              text: `Background reminder sent; next recurring follow-up scheduled.`,
              timestamp: nowIso,
              meta: { nextFollowUpAt: nextIso },
            },
          ];
        } else {
          nextPatch.timeline = [
            ...existingTimeline,
            {
              id: crypto.randomUUID(),
              type: "reminded",
              text: "Background push reminder delivered.",
              timestamp: nowIso,
            },
          ];
        }

        tx.update(remDoc.ref, nextPatch);

        return {
          duplicate: false as const,
          reminderId: typeof fresh.id === "string" ? fresh.id : remDoc.id,
          title: typeof fresh.title === "string" ? fresh.title : "Oopsie Reminder",
          description:
            (typeof fresh.description === "string" && fresh.description) ||
            (typeof rule.description === "string" && rule.description) ||
            null,
          person: typeof fresh.person === "string" ? fresh.person : null,
          scheduledFor: effectiveIso,
        };
      });

      if (!claimed) continue;
      if (claimed.duplicate) {
        skippedDuplicates += 1;
        await writeNotificationLog({
          uid,
          reminderId: remDoc.id,
          subscriptionId: null,
          status: "skipped_duplicate",
          scheduledFor: preEffectiveIso,
          attemptCount: 0,
        });
        continue;
      }

      dueCount += 1;
      const bodyText =
        claimed.description ||
        (claimed.person
          ? `Follow-up with ${claimed.person} — tap to update or snooze.`
          : "Tap to record what happened next or snooze.");

      const actionToken = createPushActionToken({
        uid,
        reminderId: claimed.reminderId,
        scheduledFor: claimed.scheduledFor,
      });

      const payloadString = JSON.stringify({
        appName: "Oopsie",
        title: `Oopsie: ${claimed.title}`,
        reminderTitle: claimed.title,
        description: claimed.description || "",
        body: bodyText,
        itemId: claimed.reminderId,
        tag: `oopsie-alarm-${claimed.reminderId}`,
        url: `/?alarmAction=open&itemId=${encodeURIComponent(claimed.reminderId)}`,
        actionToken,
      });

      for (const sub of activeSubs) {
        const res = await sendWebPushWithRetry(
          sub,
          payloadString,
          uid,
          claimed.reminderId,
          claimed.scheduledFor,
          false
        );
        if (res.ok) sentCount += 1;
        else if (res.expired) removedSubscriptions += 1;
        else failedCount += 1;
      }
    }
  }

  return {
    ok: true,
    scannedUsers,
    dueCount,
    sentCount,
    failedCount,
    removedSubscriptions,
    skippedDuplicates,
    checkedAt: nowIso,
  };
}

export async function handleServerPushAction(params: {
  uid: string;
  reminderId: string;
  action: "snooze-10" | "done";
}): Promise<{ ok: boolean; newDueAtIso?: string }> {
  const db = getAdminFirestore();
  const remRef = db
    .collection("users")
    .doc(params.uid)
    .collection("reminders")
    .doc(params.reminderId);

  const nowIso = new Date().toISOString();
  const snoozeDueIso = new Date(Date.now() + 10 * 60_000).toISOString();

  const updated = await db.runTransaction(async (tx) => {
    const snap = await tx.get(remRef);
    if (!snap.exists) return null;
    const data = snap.data() as Record<string, unknown>;
    const existingTimeline = Array.isArray(data.timeline) ? data.timeline.slice(-199) : [];
    const currentSnoozeCount =
      typeof data.snoozeCount === "number" ? data.snoozeCount : 0;

    if (params.action === "snooze-10") {
      tx.update(remRef, {
        dueAt: snoozeDueIso,
        scheduledAt: snoozeDueIso,
        snoozeUntil: snoozeDueIso,
        snoozeCount: currentSnoozeCount + 1,
        notificationSentAt: null,
        lastNotifiedAt: null,
        claimLockUntil: null,
        lastActivityAt: nowIso,
        updatedAt: FieldValue.serverTimestamp(),
        timeline: [
          ...existingTimeline,
          {
            id: crypto.randomUUID(),
            type: "snoozed",
            text: "Snoozed (10 min) from notification.",
            timestamp: nowIso,
            meta: { nextFollowUpAt: snoozeDueIso, snoozeMinutes: 10 },
          },
        ],
      });
      return { ok: true, newDueAtIso: snoozeDueIso };
    }

    tx.update(remRef, {
      status: "closed",
      closedAt: nowIso,
      snoozeUntil: null,
      claimLockUntil: null,
      lastActivityAt: nowIso,
      updatedAt: FieldValue.serverTimestamp(),
      timeline: [
        ...existingTimeline,
        {
          id: crypto.randomUUID(),
          type: "closed",
          text: "Marked done from notification.",
          timestamp: nowIso,
        },
      ],
    });
    return { ok: true };
  });

  if (!updated) {
    return { ok: false };
  }
  return updated;
}
