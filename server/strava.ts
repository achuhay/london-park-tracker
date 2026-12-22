import type { Express, Request, Response, NextFunction } from "express";
import { db } from "./db";
import { stravaTokens, stravaActivities, parkVisits, parks } from "@shared/schema";
import { eq, and, lt, desc, sql, isNotNull, gte, inArray } from "drizzle-orm";
import { storage } from "./storage";
import crypto from "crypto";
import { buildParkIndex, matchRoute } from "./park-matching";
import { CITIES, DEFAULT_CITY, cityPath, toCity, type CitySlug } from "@shared/cities";

const STRAVA_CLIENT_ID = process.env.STRAVA_CLIENT_ID;
const STRAVA_CLIENT_SECRET = process.env.STRAVA_CLIENT_SECRET;
// Derive the public URL for OAuth redirects.
// Priority: APP_URL (explicit override) > request Host header (from reverse proxy)
// Note: RAILWAY_PUBLIC_DOMAIN often contains Railway's internal domain, not custom domains,
// so we don't use it — we rely on the Host header instead (requires trust proxy).
const APP_URL = process.env.APP_URL || undefined;

// State storage for CSRF protection (in production, use Redis/DB)
// No userId stored — the athlete ID from Strava becomes the userId after OAuth
// city: the page they pressed Connect on, so they land back there afterwards
const oauthStates = new Map<string, { expiresAt: number; city: CitySlug }>();

// Auth middleware: checks for a valid session (set after Strava OAuth login).
// Returns 401 if no session — the frontend shows a "Connect Strava" prompt.
const authMiddleware = (req: any, res: any, next: any) => {
  if (req.session?.userId) {
    req.user = { claims: { sub: req.session.userId } };
    next();
  } else {
    res.status(401).json({ error: "Not logged in" });
  }
};

interface StravaTokenResponse {
  token_type: string;
  expires_at: number;
  expires_in: number;
  refresh_token: string;
  access_token: string;
  athlete: {
    id: number;
    firstname: string;
    lastname: string;
  };
}

interface StravaActivity {
  id: number;
  name: string;
  type: string;
  start_date: string;
  distance: number;
  moving_time: number;
  map?: {
    summary_polyline?: string;
    polyline?: string;
  };
}

// Decode Google polyline to array of [lat, lng]
export function decodePolyline(encoded: string): [number, number][] {
  const points: [number, number][] = [];
  let index = 0, lat = 0, lng = 0;

  while (index < encoded.length) {
    let b, shift = 0, result = 0;
    do {
      b = encoded.charCodeAt(index++) - 63;
      result |= (b & 0x1f) << shift;
      shift += 5;
    } while (b >= 0x20);
    const dlat = ((result & 1) ? ~(result >> 1) : (result >> 1));
    lat += dlat;

    shift = 0;
    result = 0;
    do {
      b = encoded.charCodeAt(index++) - 63;
      result |= (b & 0x1f) << shift;
      shift += 5;
    } while (b >= 0x20);
    const dlng = ((result & 1) ? ~(result >> 1) : (result >> 1));
    lng += dlng;

    points.push([lat / 1e5, lng / 1e5]);
  }

  return points;
}

// ── Strava access tokens ──────────────────────────────────────────────────────────────────
// Strava gives us two keys per person: an "access token" that works for 6 hours, and a
// "refresh token" that we trade for a new access token when it runs out. Strava may hand back
// a NEW refresh token when we do that, and the old one stops working straight away. So the
// rules are:
//   1. Always save the newest refresh token.
//   2. Never refresh the same person's token twice at the same moment (the slower request would
//      use a refresh token that has just stopped working).
//   3. Never throw a person's tokens away because Strava or the network had a hiccup. Only
//      Strava saying "that refresh token is no good" means they need to reconnect.

const STRAVA_TOKEN_URL = "https://www.strava.com/api/v3/oauth/token";
/** Refresh a few minutes early so a token can't run out halfway through a sync. */
const REFRESH_MARGIN_MS = 5 * 60 * 1000;

export type StravaAccess =
  | { ok: true; accessToken: string }
  /** not_connected: no Strava tokens stored. needs_reconnect: Strava rejected our refresh
   *  token (access revoked, or replaced), so the person must connect again. temporary:
   *  Strava or the network failed this time; the tokens are kept and we try again next time. */
  | { ok: false; reason: "not_connected" | "needs_reconnect" | "temporary" };

const refreshesInFlight = new Map<string, Promise<StravaAccess>>();

function isFresh(token: { expiresAt: Date | string }): boolean {
  return new Date(token.expiresAt).getTime() - Date.now() > REFRESH_MARGIN_MS;
}

async function loadToken(userId: string) {
  const [token] = await db.select().from(stravaTokens).where(eq(stravaTokens.userId, userId));
  return token;
}

/** True when Strava's reply means the refresh token itself is dead (rather than a passing fault
 *  or a problem with our own app's settings, which reconnecting wouldn't fix). */
function isRejectedRefreshToken(status: number, body: string): boolean {
  return (status === 400 || status === 401) && /refresh_?token/i.test(body) && /invalid/i.test(body);
}

/** Returns a working access token for this person, refreshing it with Strava if needed. */
export async function getStravaAccess(userId: string): Promise<StravaAccess> {
  try {
    const token = await loadToken(userId);
    if (!token) return { ok: false, reason: "not_connected" };
    if (isFresh(token)) return { ok: true, accessToken: token.accessToken };

    // If a refresh for this person is already running, wait for that one instead of starting another.
    let pending = refreshesInFlight.get(userId);
    if (!pending) {
      pending = refreshStravaToken(userId).finally(() => refreshesInFlight.delete(userId));
      refreshesInFlight.set(userId, pending);
    }
    return await pending;
  } catch (error) {
    console.error(`[Strava] Couldn't check tokens for ${userId}:`, error);
    return { ok: false, reason: "temporary" };
  }
}

async function refreshStravaToken(userId: string): Promise<StravaAccess> {
  // Re-read the stored token: another request may have refreshed it a moment ago.
  const token = await loadToken(userId);
  if (!token) return { ok: false, reason: "not_connected" };
  if (isFresh(token)) return { ok: true, accessToken: token.accessToken };

  if (!STRAVA_CLIENT_ID || !STRAVA_CLIENT_SECRET) {
    console.error("[Strava] STRAVA_CLIENT_ID / STRAVA_CLIENT_SECRET are not set, so tokens can't be refreshed");
    return { ok: false, reason: "temporary" };
  }

  let response: globalThis.Response;
  try {
    response = await fetch(STRAVA_TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        client_id: STRAVA_CLIENT_ID,
        client_secret: STRAVA_CLIENT_SECRET,
        grant_type: "refresh_token",
        refresh_token: token.refreshToken,
      }),
      signal: AbortSignal.timeout(15_000),
    });
  } catch (error: any) {
    console.warn(`[Strava] Couldn't reach Strava to refresh ${userId}'s token (${error?.message}); keeping their tokens and trying again next time`);
    return { ok: false, reason: "temporary" };
  }

  if (!response.ok) {
    const body = await response.text().catch(() => "");
    if (isRejectedRefreshToken(response.status, body)) {
      // A reconnect may have saved a new refresh token while we were waiting on Strava.
      const latest = await loadToken(userId);
      if (latest && latest.refreshToken !== token.refreshToken) {
        return isFresh(latest) ? { ok: true, accessToken: latest.accessToken } : refreshStravaToken(userId);
      }
      console.warn(`[Strava] Strava rejected ${userId}'s refresh token (${response.status} ${body.slice(0, 200)}); they need to reconnect Strava`);
      return { ok: false, reason: "needs_reconnect" };
    }
    console.error(`[Strava] Token refresh for ${userId} failed (${response.status} ${body.slice(0, 200)}); keeping their tokens and trying again next time`);
    return { ok: false, reason: "temporary" };
  }

  let data: StravaTokenResponse;
  try {
    data = await response.json();
  } catch {
    console.error(`[Strava] Token refresh for ${userId} returned something that wasn't JSON; trying again next time`);
    return { ok: false, reason: "temporary" };
  }
  if (!data?.access_token) {
    console.error(`[Strava] Token refresh for ${userId} returned no access token; trying again next time`);
    return { ok: false, reason: "temporary" };
  }

  const expiresAt = Number.isFinite(data.expires_at)
    ? new Date(data.expires_at * 1000)
    : new Date(Date.now() + (data.expires_in || 6 * 60 * 60) * 1000);
  const update = {
    accessToken: data.access_token,
    // Strava may have replaced the refresh token, and the old one no longer works. Saving it is essential.
    refreshToken: data.refresh_token || token.refreshToken,
    expiresAt,
    updatedAt: new Date(),
  };
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      await db.update(stravaTokens).set(update).where(eq(stravaTokens.userId, userId));
      break;
    } catch (error) {
      console.error(`[Strava] Couldn't save ${userId}'s new tokens (attempt ${attempt}):`, error);
    }
  }
  return { ok: true, accessToken: data.access_token };
}

/**
 * For API routes: returns an access token, or sends the right error and returns null.
 * A passing Strava problem is a 503 (try again), not "you're disconnected".
 */
async function requireStravaAccess(userId: string, res: Response): Promise<string | null> {
  const access = await getStravaAccess(userId);
  if (access.ok) return access.accessToken;
  if (access.reason === "temporary") {
    res.status(503).json({ error: "Strava isn't responding right now. Please try again in a minute." });
  } else {
    res.status(401).json({ error: "Strava not connected", needsReconnect: true });
  }
  return null;
}

// Users whose park visits are currently being rebuilt (prevents overlapping rematches).
export const rematchInProgress = new Set<string>();

/**
 * Rebuild one user's park visits from their stored routes, using the current park list.
 * Visits from manual completions (activities without a route) are left untouched.
 */
export async function rematchUserParks(userId: string): Promise<{ activities: number; visits: number; parks: number }> {
  if (rematchInProgress.has(userId)) return { activities: 0, visits: 0, parks: 0 };
  rematchInProgress.add(userId);
  try {
    const activities = (await db.select().from(stravaActivities)
      .where(eq(stravaActivities.userId, userId)))
      .filter(a => a.polyline);
    const parkIndex = buildParkIndex(await storage.getParks());

    // Step 1: Clear this user's route-based visits so we start clean (no duplicates).
    const activityIds = activities.map(a => a.id);
    if (activityIds.length > 0) {
      await db.delete(parkVisits).where(inArray(parkVisits.activityId, activityIds));
    }

    // Step 2: Re-run park matching. Collect all visits first, then insert in bulk —
    // much faster than one database round trip per match.
    const visitsToInsert: { parkId: number; activityId: number; visitDate: Date }[] = [];
    for (let ai = 0; ai < activities.length; ai++) {
      const activity = activities[ai];
      // Yield every 5 activities so the server keeps answering other requests
      if (ai % 5 === 0) await new Promise(resolve => setImmediate(resolve));

      const routePoints = decodePolyline(activity.polyline!);
      const visitDate = activity.startDate || new Date();
      for (const { park } of matchRoute(routePoints, parkIndex)) {
        visitsToInsert.push({ parkId: park.id, activityId: activity.id, visitDate });
      }
    }
    for (let i = 0; i < visitsToInsert.length; i += 1000) {
      await db.insert(parkVisits).values(visitsToInsert.slice(i, i + 1000)).onConflictDoNothing();
    }

    const uniqueParks = new Set(visitsToInsert.map(v => v.parkId)).size;
    console.log(`[Strava rematch] ${userId}: ${activities.length} activities, ${visitsToInsert.length} visits, ${uniqueParks} unique parks`);
    return { activities: activities.length, visits: visitsToInsert.length, parks: uniqueParks };
  } finally {
    rematchInProgress.delete(userId);
  }
}

export function registerStravaRoutes(app: Express) {
  // Check if Strava is connected — works without auth (needed for initial page load).
  // This also refreshes the person's Strava token on the server if it has run out, so it reports
  // whether the link really works, not just whether we have tokens stored.
  app.get("/api/strava/status", async (req: any, res) => {
    const configured = !!(STRAVA_CLIENT_ID && STRAVA_CLIENT_SECRET);
    const userId = req.session?.userId;
    if (!userId) {
      return res.json({ connected: false, configured, athleteName: null, needsReconnect: false });
    }

    const access = await getStravaAccess(userId);
    // A passing Strava problem still counts as connected: we keep the tokens and retry later.
    const connected = access.ok || access.reason === "temporary";
    if (!connected) {
      console.log(`[Strava] Status for ${userId}: signed in, but Strava needs reconnecting (${!access.ok && access.reason})`);
    }
    const token = await loadToken(userId).catch(() => undefined);
    res.json({
      connected,
      configured,
      athleteName: token?.athleteName ?? req.session?.athleteName ?? null,
      // Signed in to the app, but Strava access must be granted again.
      needsReconnect: !connected,
    });
  });

  // Debug endpoint — shows config + auto-creates missing tables/columns (remove after debugging)
  app.get("/api/strava/debug", async (req: any, res) => {
    const migrations: string[] = [];

    // Create session table if missing
    try {
      await db.execute(sql`CREATE TABLE IF NOT EXISTS session (
        sid VARCHAR NOT NULL PRIMARY KEY,
        sess JSON NOT NULL,
        expire TIMESTAMP(6) NOT NULL
      )`);
      await db.execute(sql`CREATE INDEX IF NOT EXISTS IDX_session_expire ON session (expire)`);
      migrations.push("session table: OK");
    } catch (e: any) {
      migrations.push("session table error: " + e?.message);
    }

    // Add athlete_name column if missing
    try {
      await db.execute(sql`ALTER TABLE strava_tokens ADD COLUMN IF NOT EXISTS athlete_name text`);
      migrations.push("athlete_name column: OK");
    } catch (e: any) {
      migrations.push("athlete_name error: " + e?.message);
    }

    // Check session table contents
    let sessionCount = 0;
    try {
      const result = await db.execute(sql`SELECT COUNT(*) as cnt FROM session`);
      sessionCount = Number((result as any).rows?.[0]?.cnt ?? (result as any)[0]?.cnt ?? 0);
    } catch (e: any) {
      migrations.push("session count error: " + e?.message);
    }

    const host = req.get("host");
    const protocol = req.get("x-forwarded-proto") || req.protocol;
    const baseUrl = APP_URL || `${protocol}://${host}`;
    const redirectUri = `${baseUrl}/api/strava/callback`;
    res.json({
      sessionCount,
      host,
      protocol,
      xForwardedProto: req.get("x-forwarded-proto"),
      xForwardedHost: req.get("x-forwarded-host"),
      APP_URL: APP_URL || "(not set)",
      RAILWAY_PUBLIC_DOMAIN: process.env.RAILWAY_PUBLIC_DOMAIN || "(not set)",
      computedBaseUrl: baseUrl,
      redirectUri,
      clientIdSet: !!STRAVA_CLIENT_ID,
      session: {
        userId: req.session?.userId || null,
        athleteName: req.session?.athleteName || null,
        sessionID: req.sessionID,
        hasCookie: !!req.headers.cookie,
        cookieSecure: req.session?.cookie?.secure,
        cookieSameSite: req.session?.cookie?.sameSite,
      },
      dbHost: process.env.DATABASE_URL ? process.env.DATABASE_URL.split("@")[1]?.split("/")[0] : "(not set)",
      migrations,
    });
  });

  // Start Strava OAuth flow — no auth required (Strava IS the login)
  app.get("/api/strava/connect", (req: any, res) => {
    if (!STRAVA_CLIENT_ID) {
      return res.status(500).json({ error: "Strava not configured" });
    }

    // Generate state for CSRF protection (userId comes from Strava after OAuth)
    const state = crypto.randomBytes(32).toString("hex");
    oauthStates.set(state, {
      expiresAt: Date.now() + 10 * 60 * 1000, // 10 minutes
      city: toCity(req.query.city),
    });

    // Build redirect URI — use APP_URL env var if set, otherwise derive from request headers
    const host = req.get("host");
    const protocol = req.get("x-forwarded-proto") || req.protocol;
    const baseUrl = APP_URL || `${protocol}://${host}`;
    const redirectUri = `${baseUrl}/api/strava/callback`;
    console.log("[Strava] Connect — host:", host, "proto:", protocol, "APP_URL:", APP_URL, "→ redirectUri:", redirectUri);
    const scope = "activity:read_all,activity:write";
    
    const authUrl = `https://www.strava.com/oauth/authorize?client_id=${STRAVA_CLIENT_ID}&redirect_uri=${encodeURIComponent(redirectUri)}&response_type=code&scope=${scope}&state=${state}&approval_prompt=force`;
    
    res.redirect(authUrl);
  });

  // Strava OAuth callback - doesn't require auth, validates via state
  app.get("/api/strava/callback", async (req: any, res) => {
    const code = req.query.code as string;
    const state = req.query.state as string;
    const error = req.query.error as string;
    // Go back to the city page the person came from (London if we no longer know)
    const home = cityPath(oauthStates.get(state)?.city ?? DEFAULT_CITY);

    // Log everything we received so we can debug
    console.log("[Strava] Callback received — query params:", JSON.stringify(req.query));
    console.log("[Strava] Callback — host:", req.get("host"), "proto:", req.get("x-forwarded-proto"), "APP_URL:", APP_URL);

    if (error) {
      console.error("Strava OAuth denied:", error);
      return res.redirect(`${home}?strava=denied&strava_error=${encodeURIComponent(error)}`);
    }

    if (!code || !state) {
      const missing = !code ? "code" : "state";
      console.error("[Strava] Missing param:", missing);
      return res.redirect(`${home}?strava=error&strava_error=${encodeURIComponent(`Missing ${missing} parameter`)}`);
    }

    // Validate state for CSRF protection
    const storedState = oauthStates.get(state);
    if (!storedState || storedState.expiresAt < Date.now()) {
      oauthStates.delete(state);
      console.error("[Strava] State expired or invalid");
      return res.redirect(`${home}?strava=expired&strava_error=${encodeURIComponent("OAuth state expired — please try again")}`);
    }
    oauthStates.delete(state);

    if (!STRAVA_CLIENT_ID || !STRAVA_CLIENT_SECRET) {
      return res.redirect(`${home}?strava=not_configured`);
    }

    try {
      // Build redirect URI — must match exactly what was sent in /connect
      const host = req.get("host");
      const protocol = req.get("x-forwarded-proto") || req.protocol;
      const baseUrl = APP_URL || `${protocol}://${host}`;
      const redirectUri = `${baseUrl}/api/strava/callback`;
      console.log("[Strava] Callback — host:", host, "proto:", protocol, "APP_URL:", APP_URL, "→ redirectUri:", redirectUri);

      const response = await fetch("https://www.strava.com/api/v3/oauth/token", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          client_id: STRAVA_CLIENT_ID,
          client_secret: STRAVA_CLIENT_SECRET,
          code,
          grant_type: "authorization_code",
        }),
      });

      if (!response.ok) {
        const errText = await response.text();
        console.error("Strava token exchange failed:", response.status, errText);
        return res.redirect(`${home}?strava=error&strava_error=${encodeURIComponent(`Token exchange failed (${response.status}): ${errText}`)}`);
      }

      const data: StravaTokenResponse = await response.json();

      // The Strava athlete ID IS the userId in our system
      const userId = String(data.athlete.id);
      const athleteName = `${data.athlete.firstname} ${data.athlete.lastname}`;

      // Upsert token (userId is unique, so use conflict handling)
      const [existing] = await db.select().from(stravaTokens).where(eq(stravaTokens.userId, userId));

      if (existing) {
        await db.update(stravaTokens)
          .set({
            athleteId: userId,
            athleteName,
            accessToken: data.access_token,
            refreshToken: data.refresh_token,
            expiresAt: new Date(data.expires_at * 1000),
            updatedAt: new Date(),
          })
          .where(eq(stravaTokens.userId, userId));
      } else {
        await db.insert(stravaTokens).values({
          userId,
          athleteId: userId,
          athleteName,
          accessToken: data.access_token,
          refreshToken: data.refresh_token,
          expiresAt: new Date(data.expires_at * 1000),
        });
      }

      // Start a brand-new session for the signed-in person. A fresh session ID at sign-in stops anyone
      // who planted a session cookie in this browser beforehand from sharing the signed-in session.
      req.session.regenerate((regenErr: any) => {
        if (regenErr) {
          console.error("Session regenerate error:", regenErr);
          return res.redirect(`${home}?strava=error&strava_error=${encodeURIComponent(`Session save failed: ${regenErr.message}`)}`);
        }
        req.session.userId = userId;
        req.session.athleteName = athleteName;
        req.session.renewedAt = Date.now();

        // Wait for the session to be saved to PostgreSQL before redirecting,
        // otherwise the next page load can arrive before the session exists
        req.session.save((err: any) => {
          if (err) {
            console.error("Session save error:", err);
            return res.redirect(`${home}?strava=error&strava_error=${encodeURIComponent(`Session save failed: ${err.message}`)}`);
          }
          console.log(`[Strava] Signed in athlete ${userId} (${athleteName})`);
          res.redirect(`${home}?strava=connected`);
        });
      });
    } catch (error: any) {
      console.error("Strava OAuth error:", error);
      const errMsg = error?.message || String(error);
      res.redirect(`${home}?strava=error&strava_error=${encodeURIComponent(`OAuth error: ${errMsg}`)}`);
    }
  });

  // Disconnect Strava
  app.post("/api/strava/disconnect", authMiddleware, async (req: any, res) => {
    const userId = req.user?.claims?.sub;
    if (!userId) return res.status(401).json({ error: "Unauthorized" });

    await db.delete(stravaTokens).where(eq(stravaTokens.userId, userId));
    // Destroy session so user is fully logged out
    req.session.destroy((err: any) => {
      if (err) console.error("Session destroy error:", err);
      res.json({ success: true });
    });
  });

  // Fetch recent activities from Strava
  app.get("/api/strava/activities", authMiddleware, async (req: any, res) => {
    const userId = req.user?.claims?.sub;
    if (!userId) return res.status(401).json({ error: "Unauthorized" });

    const accessToken = await requireStravaAccess(userId, res);
    if (!accessToken) return;

    try {
      const response = await fetch("https://www.strava.com/api/v3/athlete/activities?per_page=30", {
        headers: { Authorization: `Bearer ${accessToken}` },
      });

      if (!response.ok) {
        return res.status(response.status).json({ error: "Failed to fetch activities" });
      }

      const activities: StravaActivity[] = await response.json();
      
      // Filter for run activities only
      const runs = activities.filter(a => a.type === "Run");
      
      res.json(runs);
    } catch (error) {
      console.error("Error fetching Strava activities:", error);
      res.status(500).json({ error: "Failed to fetch activities" });
    }
  });

  // Sync a specific activity - check which parks it intersects
  app.post("/api/strava/sync/:activityId", authMiddleware, async (req: any, res) => {
    const userId = req.user?.claims?.sub;
    const stravaActivityId = req.params.activityId;
    
    if (!userId) return res.status(401).json({ error: "Unauthorized" });

    const accessToken = await requireStravaAccess(userId, res);
    if (!accessToken) return;

    try {
      // Get activity details with streams
      const activityResponse = await fetch(
        `https://www.strava.com/api/v3/activities/${stravaActivityId}?include_all_efforts=false`,
        { headers: { Authorization: `Bearer ${accessToken}` } }
      );

      if (!activityResponse.ok) {
        return res.status(activityResponse.status).json({ error: "Failed to fetch activity" });
      }

      const activity: StravaActivity = await activityResponse.json();
      
      // Get the polyline
      const polylineEncoded = activity.map?.polyline || activity.map?.summary_polyline;
      if (!polylineEncoded) {
        return res.json({ parksCompleted: [], message: "No route data available for this activity" });
      }

      const routePoints = decodePolyline(polylineEncoded);
      const activityDate = new Date(activity.start_date);
      
      // Store the activity in our database
      const [existingActivity] = await db.select().from(stravaActivities)
        .where(eq(stravaActivities.stravaId, String(activity.id)));
      
      let storedActivityId: number;
      if (existingActivity) {
        storedActivityId = existingActivity.id;
      } else {
        const [inserted] = await db.insert(stravaActivities).values({
          stravaId: String(activity.id),
          userId,
          name: activity.name,
          activityType: activity.type,
          startDate: activityDate,
          distance: activity.distance,
          movingTime: activity.moving_time,
          polyline: polylineEncoded,
          averagePace: (activity.distance && activity.moving_time)
            ? Math.round(activity.moving_time / (activity.distance / 1000))
            : null,
        }).returning();
        storedActivityId = inserted.id;
      }
      
      // Get all parks
      const allParks = await storage.getParks();
      const parksCompleted: number[] = [];
      const parksVisited: number[] = [];

      // This user's own already-visited park IDs, so "newly completed" is judged per-user
      // rather than via the old shared parks.completed flag (that flag leaked one user's
      // completions into everyone else's view — see getParksForUser in storage.ts).
      const userVisitedParkIds = new Set(
        (await db.select({ parkId: parkVisits.parkId })
          .from(parkVisits)
          .innerJoin(stravaActivities, eq(parkVisits.activityId, stravaActivities.id))
          .where(eq(stravaActivities.userId, userId))
        ).map(v => v.parkId)
      );

      for (const { park } of matchRoute(routePoints, buildParkIndex(allParks))) {
        parksVisited.push(park.id);

        // Check if we already have a visit record for this park+activity
        const [existingVisit] = await db.select().from(parkVisits)
          .where(and(
            eq(parkVisits.parkId, park.id),
            eq(parkVisits.activityId, storedActivityId)
          ));

        if (!existingVisit) {
          // Create a visit record
          await db.insert(parkVisits).values({
            parkId: park.id,
            activityId: storedActivityId,
            visitDate: activityDate,
          });
        }

        if (!userVisitedParkIds.has(park.id)) {
          userVisitedParkIds.add(park.id);
          parksCompleted.push(park.id);
        }
      }

      res.json({ 
        parksCompleted,
        parksVisited,
        activityId: storedActivityId,
        activityName: activity.name,
        message: parksCompleted.length > 0 
          ? `Marked ${parksCompleted.length} new park(s) as completed! (${parksVisited.length} total parks visited)` 
          : parksVisited.length > 0
            ? `Visited ${parksVisited.length} park(s) (already completed)`
            : "No parks were run through in this activity"
      });
    } catch (error) {
      console.error("Error syncing activity:", error);
      res.status(500).json({ error: "Failed to sync activity" });
    }
  });

  // Sync the single most recent activity and return full details for the summary modal
  app.post("/api/strava/sync-latest", authMiddleware, async (req: any, res) => {
    const userId = req.user?.claims?.sub;
    if (!userId) return res.status(401).json({ error: "Unauthorized" });

    const accessToken = await requireStravaAccess(userId, res);
    if (!accessToken) return;

    try {
      // Fetch the 10 most recent activities so we catch any that were missed
      const RUN_TYPES = new Set(["Run", "TrailRun", "Walk", "Hike"]);
      const listResponse = await fetch(
        "https://www.strava.com/api/v3/athlete/activities?per_page=10&page=1",
        { headers: { Authorization: `Bearer ${accessToken}` } }
      );
      if (!listResponse.ok) {
        return res.status(listResponse.status).json({ error: "Failed to fetch activities" });
      }
      const recentActivities: StravaActivity[] = await listResponse.json();
      if (!recentActivities.length) {
        return res.json({ activity: null, parksCompleted: [], parksVisited: [], message: "No activities found" });
      }

      // Filter to supported activity types with route data
      const supportedActivities = recentActivities.filter(a => RUN_TYPES.has(a.type) && a.map?.summary_polyline);
      if (!supportedActivities.length) {
        return res.json({ activity: null, parksCompleted: [], parksVisited: [], message: "No run activities found" });
      }

      // Find which of these are already stored in DB
      const existingActivities = await db.select({ stravaId: stravaActivities.stravaId, id: stravaActivities.id })
        .from(stravaActivities)
        .where(eq(stravaActivities.userId, userId));
      const existingMap = new Map(existingActivities.map(a => [a.stravaId, a.id]));

      // Also find which stored activities already have park visits (already processed)
      const activitiesWithVisits = await db.select({ activityId: parkVisits.activityId })
        .from(parkVisits).groupBy(parkVisits.activityId);
      const processedActivityIds = new Set(activitiesWithVisits.map(v => v.activityId));

      // Identify new/unprocessed activities
      const unprocessedActivities = supportedActivities.filter(a => {
        const dbId = existingMap.get(String(a.id));
        // New (not stored yet) or stored but never park-matched
        return !dbId || !processedActivityIds.has(dbId);
      });

      // Use the MOST RECENT activity for the response card (even if already processed)
      const latestActivity = supportedActivities[0];

      // Fetch full detail for the latest (for better polyline resolution)
      const activityResponse = await fetch(
        `https://www.strava.com/api/v3/activities/${latestActivity.id}?include_all_efforts=false`,
        { headers: { Authorization: `Bearer ${accessToken}` } }
      );
      let fullLatest = latestActivity;
      if (activityResponse.ok) {
        fullLatest = await activityResponse.json();
      }

      const latestPolyline = fullLatest.map?.polyline || fullLatest.map?.summary_polyline;
      const activitySummary = {
        id: fullLatest.id,
        name: fullLatest.name,
        distance: fullLatest.distance,
        moving_time: fullLatest.moving_time,
        start_date: fullLatest.start_date,
        summaryPolyline: latestPolyline || null,
      };

      // Snapshot borough achievements BEFORE the sync so we can diff afterwards
      const achievementsBefore = await storage.getBoroughAchievementsForUser(userId);
      const tierBefore = new Map(achievementsBefore.map(a => [a.borough, a.tier]));

      // Store and park-match ALL unprocessed activities
      const allParks = await storage.getParks();
      const parkIndex = buildParkIndex(allParks);
      const allParksCompletedData: (typeof allParks[0])[] = [];
      const allParksVisitedData: (typeof allParks[0])[] = [];

      // This user's own already-visited park IDs, so "newly completed" is judged per-user
      // rather than via the old shared parks.completed flag (that flag leaked one user's
      // completions into everyone else's view — see getParksForUser in storage.ts).
      const userVisitedParkIds = new Set(
        (await db.select({ parkId: parkVisits.parkId })
          .from(parkVisits)
          .innerJoin(stravaActivities, eq(parkVisits.activityId, stravaActivities.id))
          .where(eq(stravaActivities.userId, userId))
        ).map(v => v.parkId)
      );

      for (const activity of unprocessedActivities) {
        // For the latest run we already fetched Strava's full-detail route above — use it
        // instead of the simplified summary route (points ~30 m apart) when we have it.
        const polylineEncoded = (activity.id === latestActivity.id && latestPolyline)
          ? latestPolyline
          : activity.map?.summary_polyline;
        if (!polylineEncoded) continue;

        const routePoints = decodePolyline(polylineEncoded);
        const activityDate = new Date(activity.start_date);

        // Store activity in DB if not already there
        let storedActivityId: number;
        const existingId = existingMap.get(String(activity.id));
        if (existingId) {
          storedActivityId = existingId;
        } else {
          try {
            const [inserted] = await db.insert(stravaActivities).values({
              stravaId: String(activity.id),
              userId,
              name: activity.name,
              activityType: activity.type,
              startDate: activityDate,
              distance: activity.distance,
              movingTime: activity.moving_time,
              polyline: polylineEncoded,
              averagePace: (activity.distance && activity.moving_time)
                ? Math.round(activity.moving_time / (activity.distance / 1000))
                : null,
            }).returning();
            storedActivityId = inserted.id;
            existingMap.set(String(activity.id), inserted.id);
          } catch {
            continue; // Skip if insert fails (e.g. duplicate)
          }
        }

        // Check which parks this route visits
        for (const { park } of matchRoute(routePoints, parkIndex)) {
          allParksVisitedData.push(park);
          try {
            const [existingVisit] = await db.select().from(parkVisits)
              .where(and(eq(parkVisits.parkId, park.id), eq(parkVisits.activityId, storedActivityId)));
            if (!existingVisit) {
              await db.insert(parkVisits).values({ parkId: park.id, activityId: storedActivityId, visitDate: activityDate });
            }
          } catch { /* skip duplicate */ }
          if (!userVisitedParkIds.has(park.id)) {
            userVisitedParkIds.add(park.id);
            allParksCompletedData.push({ ...park, completed: true });
          }
        }
      }

      // If the latest activity was already processed, also fetch its full polyline for response
      if (!unprocessedActivities.some(a => a.id === latestActivity.id) && latestPolyline) {
        const routePoints = decodePolyline(latestPolyline);
        for (const { park } of matchRoute(routePoints, parkIndex)) {
          allParksVisitedData.push(park);
        }
      }

      // Deduplicate parks visited/completed (same park can appear from multiple activities)
      const uniqueVisited = [...new Map(allParksVisitedData.map(p => [p.id, p])).values()];
      const uniqueCompleted = [...new Map(allParksCompletedData.map(p => [p.id, p])).values()];

      // Snapshot achievements AFTER sync and find newly unlocked tiers
      const achievementsAfter = await storage.getBoroughAchievementsForUser(userId);
      const newBoroughAchievements = achievementsAfter.filter(a => {
        const before = tierBefore.get(a.borough) ?? "none";
        return a.tier !== "none" && a.tier !== before;
      });

      res.json({
        activity: activitySummary,
        parksCompleted: uniqueCompleted,
        parksVisited: uniqueVisited,
        message: uniqueCompleted.length > 0
          ? `Marked ${uniqueCompleted.length} new park(s) as completed!`
          : uniqueVisited.length > 0
            ? `Visited ${uniqueVisited.length} park(s) (already completed)`
            : "No parks detected on this route",
        newBoroughAchievements,
      });
    } catch (error) {
      console.error("Error syncing latest activity:", error);
      res.status(500).json({ error: "Failed to sync latest activity" });
    }
  });

  // Update a Strava activity's title and/or description (used by the post-run Strava post page)
  app.put("/api/strava/activity/:activityId/description", authMiddleware, async (req: any, res) => {
    const userId = req.user?.claims?.sub || req.user?.id || "dev-user";
    const { activityId } = req.params;
    const { description, name } = req.body;

    if (!description && !name) {
      return res.status(400).json({ error: "description or name is required" });
    }

    const accessToken = await requireStravaAccess(userId, res);
    if (!accessToken) return;

    // Build update payload with only the fields that were provided
    const updatePayload: Record<string, string> = {};
    if (name) updatePayload.name = name;
    if (description) updatePayload.description = description;

    try {
      const response = await fetch(`https://www.strava.com/api/v3/activities/${activityId}`, {
        method: "PUT",
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(updatePayload),
      });

      if (!response.ok) {
        const errText = await response.text();
        console.error("Strava activity update failed:", response.status, errText);
        // 401/403 typically means the token lacks activity:write scope
        if (response.status === 401 || response.status === 403) {
          return res.status(403).json({
            error: "needs_reauth",
            message: "Your Strava connection needs to be refreshed to allow posting. Please disconnect and reconnect Strava.",
          });
        }
        return res.status(response.status).json({ error: "Failed to update Strava activity", detail: errText });
      }

      res.json({ success: true });
    } catch (error) {
      console.error("Error updating Strava activity description:", error);
      res.status(500).json({ error: "Failed to update activity" });
    }
  });

  // Sync all recent activities at once
  // Two-phase approach:
  //   Phase 1 (fast): Fetch from Strava API + bulk-store activities in DB → respond immediately
  //   Phase 2 (background): Match activities against parks → runs after response is sent
  app.post("/api/strava/sync-all", authMiddleware, async (req: any, res) => {
    const userId = req.user?.claims?.sub;
    if (!userId) return res.status(401).json({ error: "Unauthorized" });

    const accessToken = await requireStravaAccess(userId, res);
    if (!accessToken) return;

    try {
      // ── Phase 1: Fetch all activities from Strava and store them in DB ──
      const allActivities: StravaActivity[] = [];
      const PER_PAGE = 200;
      const MAX_PAGES = 20;
      for (let page = 1; page <= MAX_PAGES; page++) {
        const response = await fetch(
          `https://www.strava.com/api/v3/athlete/activities?per_page=${PER_PAGE}&page=${page}`,
          { headers: { Authorization: `Bearer ${accessToken}` } }
        );
        if (!response.ok) {
          if (page === 1) return res.status(response.status).json({ error: "Failed to fetch activities" });
          break;
        }
        const pageActivities: StravaActivity[] = await response.json();
        allActivities.push(...pageActivities);
        console.log(`[Strava sync-all] Page ${page}: fetched ${pageActivities.length} activities (total: ${allActivities.length})`);
        if (pageActivities.length < PER_PAGE) break;
      }

      const RUN_TYPES = new Set(["Run", "TrailRun", "Walk", "Hike"]);
      const runs = allActivities.filter(a => RUN_TYPES.has(a.type) && a.map?.summary_polyline);

      // Get existing stored activity Strava IDs to avoid re-inserting
      const existingActivities = await db.select({
        stravaId: stravaActivities.stravaId,
        id: stravaActivities.id,
      }).from(stravaActivities).where(eq(stravaActivities.userId, userId));
      const existingMap = new Map(existingActivities.map(a => [a.stravaId, a.id]));

      // Bulk-insert new activities (fast — just DB inserts, no park matching)
      const newRuns = runs.filter(r => !existingMap.has(String(r.id)));
      let activitiesStored = 0;
      const storedActivityMap = new Map(existingMap); // stravaId → DB id

      for (const activity of newRuns) {
        const activityDate = new Date(activity.start_date);
        try {
          // Check if already exists first to avoid any constraint issues
          const [alreadyExists] = await db.select({ id: stravaActivities.id, userId: stravaActivities.userId })
            .from(stravaActivities)
            .where(eq(stravaActivities.stravaId, String(activity.id)));

          if (alreadyExists) {
            // If the activity exists but belongs to a different user (e.g. from old auth system),
            // update it to the current user so it shows up in their routes
            if (alreadyExists.userId !== userId) {
              await db.update(stravaActivities)
                .set({ userId })
                .where(eq(stravaActivities.id, alreadyExists.id));
            }
            storedActivityMap.set(String(activity.id), alreadyExists.id);
          } else {
            const [inserted] = await db.insert(stravaActivities).values({
              stravaId: String(activity.id),
              userId,
              name: activity.name,
              activityType: activity.type,
              startDate: activityDate,
              distance: activity.distance,
              movingTime: activity.moving_time,
              polyline: activity.map!.summary_polyline!,
            }).returning();
            storedActivityMap.set(String(activity.id), inserted.id);
            activitiesStored++;
          }
        } catch (insertErr) {
          console.error(`[Strava sync-all] Failed to insert activity ${activity.id}:`, insertErr);
        }
      }

      console.log(`[Strava sync-all] Phase 1 done — ${runs.length} runs found, ${activitiesStored} newly stored, ${existingMap.size} already existed`);

      // ── Respond immediately so routes appear on the frontend ──
      res.json({
        activity: null,
        activitiesProcessed: runs.length,
        activitiesStored,
        parksCompleted: [],
        parksVisited: [],
        message: `Stored ${activitiesStored} new run(s). Park matching is running in the background.`
      });

      // ── Phase 2: Match activities against parks (background, fire-and-forget) ──
      // Only process activities that don't already have parkVisit records
      (async () => {
        try {
          const parkIndex = buildParkIndex(await storage.getParks());
          // Get all activities that already have visits, so we skip them
          const activitiesWithVisits = await db.select({
            activityId: parkVisits.activityId,
          }).from(parkVisits).groupBy(parkVisits.activityId);
          const processedActivityIds = new Set(activitiesWithVisits.map(v => v.activityId));

          // This user's own already-visited park IDs, so "newly completed" is judged
          // per-user rather than via the old shared parks.completed flag (that flag
          // leaked one user's completions into everyone else's view).
          const userVisitedParkIds = new Set(
            (await db.select({ parkId: parkVisits.parkId })
              .from(parkVisits)
              .innerJoin(stravaActivities, eq(parkVisits.activityId, stravaActivities.id))
              .where(eq(stravaActivities.userId, userId))
            ).map(v => v.parkId)
          );

          let parksNewlyCompleted = 0;
          let parksVisitedCount = 0;
          let activitiesMatched = 0;

          for (const activity of runs) {
            const dbId = storedActivityMap.get(String(activity.id));
            if (!dbId || processedActivityIds.has(dbId)) continue;

            const polylineEncoded = activity.map!.summary_polyline!;
            const routePoints = decodePolyline(polylineEncoded);
            const activityDate = new Date(activity.start_date);
            activitiesMatched++;

            for (const { park } of matchRoute(routePoints, parkIndex)) {
              parksVisitedCount++;

              // Insert visit (ignore duplicates via a check)
              try {
                await db.insert(parkVisits).values({
                  parkId: park.id,
                  activityId: dbId,
                  visitDate: activityDate,
                });
              } catch {
                // Duplicate visit, skip
              }

              if (!userVisitedParkIds.has(park.id)) {
                userVisitedParkIds.add(park.id);
                parksNewlyCompleted++;
              }
            }
          }

          console.log(`[Strava sync-all] Phase 2 done — ${activitiesMatched} activities matched against parks, ${parksNewlyCompleted} parks newly completed, ${parksVisitedCount} park visits recorded`);
        } catch (error) {
          console.error("[Strava sync-all] Phase 2 error:", error);
        }
      })();
    } catch (error: any) {
      console.error("Error syncing all activities:", error);
      res.status(500).json({ error: "Failed to sync activities", detail: error?.message || String(error) });
    }
  });

  // Re-match all stored activities against parks (after fixing matching bugs).
  // The handler is intentionally NOT async — it sends 202 and returns synchronously
  // so Node.js flushes the response before the CPU-intensive matching work begins.
  app.post("/api/strava/rematch-parks", authMiddleware, (req: any, res) => {
    const userId = req.user?.claims?.sub;
    if (!userId) return res.status(401).json({ error: "Unauthorized" });

    if (rematchInProgress.has(userId)) {
      return res.status(202).json({ message: "Rematch already in progress — check back in a minute" });
    }

    // Respond immediately — handler returns synchronously, flushing the 202 before
    // the background work starts.
    res.status(202).json({ message: "Rematch started. This takes ~1 minute. Reload the page when done." });

    // Schedule background work after the event loop flushes the 202 response above.
    setImmediate(() => {
      rematchUserParks(userId).catch((error) => console.error("[Strava rematch] Error:", error));
    });
  });

  // Diagnostic endpoint: debug park matching for a specific activity
  app.get("/api/strava/debug-activity/:activityDbId", authMiddleware, async (req: any, res) => {
    const userId = req.user?.claims?.sub;
    if (!userId) return res.status(401).json({ error: "Unauthorized" });

    const activityDbId = parseInt(req.params.activityDbId, 10);
    if (isNaN(activityDbId)) return res.status(400).json({ error: "Invalid activity ID" });

    try {
      const [activity] = await db.select().from(stravaActivities).where(
        and(eq(stravaActivities.id, activityDbId), eq(stravaActivities.userId, userId))
      );
      if (!activity) return res.status(404).json({ error: "Activity not found" });

      const hasPolyline = !!activity.polyline;
      const polylineLength = activity.polyline?.length || 0;

      if (!hasPolyline) {
        return res.json({
          activity: { id: activity.id, name: activity.name, startDate: activity.startDate, distance: activity.distance },
          hasPolyline: false,
          message: "No polyline stored for this activity",
        });
      }

      const routePoints = decodePolyline(activity.polyline!);
      const allParks = await storage.getParks();

      // Find existing visits for this activity
      const existingVisits = await db.select({ parkId: parkVisits.parkId })
        .from(parkVisits).where(eq(parkVisits.activityId, activityDbId));
      const visitedParkIds = new Set(existingVisits.map(v => v.parkId));

      const parksWithPolygon = allParks.filter(p => p.polygon).length;
      const parksWithLatLngOnly = allParks.filter(p => !p.polygon && p.latitude).length;
      const parksSkipped = allParks.length - parksWithPolygon - parksWithLatLngOnly;

      const matchedParks = matchRoute(routePoints, buildParkIndex(allParks)).map(({ park, metresInside }) => ({
        id: park.id,
        name: park.name,
        borough: park.borough,
        hasPolygon: !!park.polygon,
        metresInside,
        alreadyVisited: visitedParkIds.has(park.id),
      }));

      // Bounding box of the route
      let minLat = Infinity, maxLat = -Infinity, minLng = Infinity, maxLng = -Infinity;
      for (const [lat, lng] of routePoints) {
        if (lat < minLat) minLat = lat;
        if (lat > maxLat) maxLat = lat;
        if (lng < minLng) minLng = lng;
        if (lng > maxLng) maxLng = lng;
      }

      res.json({
        activity: {
          id: activity.id,
          stravaId: activity.stravaId,
          name: activity.name,
          startDate: activity.startDate,
          distance: activity.distance,
          type: activity.activityType,
        },
        hasPolyline: true,
        polylineLength,
        routePointCount: routePoints.length,
        routeBounds: { minLat, maxLat, minLng, maxLng },
        parkStats: { total: allParks.length, withPolygon: parksWithPolygon, withLatLngOnly: parksWithLatLngOnly, skipped: parksSkipped },
        matchedParks,
        existingVisitCount: existingVisits.length,
      });
    } catch (error: any) {
      console.error("Debug activity error:", error);
      res.status(500).json({ error: error?.message || String(error) });
    }
  });

  // Get stored activities with routes
  app.get("/api/strava/stored-activities", authMiddleware, async (req: any, res) => {
    const userId = req.user?.claims?.sub;
    if (!userId) return res.status(401).json({ error: "Unauthorized" });

    try {
      const activities = await db.select().from(stravaActivities)
        .where(eq(stravaActivities.userId, userId))
        .orderBy(stravaActivities.startDate);
      
      res.json(activities);
    } catch (error) {
      console.error("Error fetching stored activities:", error);
      res.status(500).json({ error: "Failed to fetch activities" });
    }
  });

  // List synced runs for the current user, most recent first, with how many of the city's parks
  // each one visited. London lists every run; other cities only list runs that visited a park there.
  app.get("/api/strava/runs", authMiddleware, async (req: any, res) => {
    const userId = req.user?.claims?.sub;
    if (!userId) return res.status(401).json({ error: "Unauthorized" });
    const city = toCity(req.query.city);

    try {
      const activities = await db.select().from(stravaActivities)
        .where(eq(stravaActivities.userId, userId))
        .orderBy(desc(stravaActivities.startDate));

      // Single aggregate query — count park visits per activity in one DB round-trip
      // (avoids the N-query problem that overloads the connection pool)
      const visitCounts = await db.select({
        activityId: parkVisits.activityId,
        count: sql<number>`cast(count(*) as int)`,
      })
        .from(parkVisits)
        .innerJoin(parks, eq(parkVisits.parkId, parks.id))
        .where(and(isNotNull(parkVisits.activityId), eq(parks.city, city)))
        .groupBy(parkVisits.activityId);

      const countMap = new Map(visitCounts.map((v) => [v.activityId, v.count]));

      const withCounts = activities.map((act) => ({
        ...act,
        parkCount: countMap.get(act.id) ?? 0,
      }));

      res.json(city === DEFAULT_CITY ? withCounts : withCounts.filter((run) => run.parkCount > 0));
    } catch (error) {
      console.error("Error fetching runs:", error);
      res.status(500).json({ error: "Failed to fetch runs" });
    }
  });

  // Reconstruct a full run summary from stored data (for the history view)
  app.get("/api/strava/activity/:stravaId/summary", authMiddleware, async (req: any, res) => {
    const userId = req.user?.claims?.sub;
    if (!userId) return res.status(401).json({ error: "Unauthorized" });

    const { stravaId } = req.params;

    try {
      // Find the stored activity
      const [activity] = await db.select().from(stravaActivities)
        .where(and(
          eq(stravaActivities.stravaId, stravaId),
          eq(stravaActivities.userId, userId)
        ));

      if (!activity) {
        return res.status(404).json({ error: "Activity not found" });
      }

      // Get all parks visited during this activity
      const visits = await db.select({ parkId: parkVisits.parkId })
        .from(parkVisits)
        .where(eq(parkVisits.activityId, activity.id));

      const parkIds = visits.map((v) => v.parkId);

      // Fetch full park objects
      const parksVisitedData = (
        await Promise.all(parkIds.map((id) => storage.getPark(id)))
      ).filter(Boolean) as NonNullable<Awaited<ReturnType<typeof storage.getPark>>>[];

      // Determine which parks were first visited on this activity:
      // A park is "completed this run" if no earlier activity has a parkVisit for it.
      const parksCompletedData: typeof parksVisitedData = [];
      for (const park of parksVisitedData) {
        const [earlierVisit] = await db.select()
          .from(parkVisits)
          .where(and(
            eq(parkVisits.parkId, park.id),
            lt(parkVisits.activityId, activity.id)
          ))
          .limit(1);
        if (!earlierVisit) {
          parksCompletedData.push(park);
        }
      }

      res.json({
        activity: {
          id: Number(activity.stravaId),
          name: activity.name,
          distance: activity.distance ?? 0,
          moving_time: activity.movingTime ?? 0,
          start_date: activity.startDate.toISOString(),
          summaryPolyline: activity.polyline ?? null,
        },
        parksCompleted: parksCompletedData,
        parksVisited: parksVisitedData,
        message: `${parksVisitedData.length} park(s) on this run`,
      });
    } catch (error) {
      console.error("Error fetching run summary:", error);
      res.status(500).json({ error: "Failed to fetch run summary" });
    }
  });

  // Get visits for a specific park
  // Get the CURRENT USER's own visits to a specific park (not other users' visits —
  // this used to have no auth check and no userId filter, so it returned every user's
  // visit history, including their Strava activity names, to anyone who viewed the park).
  app.get("/api/parks/:id/visits", authMiddleware, async (req: any, res) => {
    const parkId = Number(req.params.id);
    if (isNaN(parkId)) {
      return res.status(400).json({ error: "Invalid park ID" });
    }

    const userId = req.user?.claims?.sub;

    try {
      const visits = await db.select({
        id: parkVisits.id,
        visitDate: parkVisits.visitDate,
        activityId: parkVisits.activityId,
        activityName: stravaActivities.name,
        distance: stravaActivities.distance,
      })
        .from(parkVisits)
        .innerJoin(stravaActivities, eq(parkVisits.activityId, stravaActivities.id))
        .where(and(eq(parkVisits.parkId, parkId), eq(stravaActivities.userId, userId)))
        .orderBy(parkVisits.visitDate);

      res.json(visits);
    } catch (error) {
      console.error("Error fetching park visits:", error);
      res.status(500).json({ error: "Failed to fetch visits" });
    }
  });

  // Annual challenge stats (500 parks in London, 100 in Edinburgh): total visits this year + weekly cumulative breakdown
  // Works without auth — returns empty data for unauthenticated users
  app.get("/api/stats/year-challenge", async (req: any, res) => {
    const userId = req.session?.userId;
    const city = toCity(req.query.city);
    const target = CITIES[city].yearTarget;
    if (!userId) {
      const year = new Date().getFullYear();
      return res.json({ totalVisits: 0, weekly: [], year, target });
    }

    try {
      const year = new Date().getFullYear();
      const yearStart = new Date(`${year}-01-01`);

      // Unique parks this user visited this year — grouped by parkId so revisits don't inflate
      // the count. firstVisitDate is the earliest visit in the year, used to slot the park into
      // the correct week on the progress chart.
      // Only the user's own visits count (never the shared parks.completed column), and the join
      // to parks drops visits to parks that no longer exist.
      const visits = await db
        .select({
          parkId: parkVisits.parkId,
          firstVisitDate: sql<string>`min(${parkVisits.visitDate})`,
        })
        .from(parkVisits)
        .innerJoin(stravaActivities, eq(parkVisits.activityId, stravaActivities.id))
        .innerJoin(parks, eq(parkVisits.parkId, parks.id))
        .where(and(
          eq(stravaActivities.userId, userId),
          eq(parks.city, city),
          gte(parkVisits.visitDate, yearStart)
        ))
        .groupBy(parkVisits.parkId);

      const allVisitDates: Date[] = visits.map(v => new Date(v.firstVisitDate));

      // Helper: week-of-year (1-indexed, Jan 1 = week 1)
      function weekOfYear(d: Date): number {
        const start = new Date(d.getFullYear(), 0, 1);
        return Math.ceil(((d.getTime() - start.getTime()) / 86400000 + start.getDay() + 1) / 7);
      }

      // Group into weekly buckets
      const weekMap = new Map<number, number>();
      for (const d of allVisitDates) {
        const w = weekOfYear(d);
        weekMap.set(w, (weekMap.get(w) ?? 0) + 1);
      }

      // Build cumulative weekly array up to the current week
      const currentWeek = weekOfYear(new Date());
      const weekly: { week: number; visits: number }[] = [];
      let cumulative = 0;
      for (let w = 1; w <= currentWeek; w++) {
        cumulative += weekMap.get(w) ?? 0;
        weekly.push({ week: w, visits: cumulative });
      }

      res.json({ totalVisits: allVisitDates.length, weekly, year, target });
    } catch (error) {
      console.error("Error fetching year challenge stats:", error);
      res.status(500).json({ error: "Failed to fetch challenge stats" });
    }
  });
}
