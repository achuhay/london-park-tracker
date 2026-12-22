// Everything that differs between the cities the app covers. To add another city: add an entry
// here, its badges in milestones.ts, and an import of its parks (see server/edinburgh-import.ts).

export const CITY_SLUGS = ["london", "edinburgh"] as const;
export type CitySlug = (typeof CITY_SLUGS)[number];

export interface CityConfig {
  slug: CitySlug;
  name: string;
  challengeName: string;
  /** Where the city lives on the site. London is also reachable at /london. */
  path: string;
  mapCenter: [number, number];
  mapZoom: number;
  /** Two opposite corners as "lng,lat,lng,lat" — keeps place search results inside the city. */
  searchViewbox: string;
  /** What the `borough` column holds in this city: London boroughs, Edinburgh council wards. */
  region: { one: string; many: string; One: string; Many: string };
  regionCount: number;
  /** Parks to run in a calendar year. */
  yearTarget: number;
  /** Credit for the park outlines, shown on every map (required by their licences). HTML. */
  parksCredit: string;
  /** Rough size of the full park list, for "keep going" messages. */
  parksInCity: string;
}

export const CITIES: Record<CitySlug, CityConfig> = {
  london: {
    slug: "london",
    name: "London",
    challengeName: "London Park Challenge",
    path: "/",
    mapCenter: [51.505, -0.09],
    mapZoom: 11,
    searchViewbox: "-0.5105,51.2868,0.3340,51.6862",
    region: { one: "borough", many: "boroughs", One: "Borough", Many: "Boroughs" },
    regionCount: 33,
    yearTarget: 500,
    parksCredit: 'Parks &copy; <a href="https://www.gigl.org.uk/">GiGL</a> (OGL v3)',
    parksInCity: "over 3,000",
  },
  edinburgh: {
    slug: "edinburgh",
    name: "Edinburgh",
    challengeName: "Edinburgh Park Challenge",
    path: "/edinburgh",
    mapCenter: [55.9415, -3.2275],
    mapZoom: 12,
    searchViewbox: "-3.4500,55.8180,-3.0700,56.0050",
    region: { one: "ward", many: "wards", One: "Ward", Many: "Wards" },
    regionCount: 17,
    yearTarget: 100,
    parksCredit:
      "Parks &copy; City of Edinburgh Council and NatureScot (OGL v3), contains Ordnance Survey data &copy; Crown copyright and database right 2026",
    parksInCity: "over 300",
  },
};

export const DEFAULT_CITY: CitySlug = "london";

export function isCitySlug(value: unknown): value is CitySlug {
  return typeof value === "string" && (CITY_SLUGS as readonly string[]).includes(value);
}

/** The city for a value from a URL or the database; anything unknown means London. */
export function toCity(value: unknown): CitySlug {
  return isCitySlug(value) ? value : DEFAULT_CITY;
}

/** The city a page address belongs to: /edinburgh and everything under it, otherwise London. */
export function cityFromPath(path: string): CitySlug {
  const first = path.split(/[/?#]/)[1]?.toLowerCase();
  return toCity(first);
}

/** Address of a page within a city, e.g. cityPath("edinburgh", "/trophies") → "/edinburgh/trophies". */
export function cityPath(city: CitySlug, page = "/"): string {
  const base = CITIES[city].path === "/" ? "" : CITIES[city].path;
  return page === "/" ? base || "/" : `${base}${page}`;
}

/**
 * Which half of the city a park is in, for the "Both Sides" badge.
 * London: north or south of the Thames (roughly). Edinburgh: north or south of the line of
 * Princes Street, which runs slightly uphill on the map (west end 55.9500, east end 55.9533).
 */
export function isNorthSide(city: CitySlug, lat: number, lng: number): boolean {
  if (city === "edinburgh") return lat > 55.95 + (lng + 3.2075) * 0.178;
  return lat > 51.505;
}
