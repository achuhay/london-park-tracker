/**
 * Builds server/data/edinburgh-parks.json — the Edinburgh park list the app uses.
 *
 * Sources (both Open Government Licence v3.0, attribution required — see LICENCE below):
 *  - City of Edinburgh Council "Open Space Audit 2016" and ward boundaries, from the council's
 *    public map server.
 *  - NatureScot country parks (only used for Bonaly, which the audit doesn't cover).
 *
 * Which sites count as "parks" (kept as close to the London rule as the data allows): everything
 * the audit marks as open to the public in the park-like categories below. Left out: rivers,
 * canals, railway paths, schools, sports clubs, allotments, institutions, business grounds, and
 * street-side housing greens smaller than half a hectare.
 *
 * Pieces of the same park (split by a road or a category in the audit) are joined into one, so
 * a park never counts twice.
 *
 * Run with:  npx tsx scripts/build-edinburgh-parks.ts
 */
import { writeFileSync, mkdirSync } from "fs";
import * as turf from "@turf/turf";
import type { Feature, Polygon, MultiPolygon } from "geojson";

const COUNCIL = "https://edinburghcouncilmaps.info/arcgis/rest/services/Misc/INSPIRE/MapServer";
const AUDIT_LAYER = `${COUNCIL}/15/query`;
const WARD_LAYER = `${COUNCIL}/24/query`;
const COUNTRY_PARKS =
  "https://services-eu1.arcgis.com/FgpikkYuSUOuITxp/arcgis/rest/services/Country_Parks/FeatureServer/26/query";
const OUT = "server/data/edinburgh-parks.json";
const LICENCE =
  "Copyright City of Edinburgh Council, contains Ordnance Survey data © Crown copyright and database right 2026. " +
  "Country park outline © NatureScot. Contains public sector information licensed under the Open Government Licence v3.0.";

const SIMPLIFY_TOLERANCE = 0.00001; // ~0.7 m, same as London
const MIN_HOUSING_GREEN_HA = 0.5;
const JOIN_DISTANCE_M = 60; // same-named pieces closer than this are one park

// Audit category -> the type shown in the app (London's wording where there is a match).
const PARK_TYPES: Record<string, string> = {
  "Public Parks & Gardens": "Park",
  "Semi-natural Park": "Park",
  "Other semi-natural greenspace": "Natural greenspace",
  "Playing Field": "Playing fields",
  "Cemetery": "Cemetery/churchyard",
  "Churchyards": "Cemetery/churchyard",
  "Civic space": "Civic/market square",
  "Golf course": "Common",
  "Residential": "Amenity green space",
};

// Park-like places the audit files under another category, or below the housing-green size limit
// even though the council manages them as parks. Audit reference -> type.
const ALSO_INCLUDE: Record<string, string> = {
  "GRE 56": "Public woodland", // Covenanter's Wood
  "GRE 51": "Public woodland", // Redford Wood
  "GRE 88": "Public woodland",
  "GRE 138": "Park", // Ferry Glen & Back Braes
  "GRE 139": "Park",
  "GRE 20": "Park", // Burdiehouse Burn Valley Park
  "GRE 21": "Park",
  "AM 1": "Park", // Granny's Green
  "AM 57": "Park", // Straiton Place Park
  "AM 109": "Park", // Mortonhall Community Park
  "PG 140": "Park", // Canalside Park, Ratho
};

// In a park-like category, but not somewhere you'd call a park.
const LEAVE_OUT = new Set([
  "CIV 2", // Princes Mall (shopping centre roof)
  "CIV 7", // City Chambers Courtyard
  "CIV 16", // Bridge Street (pavement)
  "CIV 18", // Gracemount Drive (pavement)
  "CIV 24", // McLeod Street (pavement)
  "CIV 25", // Queensferry Town Hall forecourt
  "CIV 28", // Kerr Street (pavement)
  "CIV 29", // Leith Library forecourt
  "CIV 32", // Linksview House forecourt
  "NAT 111", // Leith dry dock
  "AM 278", // Craigmount High School grounds
]);

// Fixes for names that are misspelt, cut short, or shared by different parks in the audit.
// Two references with the same name here are joined into one park.
const NAMES: Record<string, string> = {
  "PG 1": "East Princes Street Gardens",
  "PG 2": "West Princes Street Gardens",
  "PG 39": "The Meadows",
  "PG 40": "Bruntsfield Links",
  "PG 41": "Bruntsfield Links",
  "PG 7": "Holyrood Park",
  "NAT 5": "Holyrood Park",
  "NAT 8": "Holyrood Park",
  "CIV 8": "Holyrood Park",
  "NAT 40": "Holyrood Park",
  "NAT 24": "Craigmillar Castle Park",
  "NAT 25": "Craigmillar Castle Park",
  "NAT 28": "Hermitage of Braid & Blackford Hill",
  "NAT 42": "Hermitage of Braid & Blackford Hill",
  "NAT 43": "Hermitage of Braid & Blackford Hill",
  "NAT 44": "Hermitage of Braid & Blackford Hill",
  "NAT 26": "Burdiehouse Burn Valley Park",
  "NAT 27": "Burdiehouse Burn Valley Park",
  "NAT 29": "Burdiehouse Burn Valley Park",
  "NAT 33": "Burdiehouse Burn Valley Park",
  "GRE 20": "Burdiehouse Burn Valley Park",
  "GRE 21": "Burdiehouse Burn Valley Park",
  "NAT 55": "Easter Craiglockhart Hill",
  "NAT 58": "Easter Craiglockhart Hill",
  "NAT 59": "Easter Craiglockhart Hill",
  "PG 126": "Leith Links",
  "PG 127": "Leith Links",
  "PG 128": "Leith Links",
  "PG 97": "Muirhouse Millennium Linear Park",
  "PG 98": "Muirhouse Park",
  "PG 99": "Muirhouse Millennium Linear Park",
  "PG 110": "Orchard Brae Park",
  "PG 111": "Orchard Brae Park",
  "GC 6": "Braid Hills",
  "PG 6": "Regent Road Park",
  "PG 9": "Dunbar's Close Garden",
  "PG 24": "Hunter's Hall Park",
  "PG 29": "Moredun Park",
  "PG 32": "St Katharine's Park",
  "PG 33": "Seven Acre Park",
  "PG 37": "Nicolson Square",
  "PG 48": "Gardner's Crescent",
  "PG 49": "Dalry Community Park",
  "PG 73": "Gyle Park",
  "PG 74": "St Margaret's Park",
  "PG 83": "Allison Park",
  "PG 84": "King George V Park (South Queensferry)",
  "PG 72": "King George V Park (Currie)",
  "PG 85": "Inchcolm Park",
  "PG 86": "Station Road Park",
  "PG 87": "Dundas Park",
  "PG 89": "Davidson's Mains Park",
  "PG 113": "Royal Botanic Garden Edinburgh",
  "PG 115": "St Mark's Park",
  "PG 138": "Polofields",
  "PG 140": "Canalside Park",
  "NAT 64": "Mortonhall Woods",
  "NAT 84": "Mortonhall Woods",
  "NAT 85": "Mortonhall Woods",
  "NAT 116": "Curriemuirend Park",
  "NAT 117": "Pikes Pool",
  "NAT 7": "Duddingston Loch & Bird Sanctuary",
  "NAT 108": "Ravelston Park & Woods",
  "PG 109": "Ravelston Park & Woods",
  "CEM 1": "Old Calton Cemetery",
  "CEM 23": "Dean Cemetery",
  "CEM 24": "Dean Cemetery",
  "CEM 3": "St Triduana's Churchyard",
  "CIV 4": "Edinburgh Castle Esplanade",
  "CIV 6": "Lady Stair's Close",
  "CIV 9": "Festival Square",
  "CIV 10": "Grassmarket",
  "CIV 14": "Portobello Promenade",
  "CIV 15": "Portobello Promenade",
  "CIV 21": "Quartermile",
  "CIV 22": "Middle Meadow Walk",
  "AM 57": "Straiton Place Park",
  "AM 1": "Granny's Green",
  "AM 202": "Baberton Mains Hill",
  "AM 203": "Baberton Mains Hill",
  "AM 204": "Baberton Mains Hill",
  "AM 235": "Hainburn Park",
  "AM 307": "South Gyle Mains",
  "AM 352": "Main Street, Dalmeny",
  "AM 423": "House o' Hill",
};

type Geo = Polygon | MultiPolygon;
type Piece = { ref: string; name: string; type: string; ha: number; feature: Feature<Geo> };

async function fetchAll(url: string, where = "1=1"): Promise<Feature<Geo, Record<string, any>>[]> {
  const all: Feature<Geo, Record<string, any>>[] = [];
  for (let offset = 0; ; offset += 1000) {
    const params = new URLSearchParams({
      where, outFields: "*", outSR: "4326", f: "geojson",
      resultOffset: String(offset), resultRecordCount: "1000",
    });
    if (offset > 0 || url === AUDIT_LAYER) params.set("orderByFields", "OBJECTID");
    const res = await fetch(`${url}?${params}`);
    if (!res.ok) throw new Error(`${url} returned ${res.status}`);
    const page = await res.json();
    if (!page.features) throw new Error(`${url} returned no features: ${JSON.stringify(page).slice(0, 200)}`);
    all.push(...page.features);
    if (page.features.length < 1000) break;
  }
  return all;
}

const clean = (s: unknown) => String(s ?? "").replace(/\s+/g, " ").trim();
const tidyName = (s: string) =>
  clean(s)
    .replace(/\s*\((?:adjacent|adja|opposite|rear of|behind)[^)]*\)/i, "")
    .replace(/\s*\/\s*/g, "/")
    .replace(/, (?:S Queensferry|Kirkliston)$/i, "")
    .replace(/ Pk\b/, " Park")
    .replace(/^(.*), The$/, "The $1");

// Shortest distance between two outlines in metres (corner to corner — plenty for "is this the
// same park?"), on a flat grid at Edinburgh's latitude.
const M_LAT = 111_320;
const M_LNG = M_LAT * Math.cos((55.95 * Math.PI) / 180);
function corners(f: Feature<Geo>): [number, number][] {
  return turf.coordAll(f).map(([lng, lat]) => [lng * M_LNG, lat * M_LAT]);
}
function gapMetres(a: [number, number][], b: [number, number][]): number {
  let best = Infinity;
  for (const [ax, ay] of a) for (const [bx, by] of b) best = Math.min(best, (ax - bx) ** 2 + (ay - by) ** 2);
  return Math.sqrt(best);
}

async function main() {
  const [audit, wardFeatures, bonaly] = await Promise.all([
    fetchAll(AUDIT_LAYER),
    fetchAll(WARD_LAYER),
    fetchAll(COUNTRY_PARKS, "NAME='Bonaly'"),
  ]);
  if (wardFeatures.length !== 17) throw new Error(`Expected 17 wards, found ${wardFeatures.length}`);
  if (bonaly.length !== 1) throw new Error(`Expected 1 Bonaly outline, found ${bonaly.length}`);
  console.log(`Downloaded ${audit.length} audit sites and ${wardFeatures.length} wards`);

  // 1. Pick the parks.
  const pieces: Piece[] = [];
  for (const f of audit) {
    const ref = clean(f.properties.OS_Ref);
    const category = clean(f.properties.PAN65);
    const ha = Number(f.properties.Area_ha) || 0;
    if (!f.geometry || clean(f.properties.Access).toUpperCase() !== "Y" || LEAVE_OUT.has(ref)) continue;
    const type = ALSO_INCLUDE[ref] ?? PARK_TYPES[category];
    if (!type) continue;
    if (category === "Residential" && !ALSO_INCLUDE[ref] && ha < MIN_HOUSING_GREEN_HA) continue;
    pieces.push({
      ref, type, ha,
      name: NAMES[ref] ?? tidyName(f.properties.NAME),
      feature: turf.feature(f.geometry),
    });
  }
  pieces.push({
    ref: "NS Bonaly", type: "Country park", name: "Bonaly Country Park",
    ha: Number(bonaly[0].properties.SITE_HA) || 0, feature: turf.feature(bonaly[0].geometry),
  });

  // 2. Join pieces of the same park.
  const named = new Set(Object.values(NAMES));
  const groups: Piece[][] = [];
  const outline = new Map(pieces.map((p) => [p, corners(p.feature)]));
  for (const piece of pieces) {
    const touching = groups.filter((g) => g.some((other) =>
      other.name.toLowerCase() === piece.name.toLowerCase() &&
      (named.has(piece.name) || gapMetres(outline.get(other)!, outline.get(piece)!) <= JOIN_DISTANCE_M)));
    const merged = [piece, ...touching.flat()];
    for (const g of touching) groups.splice(groups.indexOf(g), 1);
    groups.push(merged);
  }

  // 3. Work out each park's ward, middle point and final outline.
  const wards = wardFeatures.map((w) => ({
    name: clean(w.properties.Ward_Name).replace(/\s*\/\s*/g, "/"),
    feature: turf.feature(w.geometry),
  }));
  const parks = groups.map((group) => {
    group.sort((a, b) => b.ha - a.ha);
    const main = group[0];
    const whole = (group.length === 1
      ? main.feature
      : turf.union(turf.featureCollection(group.map((p) => p.feature)))) as Feature<Geo>;
    const centre = turf.centroid(whole);
    const [lng, lat] = centre.geometry.coordinates;

    const overlaps = wards
      .map((w) => {
        const shared = turf.intersect(turf.featureCollection([whole, w.feature]));
        return { name: w.name, share: shared ? turf.area(shared) / turf.area(whole) : 0 };
      })
      .sort((a, b) => b.share - a.share);
    const home = overlaps[0];
    if (home.share === 0) throw new Error(`${main.name} is outside every Edinburgh ward`);
    const spans = overlaps.filter((o) => o.share >= 0.05).map((o) => o.name);

    let geometry: Geo;
    try {
      geometry = turf.truncate(turf.simplify(whole, { tolerance: SIMPLIFY_TOLERANCE }), { precision: 5 }).geometry;
    } catch {
      geometry = turf.truncate(whole, { precision: 5 }).geometry;
    }
    return {
      siteId: `EDI ${main.ref}`,
      name: main.name,
      wards: (spans.length > 0 ? spans : [home.name]).join("; "),
      primaryUse: main.type,
      access: "Free",
      lat: Number(lat.toFixed(6)),
      lng: Number(lng.toFixed(6)),
      hectares: Number((turf.area(whole) / 10_000).toFixed(2)),
      pieces: group.map((p) => p.ref),
      geometry,
    };
  }).sort((a, b) => a.siteId.localeCompare(b.siteId, "en", { numeric: true }));

  // 4. Safety checks.
  const ids = new Set(parks.map((p) => p.siteId));
  if (ids.size !== parks.length) throw new Error("Two parks share the same reference");
  const perWard = new Map<string, number>(wards.map((w) => [w.name, 0]));
  for (const p of parks) perWard.set(p.wards.split(";")[0], perWard.get(p.wards.split(";")[0])! + 1);
  for (const [ward, n] of Array.from(perWard)) if (n === 0) throw new Error(`No parks in ${ward}`);

  mkdirSync("server/data", { recursive: true });
  writeFileSync(OUT, JSON.stringify({
    source: "City of Edinburgh Council Open Space Audit 2016; NatureScot country parks (Bonaly)",
    licence: LICENCE,
    generated: new Date().toISOString().slice(0, 10),
    count: parks.length,
    parks,
  }));
  console.log(`Wrote ${parks.length} parks to ${OUT}`);
  console.table(Object.fromEntries(perWard));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
