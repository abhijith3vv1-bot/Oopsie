import express from "express";
import type { Request, Response } from "express";
import http from "http";
import path from "path";
import { fileURLToPath } from "url";
import { createApiApp } from "./server/app.ts";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const portArgIndex = process.argv.indexOf("--port");
const cliPort =
  portArgIndex !== -1 && process.argv[portArgIndex + 1]
    ? Number(process.argv[portArgIndex + 1])
    : NaN;
const PORT =
  !Number.isNaN(cliPort) && cliPort > 0
    ? cliPort
    : Number(process.env.PORT || 3000);

async function startServer() {
  const app = createApiApp();
  const httpServer = http.createServer(app);

  // Vite middleware in development, static assets in production
  if (process.env.NODE_ENV !== "production") {
    const vitePromise = import("vite").then(({ createServer: createViteServer }) =>
      createViteServer({
        server: {
          middlewareMode: true,
          ws: { server: httpServer },
          ...(process.env.DISABLE_HMR === "true" ? { hmr: false } : {}),
        },
        appType: "spa",
      })
    );

    vitePromise.catch((err) => {
      console.error("[Vite startup error]", err);
      process.exit(1);
    });

    app.use(async (req, res, next) => {
      try {
        const vite = await vitePromise;
        vite.middlewares(req, res, next);
      } catch (err) {
        next(err);
      }
    });
  } else {
    const distPath = path.resolve(__dirname, "dist");
    app.use(express.static(distPath));
    app.get("*", (_req: Request, res: Response) => {
      res.sendFile(path.join(distPath, "index.html"));
    });
  }

  httpServer.listen(PORT, "0.0.0.0", () => {
    console.log(`Oopsie server running on http://localhost:${PORT}`);
  });
}

startServer();
