import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { cert, getApp, getApps, initializeApp, type App, type ServiceAccount } from "firebase-admin/app";
import { getFirestore, type Firestore } from "firebase-admin/firestore";

interface AppletFirebaseConfig {
  projectId?: string;
  firestoreDatabaseId?: string;
}

function readAppletFirebaseConfig(): AppletFirebaseConfig {
  const candidates = [
    path.resolve(process.cwd(), "firebase-applet-config.json"),
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../firebase-applet-config.json"),
  ];
  for (const candidate of candidates) {
    try {
      const raw = fs.readFileSync(candidate, "utf8");
      const parsed = JSON.parse(raw) as AppletFirebaseConfig;
      if (parsed && typeof parsed === "object") {
        return parsed;
      }
    } catch {
      // Check next candidate path
    }
  }
  return {};
}

const appletConfig = readAppletFirebaseConfig();

export const ADMIN_PROJECT_ID =
  process.env.FIREBASE_PROJECT_ID ||
  appletConfig.projectId ||
  "gen-lang-client-0853462519";

export const ADMIN_FIRESTORE_DATABASE_ID =
  process.env.FIREBASE_FIRESTORE_DATABASE_ID ||
  appletConfig.firestoreDatabaseId ||
  "(default)";

function resolveServiceAccountFromEnv(): ServiceAccount | null {
  const rawJson = (process.env.FIREBASE_SERVICE_ACCOUNT_JSON || "").trim();
  if (rawJson) {
    try {
      const decoded = rawJson.startsWith("{")
        ? rawJson
        : Buffer.from(rawJson, "base64").toString("utf8");
      const parsed = JSON.parse(decoded) as ServiceAccount & {
        project_id?: string;
        client_email?: string;
        private_key?: string;
      };
      const privateKey = (parsed.privateKey || parsed.private_key || "").replace(/\\n/g, "\n");
      const clientEmail = parsed.clientEmail || parsed.client_email;
      const projectId = parsed.projectId || parsed.project_id || ADMIN_PROJECT_ID;
      if (clientEmail && privateKey) {
        return { projectId, clientEmail, privateKey };
      }
    } catch (err) {
      console.warn("[Oopsie Firebase Admin] Failed to parse FIREBASE_SERVICE_ACCOUNT_JSON:", err);
    }
  }

  const clientEmail = (process.env.FIREBASE_CLIENT_EMAIL || "").trim();
  const privateKeyRaw = (process.env.FIREBASE_PRIVATE_KEY || "").trim();
  if (clientEmail && privateKeyRaw) {
    return {
      projectId: ADMIN_PROJECT_ID,
      clientEmail,
      privateKey: privateKeyRaw.replace(/\\n/g, "\n"),
    };
  }

  return null;
}

export function hasExplicitServiceAccountEnv(): boolean {
  return Boolean(
    (process.env.FIREBASE_SERVICE_ACCOUNT_JSON || "").trim() ||
      ((process.env.FIREBASE_CLIENT_EMAIL || "").trim() &&
        (process.env.FIREBASE_PRIVATE_KEY || "").trim())
  );
}

let cachedApp: App | null = null;
let cachedDb: Firestore | null = null;

export function getAdminApp(): App {
  if (cachedApp) return cachedApp;
  if (getApps().length > 0) {
    cachedApp = getApp();
    return cachedApp;
  }

  const serviceAccount = resolveServiceAccountFromEnv();
  if (serviceAccount) {
    cachedApp = initializeApp({
      credential: cert(serviceAccount),
      projectId: serviceAccount.projectId || ADMIN_PROJECT_ID,
    });
  } else {
    // Use Application Default Credentials on GCP / Cloud Run / AI Studio runtime
    cachedApp = initializeApp({
      projectId: ADMIN_PROJECT_ID,
    });
  }

  return cachedApp;
}

export function getAdminFirestore(): Firestore {
  if (cachedDb) return cachedDb;
  const app = getAdminApp();
  cachedDb =
    ADMIN_FIRESTORE_DATABASE_ID && ADMIN_FIRESTORE_DATABASE_ID !== "(default)"
      ? getFirestore(app, ADMIN_FIRESTORE_DATABASE_ID)
      : getFirestore(app);
  return cachedDb;
}

export function classifyAdminFirestoreError(err: unknown): {
  status: number;
  code: string;
  message: string;
} {
  const raw = err instanceof Error ? err.message : String(err);
  const codeNum = (err as { code?: unknown })?.code;

  if (
    codeNum === 7 ||
    /PERMISSION_DENIED|insufficient permissions|Missing or insufficient permissions/i.test(raw)
  ) {
    return {
      status: 503,
      code: "FIRESTORE_ADMIN_IAM_REQUIRED",
      message:
        "Server-side Firestore Admin access is blocked by project IAM/billing permissions. On Starter Tier, upgrade the project and grant roles/datastore.user (or configure FIREBASE_SERVICE_ACCOUNT_JSON on Vercel).",
    };
  }

  if (
    /Could not load the default credentials|ENOTFOUND metadata|default credentials|credential/i.test(
      raw
    )
  ) {
    return {
      status: 503,
      code: "FIRESTORE_ADMIN_CREDENTIALS_MISSING",
      message:
        "Firebase Admin credentials are not configured on this server. Set FIREBASE_SERVICE_ACCOUNT_JSON (or FIREBASE_CLIENT_EMAIL + FIREBASE_PRIVATE_KEY) in environment variables.",
    };
  }

  return {
    status: 500,
    code: "FIRESTORE_ADMIN_ERROR",
    message: "Server database operation failed.",
  };
}
