import { config } from '../config.js';
import { fetchJson, qs } from '../lib/http.js';
import { cleanText } from '../lib/sanitize.js';
import { escapeOverpassRegex, type ResolvedKeyword } from '../lib/taxonomy.js';
import type { GeoArea, RawPlace } from '../types.js';
import { noteNominatimError, nominatimRefusing } from './geocode.js';

/**
 * Extra place-discovery sources layered on top of Overpass.
 *
 * OSM is excellent for amenities but patchy for notable landmarks — plenty of
 * museums and monuments exist in Wikidata with coordinates and no OSM node at
 * all. These sources fill that gap; results are merged and de-duplicated
 * against the Overpass set by the caller.
 */

const SPARQL_ENDPOINT = 'https://query.wikidata.org/sparql';

/** Maps our taxonomy ids onto Wikidata "instance of" classes. */
const WIKIDATA_CLASSES: Record<string, string[]> = {
  tourism: ['Q570116', 'Q33506', 'Q839954', 'Q2065736'], // tourist attraction, museum, archaeological site, cultural property
  historic: ['Q839954', 'Q2065736', 'Q570116', 'Q4989906'], // archaeological site, cultural property, attraction, monument
  museum: ['Q33506', 'Q207694'], // museum, art museum
  gallery: ['Q1007870'], // art gallery
  worship: ['Q1370598', 'Q32815', 'Q16970', 'Q842402'], // place of worship, mosque, church, temple
  university: ['Q3918', 'Q875538'], // university, public university
  college: ['Q189004', 'Q3918'], // college, university
  school: ['Q3914'],
  hospital: ['Q16917'],
  park: ['Q22698'],
  amusement: ['Q194195', 'Q2416723', 'Q740326'], // amusement park, theme park, water park
  library: ['Q7075'],
  cinema: ['Q41253', 'Q24354'], // movie theater, theater
  hotel: ['Q27686'],
  transport: ['Q1248784', 'Q55488'], // airport, train station
  beach: ['Q40080'],
  mall: ['Q11315'], // shopping mall
};

interface SparqlBinding {
  item?: { value?: string };
  itemLabel?: { value?: string };
  itemDescription?: { value?: string };
  coord?: { value?: string };
  class?: { value?: string };
  typeLabel?: { value?: string };
  website?: { value?: string };
  commons?: { value?: string };
}

/** `Point(67.017 24.852)` -> {lat, lon} */
function parsePoint(wkt: string | undefined): { lat: number; lon: number } | null {
  if (!wkt) return null;
  const match = /Point\(\s*(-?[\d.]+)\s+(-?[\d.]+)\s*\)/i.exec(wkt);
  if (!match) return null;
  const lon = Number(match[1]);
  const lat = Number(match[2]);
  return Number.isFinite(lat) && Number.isFinite(lon) ? { lat, lon } : null;
}

/**
 * Finds places of the requested type inside the city's bounding box.
 *
 * Uses the `wikibase:box` geospatial service rather than P131 administrative
 * containment: administrative hierarchies are inconsistent across countries,
 * whereas a bounding box behaves the same everywhere.
 */
export async function discoverViaWikidata(
  resolved: ResolvedKeyword,
  area: GeoArea,
  limit: number,
  /** Aborting it drops the query; the search then goes on without Wikidata. */
  stop?: AbortSignal,
): Promise<RawPlace[]> {
  if (!config.discovery.wikidata) return [];

  // Every requested kind, not just the first: a search for "tourist places,
  // museums, hospitals" used to ask Wikidata for tourist places alone. Each
  // class remembers the first kind that asked for it, so results are labelled.
  // A class listed under several kinds (museum is also a tourist attraction)
  // goes to the most specific one: the kind with the shortest class list.
  const categoryId = resolved.categories[0]?.id;
  const kindOfClass = new Map<string, string>();
  const width = (id: string) => WIKIDATA_CLASSES[id]?.length ?? Infinity;
  for (const category of resolved.categories) {
    for (const qid of WIKIDATA_CLASSES[category.id] ?? []) {
      const current = kindOfClass.get(qid);
      if (!current || width(category.id) < width(current)) kindOfClass.set(qid, category.id);
    }
  }
  const classes = [...kindOfClass.keys()];
  if (classes.length === 0) return [];

  const [south, west, north, east] = area.bbox;
  const values = classes.map((qid) => `wd:${qid}`).join(' ');

  const query = `
SELECT ?item ?itemLabel ?itemDescription ?coord ?class ?typeLabel ?website ?commons WHERE {
  SERVICE wikibase:box {
    ?item wdt:P625 ?coord .
    bd:serviceParam wikibase:cornerSouthWest "Point(${west} ${south})"^^geo:wktLiteral .
    bd:serviceParam wikibase:cornerNorthEast "Point(${east} ${north})"^^geo:wktLiteral .
  }
  VALUES ?class { ${values} }
  ?item wdt:P31/wdt:P279* ?class .
  ?item wdt:P31 ?type .
  OPTIONAL { ?item wdt:P856 ?website }
  OPTIONAL { ?item wdt:P373 ?commons }
  SERVICE wikibase:label { bd:serviceParam wikibase:language "en". }
}
LIMIT ${Math.min(limit * 3, 120)}`.trim();

  try {
    const url = `${SPARQL_ENDPOINT}?${qs({ query, format: 'json' })}`;
    const payload = await fetchJson<{ results?: { bindings?: SparqlBinding[] } }>(url, {
      timeoutMs: 45_000,
      // No retry: a query that ran out of time runs out again. An "all
      // places" query for Karachi took 40 s when it finished at all, and the
      // retry made the search wait 90 s for nothing.
      retries: 0,
      headers: { Accept: 'application/sparql-results+json' },
      signal: stop,
    });

    const places: RawPlace[] = [];
    for (const binding of payload.results?.bindings ?? []) {
      const qid = binding.item?.value?.split('/').pop();
      const name = cleanText(binding.itemLabel?.value, 160);
      const coords = parsePoint(binding.coord?.value);

      // A label that is just the Q-id means Wikidata has no English name.
      if (!qid || !name || !coords || /^Q\d+$/.test(name)) continue;

      const tags: Record<string, string> = { name, wikidata: qid };
      const description = cleanText(binding.itemDescription?.value, 400);
      if (description) tags.description = description;
      const website = binding.website?.value;
      if (website) tags.website = website;
      const commons = cleanText(binding.commons?.value, 200);
      if (commons) tags.wikimedia_commons = `Category:${commons.replace(/^Category:/i, '')}`;

      places.push({
        id: `wikidata/${qid}`,
        // These aren't OSM elements; `node` keeps the shape uniform and the
        // numeric id is only used for filename fallbacks.
        osmType: 'node',
        osmId: Number(qid.slice(1)) || 0,
        name,
        lat: coords.lat,
        lon: coords.lon,
        tags,
        category: kindOfClass.get(binding.class?.value?.split('/').pop() ?? '') ?? categoryId ?? 'custom',
        categoryLabel: cleanText(binding.typeLabel?.value, 80) || resolved.label,
        source: 'wikidata',
      });
    }

    return places;
  } catch {
    // Wikidata's SPARQL endpoint throttles aggressively; never fail the search.
    return [];
  }
}

interface NominatimPlace {
  osm_type?: string;
  osm_id?: number;
  lat: string;
  lon: string;
  name?: string;
  display_name?: string;
  category?: string;
  type?: string;
  extratags?: Record<string, string>;
  address?: Record<string, string>;
}

/** One Nominatim search inside the city's box, as places. */
/**
 * Nominatim's answers in this process, by request URL. A search sends up to
 * thirteen requests at one a second; searching the same city again (or again
 * with a comma, or for one more kind) used to send them all again, and a
 * morning of Karachi searches ended with Nominatim refusing this network.
 */
const nominatimAnswers = new Map<string, NominatimPlace[]>();
const NOMINATIM_ANSWERS_KEPT = 500;

async function nominatimSearch(
  q: string,
  area: GeoArea,
  limit: number,
  kind?: { category: string; requireName: boolean },
): Promise<RawPlace[]> {
  const [south, west, north, east] = area.bbox;
  const url = `${config.nominatimUrl}/search?${qs({
    q,
    format: 'jsonv2',
    limit,
    bounded: 1,
    viewbox: `${west},${north},${east},${south}`,
    extratags: 1,
    addressdetails: 1,
  })}`;

  let results = nominatimAnswers.get(url);
  if (!results) {
    if (nominatimRefusing()) return [];
    try {
      results = await fetchJson<NominatimPlace[]>(url, { timeoutMs: 25_000, retries: 1 });
    } catch (error) {
      noteNominatimError(error);
      throw error;
    }
    nominatimAnswers.set(url, results);
    if (nominatimAnswers.size > NOMINATIM_ANSWERS_KEPT) nominatimAnswers.delete(nominatimAnswers.keys().next().value!);
  }
  const places: RawPlace[] = [];

  for (const entry of Array.isArray(results) ? results : []) {
    const lat = Number(entry.lat);
    const lon = Number(entry.lon);
    // A tag search also returns unnamed places, whose display name is only
    // their street: those are not places anyone can ask for by name.
    const name = cleanText(kind?.requireName ? entry.name : (entry.name ?? entry.display_name?.split(',')[0]), 160);
    if (!name || !Number.isFinite(lat) || !Number.isFinite(lon)) continue;
    if (!entry.osm_id || !['node', 'way', 'relation'].includes(entry.osm_type ?? '')) continue;

    const tags: Record<string, string> = { name, ...(entry.extratags ?? {}) };
    if (entry.category && entry.type) tags[entry.category] = entry.type;
    for (const [key, value] of Object.entries(entry.address ?? {})) {
      if (['road', 'suburb', 'city', 'postcode', 'state'].includes(key)) {
        tags[`addr:${key === 'road' ? 'street' : key}`] = value;
      }
    }

    places.push({
      id: `${entry.osm_type}/${entry.osm_id}`,
      osmType: entry.osm_type as RawPlace['osmType'],
      osmId: entry.osm_id,
      name,
      lat,
      lon,
      tags,
      category: kind?.category ?? 'custom',
      categoryLabel: cleanText(entry.type?.replace(/_/g, ' '), 80) || 'Place',
      source: 'nominatim',
    });
  }

  return places;
}

/**
 * The OSM tags a selector asks for, as Nominatim can search them:
 * `["tourism"="museum"]` is tourism=museum, and `["amenity"~"^(bar|pub)$"]`
 * is amenity=bar and amenity=pub. A bare key (`["historic"]`) or a compound
 * selector has no single tag to search, so gives none.
 */
export function tagPairs(selector: string): Array<[string, string]> {
  const match = /^\["([a-z_:]+)"(?:="([^"]+)"|~"\^\(([^)]+)\)\$")\]$/.exec(selector);
  if (!match) return [];
  const [, key, single, alternatives] = match;
  if (single === undefined && alternatives === undefined) return [];
  const values = single !== undefined ? [single] : alternatives!.split('|');
  return values.map((value) => [key!, value]);
}

/**
 * Tag searches per search. Nominatim allows one request a second, so this is
 * a ceiling on time as much as on load: twelve take about thirteen seconds,
 * which is less than Overpass takes on a good day.
 */
const MAX_TAG_SEARCHES = 12;

/**
 * Which tag searches to run: every kind's main tag first, then every kind's
 * second, so a search for several kinds gives each of them a turn.
 */
export function nominatimTagSearches(resolved: ResolvedKeyword): Array<{ category: string; tag: string }> {
  if (resolved.generic) return [];
  const perKind = resolved.categories.map((category) => (
    category.selectors.flatMap(tagPairs).map(([key, value]) => ({ category: category.id, tag: `[${key}=${value}]` }))
  ));
  const out: Array<{ category: string; tag: string }> = [];
  const seen = new Set<string>();
  for (let round = 0; out.length < MAX_TAG_SEARCHES; round += 1) {
    const turn = perKind.map((searches) => searches[round]).filter((search) => search !== undefined);
    if (turn.length === 0) break;
    for (const search of turn) {
      if (out.length >= MAX_TAG_SEARCHES) break;
      if (seen.has(search.tag)) continue;
      seen.add(search.tag);
      out.push(search);
    }
  }
  return out;
}

/** Nominatim answers at most this many places per search. */
const NOMINATIM_MAX_RESULTS = 50;

/**
 * Nominatim, two ways, inside the city's bounding box.
 *
 * By tag: `[tourism=museum]` lists the city's museums from the same
 * OpenStreetMap data Overpass reads, in about a second. On 3 December 2026
 * overpass-api.de took a minute per query or refused it, and both other
 * mirrors were down, while this found 19 Karachi museums in 1.9 s.
 *
 * By name: the keyword as free text, for places whose tagging does not match
 * the kind but whose name does. The city is not added to it: the search is
 * already bounded to the city's box, and "cafeterias Paris" matched "Paris"
 * in names -- 36 of 40 cafés it returned were named after the city (Le Petit
 * Paris, Paris Villette Café, ...), against none for "cafeterias" alone.
 */
export async function discoverViaNominatim(
  keyword: string,
  area: GeoArea,
  limit: number,
  resolved?: ResolvedKeyword,
): Promise<RawPlace[]> {
  if (!config.discovery.nominatim) return [];

  const places: RawPlace[] = [];
  for (const search of resolved ? nominatimTagSearches(resolved) : []) {
    try {
      places.push(...await nominatimSearch(search.tag, area, NOMINATIM_MAX_RESULTS, {
        category: search.category,
        requireName: true,
      }));
    } catch {
      // One kind not answering leaves the others.
    }
  }

  const safe = escapeOverpassRegex(keyword);
  if (safe) {
    try {
      places.push(...await nominatimSearch(safe, area, Math.min(limit, 40)));
    } catch {
      // Overpass and Wikidata may still have answered.
    }
  }

  return places;
}
