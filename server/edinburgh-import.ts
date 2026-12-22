import { existsSync, readFileSync } from "fs";
import path from "path";
import { eq, isNotNull, sql } from "drizzle-orm";
import { db } from "./db";
import { parks, parkVisits, stravaActivities } from "@shared/schema";
import { buildParkIndex, matchRoute } from "./park-matching";
import { decodePolyline } from "./strava";

// One-time set-up of the Edinburgh parks (built by scripts/build-edinburgh-parks.ts). Runs at
// server start, after the London park list is in place. It only ever ADDS Edinburgh parks and
// Edinburgh visits — London's parks and visits are never touched. Each step is recorded in the
// data_migrations table so it never runs twice.
const PARKS_STEP = "edinburgh-parks-2026-12";
const VISITS_STEP = "edinburgh-visits-added-2026-12";
const DATA_FILE = path.resolve(process.cwd(), "server/data/edinburgh-parks.json");
const LOCK_ID = 7316002; // arbitrary number, stops two server instances importing at once

interface EdinburghPark {
  siteId: string;
  name: string;
  wards: string; // e.g. "Leith" or "Leith; Leith Walk" for parks on a border
  primaryUse: string;
  access: string;
  lat: number;
  lng: number;
  pieces: string[];
  geometry: { type: "Polygon" | "MultiPolygon"; coordinates: unknown };
}

/**
 * Adds the `city` column to the parks table (every existing park becomes a London park).
 * Must finish before the site starts answering, because every page reads this column.
 */
export async function ensureCityColumn(): Promise<void> {
  const exists = await db.execute(sql`SELECT 1 FROM information_schema.columns
    WHERE table_schema = current_schema() AND table_name = 'parks' AND column_name = 'city'`);
  if (exists.rows.length > 0) return;
  for (let attempt = 1; ; attempt++) {
    try {
      await db.transaction(async (tx) => {
        // Don't queue behind a long-running query for ever; try again instead.
        await tx.execute(sql`SET LOCAL lock_timeout = '5s'`);
        await tx.execute(sql`ALTER TABLE parks ADD COLUMN IF NOT EXISTS city text NOT NULL DEFAULT 'london'`);
        await tx.execute(sql`CREATE INDEX IF NOT EXISTS parks_city_idx ON parks (city)`);
      });
      console.log("[Cities] Added the city column to the parks table");
      return;
    } catch (err) {
      if (attempt >= 5) throw err;
      console.warn(`[Cities] Couldn't add the city column (attempt ${attempt}), trying again:`, (err as Error).message);
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
  }
}

async function importParks(): Promise<void> {
  if (!existsSync(DATA_FILE)) {
    console.error(`[Edinburgh import] ${DATA_FILE} not found — skipping`);
    return;
  }
  const data: { parks: EdinburghPark[] } = JSON.parse(readFileSync(DATA_FILE, "utf8"));
  const rows = data.parks.map((p) => ({
    name: p.name,
    city: "edinburgh",
    borough: p.wards.split(";")[0].trim(),
    siteType: p.primaryUse,
    openToPublic: p.access,
    accessCategory: "Public",
    latitude: p.lat,
    longitude: p.lng,
    polygon: p.geometry,
    siteRef: p.siteId,
    adminNotes: `Council open space audit ${p.pieces.join(", ")}${p.wards.includes(";") ? `; spans ${p.wards}` : ""}`,
  }));

  await db.transaction(async (tx) => {
    const lock = await tx.execute(sql`SELECT pg_try_advisory_xact_lock(${LOCK_ID}) AS ok`);
    if (!(lock.rows[0] as any)?.ok) {
      console.log("[Edinburgh import] Another server is already importing — skipping");
      return;
    }
    if ((await tx.execute(sql`SELECT 1 FROM data_migrations WHERE name = ${PARKS_STEP}`)).rows.length > 0) return;
    const already = await tx.select({ id: parks.id }).from(parks).where(eq(parks.city, "edinburgh")).limit(1);
    if (already.length > 0) throw new Error("There are already Edinburgh parks in the database — not adding a second set");
    for (let i = 0; i < rows.length; i += 200) {
      await tx.insert(parks).values(rows.slice(i, i + 200));
    }
    await tx.execute(sql`INSERT INTO data_migrations (name) VALUES (${PARKS_STEP})`);
    console.log(`[Edinburgh import] Added ${rows.length} parks`);
  });
}

/** Checks every run already stored against the new Edinburgh parks, so past runs there count. */
async function addVisitsFromStoredRuns(): Promise<void> {
  const index = buildParkIndex(await db.select().from(parks).where(eq(parks.city, "edinburgh")));
  const runs = await db
    .select({ id: stravaActivities.id, startDate: stravaActivities.startDate, polyline: stravaActivities.polyline })
    .from(stravaActivities)
    .where(isNotNull(stravaActivities.polyline));

  const visits: { parkId: number; activityId: number; visitDate: Date }[] = [];
  for (let i = 0; i < runs.length; i++) {
    // Pause every 20 runs so the site keeps answering other requests
    if (i % 20 === 0) await new Promise((resolve) => setImmediate(resolve));
    const route = decodePolyline(runs[i].polyline!);
    if (!route.some(([lat]) => lat > 55)) continue; // nowhere near Edinburgh
    for (const { park } of matchRoute(route, index)) {
      visits.push({ parkId: park.id, activityId: runs[i].id, visitDate: runs[i].startDate });
    }
  }
  await db.transaction(async (tx) => {
    for (let i = 0; i < visits.length; i += 1000) {
      await tx.insert(parkVisits).values(visits.slice(i, i + 1000)).onConflictDoNothing();
    }
    await tx.execute(sql`INSERT INTO data_migrations (name) VALUES (${VISITS_STEP}) ON CONFLICT DO NOTHING`);
  });
  console.log(`[Edinburgh import] Checked ${runs.length} stored runs — ${visits.length} Edinburgh park visits added`);
}

/** Called once at server start, after ensureGiglParks. Finished steps are skipped. */
export async function ensureEdinburghParks(): Promise<void> {
  const done = async (name: string) =>
    (await db.execute(sql`SELECT 1 FROM data_migrations WHERE name = ${name}`)).rows.length > 0;
  if (!(await done(PARKS_STEP))) await importParks();
  if ((await done(PARKS_STEP)) && !(await done(VISITS_STEP))) await addVisitsFromStoredRuns();
}
