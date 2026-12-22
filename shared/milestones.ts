// Static config for all badge definitions.
// Milestone earned status is computed client-side from visitCount.
// Other badges are computed server-side in /api/gamification.
//
// Badges are earned separately in each city. Pages and server code should use the
// get…Badges(city) functions, which swap in the city's own names and thresholds.

import { CITIES, type CitySlug } from "./cities";

export interface MilestoneBadge {
  id: string;
  emoji: string;
  threshold: number;
  name: string;
  flavour: string;
}

export const MILESTONE_BADGES: MilestoneBadge[] = [
  { id: "first_park",  emoji: "👟", threshold: 1,   name: "First Steps",            flavour: "Every legend starts somewhere." },
  { id: "ten_parks",   emoji: "🌿", threshold: 10,  name: "Getting Going",           flavour: "The city is opening up." },
  { id: "parks_25",    emoji: "🏅", threshold: 25,  name: "Quarter Century",         flavour: "A proper park person." },
  { id: "parks_50",    emoji: "⭐", threshold: 50,  name: "Halfway to a Hundred",    flavour: "You're not stopping now." },
  { id: "parks_100",   emoji: "💯", threshold: 100, name: "Century",                 flavour: "Three figures. Impressive." },
  { id: "parks_250",   emoji: "🌳", threshold: 250, name: "Park Regular",            flavour: "London knows your face." },
  { id: "parks_500",   emoji: "🏆", threshold: 500, name: "London's Parks Are Yours",flavour: "You've done it. All of it." },
];

// Edinburgh has about 320 parks in total, so its last two steps are smaller than London's.
const EDINBURGH_MILESTONE_BADGES: MilestoneBadge[] = [
  ...MILESTONE_BADGES.filter(b => b.threshold <= 100),
  { id: "parks_200",   emoji: "🌳", threshold: 200, name: "Park Regular",               flavour: "Edinburgh knows your face." },
  { id: "parks_300",   emoji: "🏆", threshold: 300, name: "Edinburgh's Parks Are Yours", flavour: "You've done it. Near enough all of it." },
];

export function getMilestoneBadges(city: CitySlug): MilestoneBadge[] {
  return city === "edinburgh" ? EDINBURGH_MILESTONE_BADGES : MILESTONE_BADGES;
}

export interface StreakBadge {
  id: string;
  emoji: string;
  threshold: number;
  name: string;
  flavour: string;
}

export const STREAK_BADGES: StreakBadge[] = [
  { id: "streak_3",  emoji: "🔥",   threshold: 3,  name: "Warming Up",     flavour: "Three weeks straight. Habit forming." },
  { id: "streak_5",  emoji: "🔥🔥", threshold: 5,  name: "On A Roll",      flavour: "Can't stop, won't stop." },
  { id: "streak_10", emoji: "🔥🔥🔥",threshold: 10, name: "Unstoppable",    flavour: "Ten weeks. Nothing slows you down." },
  { id: "streak_20", emoji: "🌋",   threshold: 20, name: "Force of Nature", flavour: "Twenty weeks. You ARE a park." },
  { id: "streak_52", emoji: "👑",   threshold: 52, name: "Full Year",       flavour: "Every single week of the year." },
];

export interface LocalLegendTier {
  id: string;
  emoji: string;
  threshold: number;
  name: string;
  flavour: string;
}

export const LOCAL_LEGEND_TIERS: LocalLegendTier[] = [
  { id: "familiar_face",  emoji: "🌱", threshold: 3,  name: "Familiar Face", flavour: "They're starting to recognise you." },
  { id: "regular",        emoji: "🏡", threshold: 5,  name: "Regular",       flavour: "This park feels like yours." },
  { id: "local_legend",   emoji: "❤️",  threshold: 10, name: "Local Legend",  flavour: "You're part of the furniture." },
  { id: "obsessed",       emoji: "🔁", threshold: 20, name: "Obsessed",      flavour: "Twenty visits. No shame." },
  { id: "human_squirrel", emoji: "🐿️", threshold: 50, name: "Human Squirrel",flavour: "Fifty visits. You basically live here." },
];

export interface BoroughCollectorBadge {
  id: string;
  emoji: string;
  name: string;
  flavour: string;
  requiredTier: "bronze" | "silver" | "gold" | "king";
  requiredCount: number;
}

export const BOROUGH_COLLECTOR_BADGES: BoroughCollectorBadge[] = [
  { id: "bronze_collector", emoji: "🥉", name: "Bronze Collector", flavour: "Five boroughs, at least a quarter done.",      requiredTier: "bronze", requiredCount: 5  },
  { id: "silver_collector", emoji: "🥈", name: "Silver Collector", flavour: "Ten boroughs, halfway through each.",          requiredTier: "silver", requiredCount: 10 },
  { id: "gold_collector",   emoji: "🥇", name: "Gold Collector",   flavour: "Five boroughs, three-quarters conquered.",     requiredTier: "gold",   requiredCount: 5  },
  { id: "king_of_london",   emoji: "👑", name: "King of London",   flavour: "Three boroughs, completely finished. Royalty.",requiredTier: "king",   requiredCount: 3  },
];

export function getBoroughCollectorBadges(city: CitySlug): BoroughCollectorBadge[] {
  if (city === "london") return BOROUGH_COLLECTOR_BADGES;
  const { name, region } = CITIES[city];
  return BOROUGH_COLLECTOR_BADGES.map(b => ({
    ...b,
    ...(b.id === "king_of_london" ? { id: `king_of_${city}`, name: `King of ${name}` } : {}),
    flavour: b.flavour.replace("boroughs", region.many),
  }));
}

export interface ActivityBadge {
  id: string;
  emoji: string;
  name: string;
  category: "geography" | "single_run" | "distance" | "calendar" | "personality" | "social";
  flavour: string;
}

export const ACTIVITY_BADGES: ActivityBadge[] = [
  // Geography
  { id: "explorer",       emoji: "🧭", name: "Explorer",        category: "geography",   flavour: "First visit to a brand new borough." },
  { id: "borough_hopper", emoji: "🗺️", name: "Borough Hopper",  category: "geography",   flavour: "Five boroughs in one week." },
  { id: "new_horizons",   emoji: "🌍", name: "New Horizons",    category: "geography",   flavour: "Five new boroughs in one month." },
  { id: "all_33",         emoji: "🏙️", name: "All 33",          category: "geography",   flavour: "A park in every London borough." },
  { id: "royal_flush",    emoji: "🌳", name: "Royal Flush",     category: "geography",   flavour: "All 8 Royal Parks. The full set." },
  { id: "both_sides",     emoji: "🌉", name: "Both Sides",      category: "geography",   flavour: "North and south of the Thames in one week." },
  // Single run
  { id: "haul",           emoji: "⚡", name: "Haul",            category: "single_run",  flavour: "5+ parks in one run." },
  { id: "blitz",          emoji: "🚀", name: "Blitz",           category: "single_run",  flavour: "8+ parks in one run." },
  { id: "speed_tour",     emoji: "💨", name: "Speed Tour",      category: "single_run",  flavour: "10+ parks in one run." },
  { id: "double_header",  emoji: "🏃", name: "Double Header",   category: "single_run",  flavour: "Two parks in a single day." },
  { id: "grand_tour",     emoji: "🏙️", name: "Grand Tour",      category: "single_run",  flavour: "10 parks across a whole day." },
  // Distance
  { id: "10k_green",      emoji: "🏃", name: "10K Through Green",  category: "distance", flavour: "10km run through parks." },
  { id: "marathon_miles", emoji: "🏃", name: "Marathon Miles",     category: "distance", flavour: "42.2km through the green." },
  { id: "century_km",     emoji: "🌐", name: "Century Kilometres", category: "distance", flavour: "100km. A park marathon and then some." },
  // Calendar
  { id: "new_year",       emoji: "🎆", name: "New Year, New Parks", category: "calendar", flavour: "January 1st. In a park. Of course." },
  { id: "centurion",      emoji: "🗓️", name: "Centurion",           category: "calendar", flavour: "100 parks in one calendar year." },
  // Personality
  { id: "no_excuses",         emoji: "🌧️", name: "No Excuses",        category: "personality", flavour: "Parks visited in 4+ different months." },
  { id: "weekend_regular",    emoji: "📅", name: "Weekend Regular",    category: "personality", flavour: "Sat and Sun, three separate weekends." },
  { id: "early_bird",         emoji: "🌅", name: "Early Bird",         category: "personality", flavour: "Out before 7am. Respect." },
  { id: "night_owl",          emoji: "🦉", name: "Night Owl",          category: "personality", flavour: "Running after 8pm? You're committed." },
  { id: "creatures_of_habit", emoji: "👯", name: "Creatures of Habit", category: "personality", flavour: "Same park, same day of the week, four times." },
  // Social
  { id: "top_of_borough",     emoji: "🥇", name: "Top of the Borough", category: "social", flavour: "#1 on a borough leaderboard." },
  { id: "dethroned",          emoji: "⚔️", name: "Dethroned",           category: "social", flavour: "Someone took your crown. Time to fight back." },
];

// Edinburgh's versions of the badges that only make sense in London. Everything else is shared.
const EDINBURGH_ACTIVITY_BADGES: ActivityBadge[] = [
  { id: "explorer",       emoji: "🧭", name: "Explorer",        category: "geography",   flavour: "First visit to a brand new ward." },
  { id: "borough_hopper", emoji: "🗺️", name: "Ward Hopper",     category: "geography",   flavour: "Five wards in one week." },
  { id: "new_horizons",   emoji: "🌍", name: "New Horizons",    category: "geography",   flavour: "Five new wards in one month." },
  { id: "all_17",         emoji: "🏙️", name: "All 17",          category: "geography",   flavour: "A park in every Edinburgh ward." },
  { id: "seven_hills",    emoji: "⛰️", name: "Seven Hills",     category: "geography",   flavour: "All seven of Edinburgh's hills. Legs of steel." },
  { id: "both_sides",     emoji: "🏰", name: "Both Sides",      category: "geography",   flavour: "North and south of Princes Street in one week." },
  ...ACTIVITY_BADGES
    .filter(b => b.category !== "geography")
    .map(b => b.id === "top_of_borough"
      ? { ...b, name: "Top of the Ward", flavour: "#1 on a ward leaderboard." }
      : b),
];

export function getActivityBadges(city: CitySlug): ActivityBadge[] {
  return city === "edinburgh" ? EDINBURGH_ACTIVITY_BADGES : ACTIVITY_BADGES;
}

/**
 * Edinburgh's seven hills, as council site references (parks.siteRef). Each entry is one hill;
 * visiting any of its parks counts.
 */
export const EDINBURGH_SEVEN_HILLS: string[][] = [
  ["EDI NAT 8"],                // Arthur's Seat (Holyrood Park)
  ["EDI CIV 4"],                // Castle Rock (Castle Esplanade)
  ["EDI PG 4"],                 // Calton Hill
  ["EDI NAT 89"],               // Corstorphine Hill
  ["EDI NAT 51", "EDI NAT 55"], // Craiglockhart Hill (Wester or Easter)
  ["EDI GC 6"],                 // Braid Hills
  ["EDI NAT 44"],               // Blackford Hill (with the Hermitage of Braid)
];
