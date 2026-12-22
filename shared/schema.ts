import { pgTable, text, serial, boolean, timestamp, jsonb, index, integer, doublePrecision, unique } from "drizzle-orm/pg-core";
import { createInsertSchema } from "drizzle-zod";
import { z } from "zod";
import type { CitySlug } from "./cities";
// Auth tables are imported here but defined in their own file to be clean
export * from "./models/auth";

// === TABLE DEFINITIONS ===

// Strava OAuth tokens for authenticated users
export const stravaTokens = pgTable("strava_tokens", {
  id: serial("id").primaryKey(),
  userId: text("user_id").notNull().unique(), // Links to auth user - one per user
  athleteId: text("athlete_id").notNull(), // Strava athlete ID
  accessToken: text("access_token").notNull(),
  refreshToken: text("refresh_token").notNull(),
  expiresAt: timestamp("expires_at").notNull(),
  athleteName: text("athlete_name"),  // "Firstname Lastname" — populated on OAuth connect
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
});

export type StravaToken = typeof stravaTokens.$inferSelect;
export type InsertStravaToken = typeof stravaTokens.$inferInsert;

// Strava activities (stored for map overlay and history)
export const stravaActivities = pgTable("strava_activities", {
  id: serial("id").primaryKey(),
  stravaId: text("strava_id").notNull().unique(), // Strava activity ID
  userId: text("user_id").notNull(), // Links to auth user
  name: text("name").notNull(),
  activityType: text("activity_type").notNull(), // "Run", "Walk", etc.
  startDate: timestamp("start_date").notNull(),
  distance: doublePrecision("distance"), // meters
  movingTime: integer("moving_time"), // seconds
  polyline: text("polyline"), // Encoded polyline for route overlay
  averagePace: integer("average_pace"), // seconds per km
  createdAt: timestamp("created_at").defaultNow(),
});

export type StravaActivity = typeof stravaActivities.$inferSelect;
export type InsertStravaActivity = typeof stravaActivities.$inferInsert;

// Park visits - tracks when a park was visited via a run
export const parkVisits = pgTable("park_visits", {
  id: serial("id").primaryKey(),
  userId: text("user_id"), // Links to auth user (nullable for legacy rows)
  parkId: integer("park_id").notNull(),
  activityId: integer("activity_id"), // References stravaActivities.id (null for manual completions)
  visitDate: timestamp("visit_date").notNull(),
  createdAt: timestamp("created_at").defaultNow(),
}, (table) => [
  index("park_visits_park_idx").on(table.parkId),
  index("park_visits_activity_idx").on(table.activityId),
  index("park_visits_user_idx").on(table.userId),
  unique("park_visits_unique_visit").on(table.parkId, table.activityId),
]);

export type ParkVisit = typeof parkVisits.$inferSelect;
export type InsertParkVisit = typeof parkVisits.$inferInsert;

// A user's 1–5 star rating of a park (4–5 stars = a favourite). siteRef (the GiGL site ID)
// is kept alongside parkId so ratings can be re-attached if the park list is ever re-imported.
export const parkRatings = pgTable("park_ratings", {
  id: serial("id").primaryKey(),
  userId: text("user_id").notNull(),
  parkId: integer("park_id").notNull(),
  siteRef: text("site_ref"),
  rating: integer("rating").notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
}, (table) => [
  index("park_ratings_user_idx").on(table.userId),
  unique("park_ratings_user_park").on(table.userId, table.parkId),
]);

export type ParkRating = typeof parkRatings.$inferSelect;

export const parks = pgTable("parks", {
  id: serial("id").primaryKey(),
  name: text("name").notNull(),
  city: text("city").notNull().default("london"), // which city's page the park belongs to (shared/cities.ts)
  borough: text("borough").notNull(), // London borough or Edinburgh council ward
  siteType: text("site_type").notNull(),
  openToPublic: text("open_to_public").notNull(), // Original: "Yes", "No", "Partially", etc.
  accessCategory: text("access_category"), // Simplified: "Public", "Partial", "Not Public"
  // British National Grid coordinates (OSGB36)
  easting: integer("easting"),
  northing: integer("northing"),
  // WGS84 coordinates (computed from easting/northing)
  latitude: doublePrecision("latitude"),
  longitude: doublePrecision("longitude"),
  // Optional: GeoJSON Polygon for parks with boundary data
  polygon: jsonb("polygon"),
  // Alternative polygon options when match is unclear
  alternativePolygons: jsonb("alternative_polygons"),
  // OSM matching metadata
  osmId: text("osm_id"),
  osmMatchScore: doublePrecision("osm_match_score"),
  osmMatchStatus: text("osm_match_status"), // 'matched', 'ambiguous', 'no_match'
  // Wikidata verification
  wikidataId: text("wikidata_id"),
  wikidataVerified: boolean("wikidata_verified").default(false),
  wikidataScore: doublePrecision("wikidata_score"),
  // Additional metadata
  address: text("address"),
  postcode: text("postcode"),
  openingTimes: text("opening_times"),
  siteRef: text("site_ref"),
  completed: boolean("completed").default(false).notNull(),
  completedDate: timestamp("completed_date"),
  isRoyalPark: boolean("is_royal_park").default(false),
  northOfThames: boolean("north_of_thames"), // null = unknown; computed from latitude where available
  gardensTrustInfo: text("gardens_trust_info"),
  adminNotes: text("admin_notes"),
}, (table) => [
  index("park_name_borough_idx").on(table.name, table.borough),
  index("parks_city_idx").on(table.city),
]);

// === BASE SCHEMAS ===

export const insertParkSchema = createInsertSchema(parks).omit({ 
  id: true, 
  completed: true, 
  completedDate: true 
}).extend({
  // Make polygon optional (can be null if only using point data)
  polygon: z.any().optional().nullable(),
});

// === EXPLICIT API CONTRACT TYPES ===

export type Park = typeof parks.$inferSelect;
export type InsertPark = z.infer<typeof insertParkSchema>;

// Request types
export type CreateParkRequest = InsertPark;
export type UpdateParkRequest = Partial<InsertPark> & {
  completed?: boolean;
  completedDate?: Date | string | null;
};

// Response types — lastVisitDate is the most recent visit (differs from completedDate which is the first)
export type ParkResponse = Park & { lastVisitDate?: Date | string | null };
export type ParksListResponse = Park[];

// Query/filter types
export interface ParksQueryParams {
  city?: CitySlug; // left out = every city (used when matching runs)
  borough?: string;
  siteType?: string;
  accessCategory?: string;
  search?: string;
}

// Stats
export interface ParkStats {
  total: number;
  completed: number;
  percentage: number;
  byBorough: Record<string, { total: number; completed: number }>;
}

// Borough achievement tiers
// Bronze ≥25%, Silver ≥50%, Gold ≥75%, King =100%
export type AchievementTier = "none" | "bronze" | "silver" | "gold" | "king";

export interface BoroughAchievement {
  borough: string;
  total: number;
  completed: number;
  percentage: number;
  tier: AchievementTier;
  nextTier: Exclude<AchievementTier, "none"> | null;
  parksToNextTier: number;
}

export function computeTier(completed: number, total: number): AchievementTier {
  if (total === 0) return "none";
  const pct = completed / total;
  if (pct >= 1) return "king";
  if (pct >= 0.75) return "gold";
  if (pct >= 0.5) return "silver";
  if (pct >= 0.25) return "bronze";
  return "none";
}

export function buildBoroughAchievement(
  borough: string,
  total: number,
  completed: number
): BoroughAchievement {
  const percentage = total > 0 ? Math.round((completed / total) * 100) : 0;
  const tier = computeTier(completed, total);
  const tierOrder: Array<Exclude<AchievementTier, "none">> = ["bronze", "silver", "gold", "king"];
  const nextTierThresholds: Record<Exclude<AchievementTier, "none">, number> = {
    bronze: 0.25,
    silver: 0.5,
    gold: 0.75,
    king: 1,
  };
  let nextTier: Exclude<AchievementTier, "none"> | null = null;
  let parksToNextTier = 0;
  for (const t of tierOrder) {
    if (tier === t) continue;
    if (completed < Math.ceil(total * nextTierThresholds[t])) {
      nextTier = t;
      parksToNextTier = Math.ceil(total * nextTierThresholds[t]) - completed;
      break;
    }
  }
  return { borough, total, completed, percentage, tier, nextTier, parksToNextTier };
}