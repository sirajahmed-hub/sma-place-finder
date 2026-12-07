import { config } from '../config.js';
import { fetchJson, HttpError, qs } from '../lib/http.js';
import { countryMatches, isCountryName } from '../lib/countries.js';
import { cleanText } from '../lib/sanitize.js';
import type { GeoArea, OsmType } from '../types.js';

interface NominatimResult {
  place_id: number;
  osm_type?: string;
  osm_id?: number;
  lat: string;
  lon: string;
  display_name: string;
  /** [south, north, west, east] as strings */
  boundingbox: [string, string, string, string];
  addresstype?: string;
  type?: string;
  /** What kind of thing it is: "place", "boundary", "tourism", "amenity"... (jsonv2). */
  category?: string;
  /** The same, as the older formats and Photon (fromPhoton) give it. */
  class?: string;
  name?: string;
  /** 8 a metropolis or province, 16 a city or ward, 30 a building or shop. */
  place_rank?: number;
  /** How well known it is, 0 to 1, mostly from Wikipedia. Photon gives none. */
  importance?: number;
  address?: Record<string, string>;
  geojson?: { type?: string; coordinates?: unknown };
}

/** [lon, lat] pairs, closed or not. */
type Ring = Array<[number, number]>;
/** Each polygon is its outer ring followed by any holes. */
type Boundary = Ring[][];

/**
 * The outline of each area geocoded in this process. Kept beside the area
 * rather than on it: the area is sent to the browser and cached with every
 * result, and the outline is only needed while the search runs.
 */
const boundaries = new WeakMap<GeoArea, Boundary>();

function toBoundary(geojson: NominatimResult['geojson']): Boundary | undefined {
  const isRing = (value: unknown): value is Ring => Array.isArray(value) && value.length >= 3
    && value.every((point) => Array.isArray(point) && Number.isFinite(point[0]) && Number.isFinite(point[1]));
  const toPolygon = (value: unknown): Ring[] | undefined => (
    Array.isArray(value) && value.length > 0 && value.every(isRing) ? value as Ring[] : undefined
  );
  if (geojson?.type === 'Polygon') {
    const polygon = toPolygon(geojson.coordinates);
    return polygon ? [polygon] : undefined;
  }
  if (geojson?.type === 'MultiPolygon' && Array.isArray(geojson.coordinates)) {
    const polygons = geojson.coordinates.map(toPolygon);
    return polygons.every(Boolean) && polygons.length > 0 ? polygons as Ring[][] : undefined;
  }
  return undefined;
}

/** Even-odd test of a point against one ring, in degrees. */
function insideRing(ring: Ring, lon: number, lat: number): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i, i += 1) {
    const [xi, yi] = ring[i]!;
    const [xj, yj] = ring[j]!;
    if ((yi > lat) !== (yj > lat) && lon < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

/** Metres from a point to the nearest edge of a ring, on a local flat projection. */
function metresToRing(ring: Ring, lon: number, lat: number): number {
  const kx = 111_320 * Math.cos((lat * Math.PI) / 180);
  const ky = 110_540;
  let best = Infinity;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i, i += 1) {
    const ax = (ring[j]![0] - lon) * kx;
    const ay = (ring[j]![1] - lat) * ky;
    const bx = (ring[i]![0] - lon) * kx;
    const by = (ring[i]![1] - lat) * ky;
    const dx = bx - ax;
    const dy = by - ay;
    const length = dx * dx + dy * dy;
    const t = length === 0 ? 0 : Math.max(0, Math.min(1, -(ax * dx + ay * dy) / length));
    best = Math.min(best, Math.hypot(ax + t * dx, ay + t * dy));
  }
  return best;
}

/**
 * Slack for a place just outside the line: Wikidata places a site by any
 * point of it, and the outline is simplified to about 100 m.
 */
const BOUNDARY_SLACK_METERS = 1_000;

/**
 * Whether a point lies in the area's boundary, give or take a kilometre.
 *
 * Overpass searches the boundary itself, but Wikidata and Nominatim are asked
 * for the bounding box, which for an irregular area takes in its neighbours:
 * a Karachi museum search listed the Archaeological Museum at Banbhore, in
 * Thatta District, 60 km out. True whenever the boundary is not known.
 */
export function isWithinArea(area: GeoArea, point: { lat: number; lon: number }): boolean {
  const boundary = boundaries.get(area);
  if (!boundary) return true;
  const { lat, lon } = point;
  return boundary.some(([outer, ...holes]) => (
    insideRing(outer!, lon, lat) && !holes.some((hole) => insideRing(hole, lon, lat))
  )) || boundary.some(([outer]) => metresToRing(outer!, lon, lat) <= BOUNDARY_SLACK_METERS);
}

export class GeocodeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GeocodeError';
  }
}

/**
 * Overpass exposes OSM relations/ways as "areas" with a fixed id offset.
 * Using an area is far more accurate than a bounding box for irregularly
 * shaped cities, so we prefer it whenever Nominatim gives us a relation.
 */
function toAreaId(osmType: string | undefined, osmId: number | undefined): number | undefined {
  if (!osmId) return undefined;
  if (osmType === 'relation') return 3_600_000_000 + osmId;
  if (osmType === 'way') return 2_400_000_000 + osmId;
  return undefined;
}

/**
 * A boundary wider than this, in degrees of latitude or longitude, is not a
 * city. Chongqing municipality, the widest searched so far, is about 4.9.
 */
const MAX_CITY_SPAN_DEG = 6;
/** Half the side of the box kept round the centre of such a boundary (~80 km). */
const CLIPPED_HALF_SPAN_DEG = 0.75;

function toGeoArea(result: NominatimResult, city: string, country: string): GeoArea {
  const [south, north, west, east] = result.boundingbox.map(Number) as [number, number, number, number];

  if (![south, north, west, east].every(Number.isFinite)) {
    throw new GeocodeError(`Nominatim returned an unusable bounding box for "${city}, ${country}"`);
  }

  const osmType = ['node', 'way', 'relation'].includes(result.osm_type ?? '')
    ? (result.osm_type as OsmType)
    : undefined;

  // Tokyo Metropolis reaches the Ogasawara islands, so its box spans 16 degrees
  // of ocean and every query on it times out. Search round the centre instead;
  // Overpass still keeps to the boundary inside that box.
  const lat = Number(result.lat);
  const lon = Number(result.lon);
  const clipped = (north - south > MAX_CITY_SPAN_DEG || east - west > MAX_CITY_SPAN_DEG)
    && Number.isFinite(lat) && Number.isFinite(lon);
  const bbox: [number, number, number, number] = clipped
    ? [
      Math.max(south, lat - CLIPPED_HALF_SPAN_DEG),
      Math.max(west, lon - CLIPPED_HALF_SPAN_DEG),
      Math.min(north, lat + CLIPPED_HALF_SPAN_DEG),
      Math.min(east, lon + CLIPPED_HALF_SPAN_DEG),
    ]
    : [south, west, north, east];

  const area: GeoArea = {
    displayName: cleanText(result.display_name, 300),
    city: cleanText(result.address?.city ?? result.address?.town ?? result.address?.state ?? city, 120) || city,
    country: cleanText(result.address?.country ?? country, 120) || country,
    countryCode: result.address?.country_code?.toUpperCase(),
    lat,
    lon,
    bbox,
    osmType,
    osmId: result.osm_id,
    areaId: toAreaId(result.osm_type, result.osm_id),
    ...(clipped ? { clipped: true } : {}),
  };
  const boundary = toBoundary(result.geojson);
  if (boundary) boundaries.set(area, boundary);
  return area;
}

/**
 * Resolve "Karachi" + "Pakistan" into coordinates, a bounding box and (when
 * possible) an Overpass area id. Tries the structured Nominatim query first,
 * then a free-form one.
 */
export async function geocodeCity(typedCity: string, typedCountry: string): Promise<GeoArea> {
  // Typed the wrong way round ("Japan", "Tokyo"): looked up the right way.
  const swapped = isCountryName(typedCity) && !isCountryName(typedCountry);
  const city = swapped ? typedCountry : typedCity;
  const country = swapped ? typedCity : typedCountry;
  const key = `${city.trim()}|${country.trim()}`.toLowerCase();
  const known = located.get(key);
  if (known) return known;

  const base = `${config.nominatimUrl}/search`;
  // The outline, simplified to about 100 m: a few kilobytes for Karachi.
  const common = { format: 'jsonv2', limit: 5, addressdetails: 1, polygon_geojson: 1, polygon_threshold: 0.001 };

  // Asked by city and country, Nominatim keeps to the country (in any
  // language: "España"). Asked in free text it takes a match anywhere, so
  // what it gives must be in the country typed.
  const attempts: Array<{ url: string; checkCountry: boolean }> = [
    { url: `${base}?${qs({ ...common, city, country })}`, checkCountry: false },
    { url: `${base}?${qs({ ...common, q: `${city}, ${country}` })}`, checkCountry: true },
  ];

  const errors: string[] = [];
  const remember = (area: GeoArea) => {
    located.set(key, area);
    return area;
  };

  for (const { url, checkCountry } of nominatimRefusing() ? [] : attempts) {
    try {
      const results = await fetchJson<NominatimResult[]>(url, { timeoutMs: 20_000, retries: 1 });
      if (!Array.isArray(results)) continue;
      const usable = results.filter((result) => isSearchableArea(result) && (!checkCountry || inCountry(result, country)));
      if (usable.length === 0) continue;

      // Prefer administrative boundaries (relations) over places known
      // only as a point, among the places the name is best known for.
      const ranked = wellKnown(usable).sort((a, b) => rank(b) - rank(a));
      return remember(toGeoArea(ranked[0]!, city, country));
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error));
      noteNominatimError(error);
      if (nominatimRefusing()) break;
    }
  }

  // Nominatim refused, failed or found nothing: ask Photon. Not remembered:
  // Photon gives no outline, so Nominatim is asked again once it is back.
  try {
    const found = await geocodeViaPhoton(city, country);
    if (found) return found;
  } catch (error) {
    errors.push(error instanceof Error ? error.message : String(error));
  }

  if (nominatimRefusing()) {
    throw new GeocodeError(
      `Could not locate "${city}, ${country}": OpenStreetMap's place-name service (Nominatim) is refusing ` +
        'requests from this network for now (after heavy use; it lifts by itself, often within a few hours), and the backup ' +
        'geocoder did not find it either. Try again later.' + (errors.length ? ` (${errors.join('; ')})` : ''),
    );
  }
  throw new GeocodeError(
    `Could not locate "${city}, ${country}". Check the spelling, or try the English name.` +
      (await didYouMean(city)) +
      (errors.length ? ` (${errors.join('; ')})` : ''),
  );
}

/**
 * " Did you mean "Tokyo, Japan"?" when a city of that name exists in some
 * other country, else nothing. Asked only once a lookup has failed.
 */
async function didYouMean(city: string): Promise<string> {
  if (nominatimRefusing()) return '';
  try {
    const url = `${config.nominatimUrl}/search?${qs({ format: 'jsonv2', limit: 5, addressdetails: 1, q: city })}`;
    const results = await fetchJson<NominatimResult[]>(url, { timeoutMs: 15_000, retries: 0 });
    // A city or bigger: not the village or district that happens to match,
    // nor a whole country ("Did you mean Estonia, Estonia?").
    const found = (Array.isArray(results) ? results : []).find((result) =>
      isSearchableArea(result) &&
      (result.place_rank ?? 99) <= 16 &&
      (result.place_rank ?? 0) > 4 &&
      result.addresstype !== 'country' &&
      result.address?.country);
    if (!found) return '';
    const name = cleanText(found.name || found.address?.city || city, 120);
    return ` Did you mean "${name}, ${cleanText(found.address!.country!, 120)}"?`;
  } catch (error) {
    noteNominatimError(error);
    return '';
  }
}

/**
 * Every city located in this process, by "city|country". A city does not
 * move, and asking again cost a Nominatim request per search: a morning of
 * Karachi searches ended with Nominatim refusing this network.
 */
const located = new Map<string, GeoArea>();

/**
 * Statuses with which Nominatim turns a client away rather than failing one
 * request: 403 blocked, 429 too many, 509 over the bandwidth allowance, and
 * 629, which its servers sent this network on 3 December 2026.
 */
const NOMINATIM_REFUSAL_STATUS = new Set([403, 429, 509, 629]);
/** How long after a refusal nothing more is sent to Nominatim. */
const NOMINATIM_REFUSAL_PAUSE_MS = 10 * 60_000;
let nominatimRefusedUntil = 0;

/**
 * Whether Nominatim refused this network in the last ten minutes. While it
 * does, asking again only prolongs the block, so callers skip it.
 */
export function nominatimRefusing(now = Date.now()): boolean {
  return now < nominatimRefusedUntil;
}

/** Records a refusal from Nominatim; other errors are left alone. */
export function noteNominatimError(error: unknown, now = Date.now()): void {
  if (error instanceof HttpError && NOMINATIM_REFUSAL_STATUS.has(error.status)) {
    nominatimRefusedUntil = Math.max(nominatimRefusedUntil, now + NOMINATIM_REFUSAL_PAUSE_MS);
  }
}

interface PhotonFeature {
  geometry?: { type?: string; coordinates?: unknown };
  properties?: {
    osm_type?: string;
    osm_id?: number;
    osm_key?: string;
    osm_value?: string;
    type?: string;
    name?: string;
    state?: string;
    country?: string;
    countrycode?: string;
    /** [west, north, east, south] */
    extent?: [number, number, number, number];
  };
}

const PHOTON_OSM_TYPES: Record<string, string> = { R: 'relation', W: 'way', N: 'node' };
/** Half the side of the box round a city Photon knows only as a point (~15 km). */
const POINT_HALF_SPAN_DEG = 0.15;

/**
 * Photon's answer in the shape Nominatim gives, so the same checks and
 * clipping apply. Undefined for anything that is not a settlement or area.
 */
export function fromPhoton(feature: PhotonFeature): NominatimResult | undefined {
  const props = feature.properties ?? {};
  const point = feature.geometry?.coordinates;
  if (!Array.isArray(point) || !Number.isFinite(point[0]) || !Number.isFinite(point[1])) return undefined;
  if (props.osm_key !== 'place' && props.osm_key !== 'boundary') return undefined;
  const [lon, lat] = point as [number, number];
  const extent = Array.isArray(props.extent) && props.extent.length === 4 && props.extent.every(Number.isFinite)
    ? props.extent
    : [lon - POINT_HALF_SPAN_DEG, lat + POINT_HALF_SPAN_DEG, lon + POINT_HALF_SPAN_DEG, lat - POINT_HALF_SPAN_DEG];
  const [west, north, east, south] = extent;
  return {
    place_id: props.osm_id ?? 0,
    osm_type: PHOTON_OSM_TYPES[props.osm_type ?? ''],
    osm_id: props.osm_id,
    lat: String(lat),
    lon: String(lon),
    display_name: [props.name, props.state, props.country].filter(Boolean).join(', '),
    boundingbox: [String(south), String(north), String(west), String(east)],
    class: props.osm_key,
    type: props.osm_key === 'boundary' ? 'administrative' : props.osm_value,
    address: {
      ...(props.name ? { city: props.name } : {}),
      ...(props.state ? { state: props.state } : {}),
      ...(props.country ? { country: props.country } : {}),
      ...(props.countrycode ? { country_code: props.countrycode.toLowerCase() } : {}),
    },
  };
}

async function geocodeViaPhoton(city: string, country: string): Promise<GeoArea | undefined> {
  const url = `${config.photonUrl}/api/?${qs({ q: `${city}, ${country}`, limit: 5, lang: 'en' })}`;
  const payload = await fetchJson<{ features?: PhotonFeature[] }>(url, { timeoutMs: 20_000, retries: 1 });
  // Photon matches loosely ("asdf" finds a playground): only a city or area
  // in the country asked for will do.
  const results = (payload.features ?? [])
    .map(fromPhoton)
    .filter((result): result is NominatimResult => !!result && isSearchableArea(result) && inCountry(result, country));
  const ranked = results.sort((a, b) => rank(b) - rank(a));
  return ranked[0] ? toGeoArea(ranked[0], city, country) : undefined;
}

/** Test seam. */
export const __testing = { toGeoArea };

/** Places too small to search in, though they are places. */
const TOO_SMALL_PLACES = new Set(['house', 'farm', 'isolated_dwelling', 'square', 'plot', 'allotments', 'locality', 'city_block']);
const SEARCHABLE_BOUNDARIES = new Set(['administrative', 'census', 'political', 'national_park', 'protected_area']);

/**
 * Whether a search can run in it: a settlement or an area with a boundary,
 * not a museum, restaurant or street that shares the name. "Tokyo, France"
 * had searched the Palais de Tokyo, and "Karachi, India" a housing estate in
 * Mumbai (5 December 2026).
 */
export function isSearchableArea(result: NominatimResult): boolean {
  const kind = result.category ?? result.class;
  if (kind === 'boundary') return SEARCHABLE_BOUNDARIES.has(result.type ?? '');
  if (kind === 'place') return !TOO_SMALL_PLACES.has(result.type ?? '');
  return false;
}

function inCountry(result: NominatimResult, country: string): boolean {
  return countryMatches(country, {
    countryCode: result.address?.country_code,
    country: result.address?.country,
    state: result.address?.state,
  });
}

/**
 * A match under half as well known as the best one. That is another place
 * with the same name, however neatly it is mapped, and must not win on its
 * boundary. "Chongqing, China" had picked Chongqing Subdistrict in Changchun
 * (0.24, a boundary) over the city itself (0.68, a point), 2,000 km away,
 * and found nothing there (7 December 2026).
 */
const LESSER_NAMESAKE = 0.5;

function wellKnown(results: NominatimResult[]): NominatimResult[] {
  const scores = results.map((result) => result.importance);
  if (!scores.every((score): score is number => typeof score === 'number' && Number.isFinite(score))) return results;
  const best = Math.max(...scores);
  return results.filter((_, index) => scores[index]! >= best * LESSER_NAMESAKE);
}

function rank(result: NominatimResult): number {
  let score = 0;
  if (result.osm_type === 'relation') score += 10;
  const kind = result.category ?? result.class;
  if (kind === 'boundary' || kind === 'place') score += 5;
  if (['city', 'town', 'administrative', 'municipality'].includes(result.type ?? '')) score += 5;
  return score;
}
