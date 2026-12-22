import "dotenv/config";
import express, { type Request, Response, NextFunction } from "express";
import { sessionMiddleware } from "./session";
import { registerRoutes } from "./routes";
import { serveStatic } from "./static";
import { ensureGiglParks } from "./gigl-import";
import { ensureCityColumn, ensureEdinburghParks } from "./edinburgh-import";
import { ensureAppTables } from "./app-tables";
import { createServer } from "http";

const app = express();
// Trust Railway/Caddy reverse proxy so req.get("host") and req.get("x-forwarded-proto") work
app.set("trust proxy", 1);
const httpServer = createServer(app);

declare module "http" {
  interface IncomingMessage {
    rawBody: unknown;
  }
}

app.use(
  express.json({
    verify: (req, _res, buf) => {
      req.rawBody = buf;
    },
  }),
);

app.use(express.urlencoded({ extended: false }));

// Sign-in sessions: stored in PostgreSQL, renewed on use, so people stay signed in while they
// keep using the app (see server/session.ts).
app.use(sessionMiddleware());

export function log(message: string, source = "express") {
  const formattedTime = new Date().toLocaleTimeString("en-US", {
    hour: "numeric",
    minute: "2-digit",
    second: "2-digit",
    hour12: true,
  });

  console.log(`${formattedTime} [${source}] ${message}`);
}

app.use((req, res, next) => {
  const start = Date.now();
  const path = req.path;
  let capturedJsonResponse: Record<string, any> | undefined = undefined;

  const originalResJson = res.json;
  res.json = function (bodyJson, ...args) {
    capturedJsonResponse = bodyJson;
    return originalResJson.apply(res, [bodyJson, ...args]);
  };

  res.on("finish", () => {
    const duration = Date.now() - start;
    if (path.startsWith("/api")) {
      let logLine = `${req.method} ${path} ${res.statusCode} in ${duration}ms`;
      if (capturedJsonResponse) {
        // IMPORTANT: never call JSON.stringify on the full response — large responses
        // (e.g. /api/parks with 3000+ parks + polygon arrays, or sync-latest with
        // matched park objects) would block the event loop for several seconds.
        // Instead: log array length for arrays, or only scalar top-level values for
        // objects (skipping any nested arrays/objects that could be huge).
        if (Array.isArray(capturedJsonResponse)) {
          logLine += ` :: [${capturedJsonResponse.length} items]`;
        } else {
          const safe: Record<string, unknown> = {};
          for (const [k, v] of Object.entries(capturedJsonResponse)) {
            if (v === null || typeof v !== "object") safe[k] = v;
          }
          logLine += ` :: ${JSON.stringify(safe)}`;
        }
      }

      log(logLine);
    }
  });

  next();
});

(async () => {
  // Every page reads the parks table's city column, so make sure it exists before answering.
  await ensureCityColumn().catch((err) => console.error("[Cities] Failed to add the city column:", err));

  await registerRoutes(httpServer, app);

  app.use((err: any, _req: Request, res: Response, next: NextFunction) => {
    const status = err.status || err.statusCode || 500;
    const message = err.message || "Internal Server Error";

    console.error("Internal Server Error:", err);

    if (res.headersSent) {
      return next(err);
    }

    return res.status(status).json({ message });
  });

  if (process.env.NODE_ENV === "production") {
    serveStatic(app);
  } else {
    const { setupVite } = await import("./vite");
    await setupVite(httpServer, app);
  }

  const port = parseInt(process.env.PORT || "5000", 10);
  httpServer.listen(port, () => {
    log(`serving on port ${port}`);
    // Database set-up that runs in the background after the server is up (so health checks
    // pass): new tables, then the one-time park imports for London and Edinburgh. Failures are only logged — they
    // must never take the site down.
    ensureAppTables()
      .catch((err) => console.error("[App tables] Failed:", err))
      .then(() => ensureGiglParks())
      .catch((err) => console.error("[GiGL import] Failed:", err))
      .then(() => ensureEdinburghParks())
      .catch((err) => console.error("[Edinburgh import] Failed:", err));
  });
})().catch((err) => {
  console.error("=== STARTUP CRASH ===");
  console.error("Error:", err.message);
  console.error("Stack:", err.stack);
  console.error("=====================");
  process.exit(1);
});
