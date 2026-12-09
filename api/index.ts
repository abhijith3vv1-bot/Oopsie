import type { Request, Response } from "express";
import { createApiApp } from "../server/app.ts";

let cachedApp: ReturnType<typeof createApiApp> | null = null;

function getApp() {
  if (!cachedApp) {
    cachedApp = createApiApp();
  }
  return cachedApp;
}

export default function handler(req: Request, res: Response): void {
  const app = getApp();
  app(req, res);
}
