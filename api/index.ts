import type { Request, Response } from "express";
import { createApiApp } from "../server/app.ts";

let cachedApp: ReturnType<typeof createApiApp> | null = null;

function getApp() {
  if (!cachedApp) {
    cachedApp = createApiApp();
  }
  return cachedApp;
}

export default function handler(req: Request, res: Response): Promise<void> {
  return new Promise<void>((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      resolve();
    };

    res.once("finish", done);
    res.once("close", done);

    try {
      const app = getApp();
      app(req, res, (err?: unknown) => {
        if (err && !res.headersSent) {
          console.error("[Vercel API handler error]", err instanceof Error ? err.message : String(err));
          res.status(500).json({
            error: "Unexpected server error while processing your request.",
            code: "INTERNAL_SERVER_ERROR",
          });
        }
        done();
      });
    } catch (err) {
      console.error("[Vercel API init error]", err instanceof Error ? err.message : String(err));
      if (!res.headersSent) {
        res.status(500).json({
          error: "Server initialization failed.",
          code: "SERVER_INIT_ERROR",
        });
      }
      done();
    }
  });
}
