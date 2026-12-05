import { kindOf } from '../lib/kinds.js';
import { config } from '../config.js';
import { cancelSignal, isCancellation } from '../lib/cancel.js';
import { fetchWithPolicy, HttpError } from '../lib/http.js';
import { FILLER_WORDS, GENERIC_WORDS, sameWord, wordsOf } from '../lib/nameMatch.js';
import { cleanText, isMostlyNonLatin } from '../lib/sanitize.js';
import { labelFromTags, type ResolvedKeyword } from '../lib/taxonomy.js';
import type { GeoArea, OsmType, RawPlace } from '../types.js';

interface OverpassElement {
  type: 'node' | 'way' | 'relation';
  id: number;
  lat?: number;
  lon?: number;
  center?: { lat: number; lon: number };
  tags?: Record<string, string>;
}

interface OverpassResponse {
  elements?: OverpassElement[];
  remark?: string;
}

export class OverpassError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OverpassError';
  }
}

/**
 * Build an Overpass QL query. Uses an `area` when Nominatim gave us a relation
 * (accurate city outline) and falls back to the bounding box otherwise.
 *
 * `selectors` are produced by `resolveKeyword`, which whitelists user input —
 * nothing unescaped reaches this string.
 */
/**
 * Collapses selectors that differ only in value into one term per OSM key.
 *
 * Overpass scans the area once per statement, and "all" resolves to 40 of
 * them -- 17 on `amenity` alone. Merging those into one regex per key asks for
 * exactly the same elements in 14 scans instead of 40, which is both quicker
 * for the user and lighter on a public mirror shared with everyone else.
 *
 * Only plain `["key"]`, `["key"="value"]` and `["key"~"^(a|b)$"]` terms are
 * merged. A compound selector such as `["tourism"="museum"]["museum"~"history"]`
 * means something narrower than either half, so it is passed through untouched.
 */
export function mergeSelectors(selectors: string[]): string[] {
  const SIMPLE = /^\["([a-z_:]+)"(?:="([^"]+)"|~"\^\(([^)]+)\)\$")?\]$/;

  const order: string[] = [];
  const byKey = new Map<string, { presence: boolean; values: Set<string> }>();
  const compound: string[] = [];

  for (const selector of selectors) {
    const match = SIMPLE.exec(selector);
    if (!match) {
      compound.push(selector);
      continue;
    }

    const [, key, single, alternatives] = match;
    let entry = byKey.get(key!);
    if (!entry) {
      entry = { presence: false, values: new Set<string>() };
      byKey.set(key!, entry);
      order.push(key!);
    }

    if (single !== undefined) entry.values.add(single);
    else if (alternatives !== undefined) {
      for (const value of alternatives.split('|')) entry.values.add(value);
    } else {
      // `["key"]` matches every value, so it subsumes the rest for that key.
      entry.presence = true;
    }
  }

  const merged = order.map((key) => {
    const entry = byKey.get(key)!;
    if (entry.presence || entry.values.size === 0) return `["${key}"]`;
    const values = [...entry.values];
    return values.length === 1
      ? `["${key}"="${values[0]}"]`
      : `["${key}"~"^(${values.join('|')})$"]`;
  });

  return [...merged, ...compound];
}

export function buildOverpassQuery(
  resolved: ResolvedKeyword,
  area: GeoArea,
  limit: number,
): string {
  const timeoutSeconds = Math.max(25, Math.round(config.overpassTimeoutMs / 1000) - 10);
  const useArea = typeof area.areaId === 'number';

  const scope = useArea ? '(area.searchArea)' : '';
  // Named places only. Unnamed ones are dropped below anyway, and the result
  // limit counts them: for parks in Barcelona, all 150 elements Overpass
  // returned were unnamed playgrounds, so the search got one named park out
  // of hundreds and leaned entirely on Wikidata and Nominatim.
  const statements = mergeSelectors(resolved.selectors)
    .map((selector) => `  nwr${selector}["name"]${scope};`)
    .join('\n');

  // A clipped area keeps its boundary and adds the box, so Overpass only
  // looks at the part of the boundary round the centre.
  const box = `[bbox:${area.bbox[0]},${area.bbox[1]},${area.bbox[2]},${area.bbox[3]}]`;
  const header = useArea
    ? `[out:json][timeout:${timeoutSeconds}]${area.clipped ? box : ''};\narea(id:${area.areaId})->.searchArea;`
    : `[out:json][timeout:${timeoutSeconds}][bbox:${area.bbox[0]},${area.bbox[1]},${area.bbox[2]},${area.bbox[3]}];`;

  // Several kinds: one output per kind, each with its own cap. A single
  // capped output is filled in id order, so one kind (hotels, in a Japan
  // batch) could take the whole pool before the others were reached.
  const kinds = resolved.generic ? [] : resolved.categories;
  if (kinds.length > 1) {
    const perKind = Math.max(25, Math.ceil(limit / kinds.length));
    const blocks = kinds.map((category, index) => {
      const lines = mergeSelectors(category.selectors)
        .map((selector) => `  nwr${selector}["name"]${scope};`)
        .join('\n');
      return `(\n${lines}\n)->.k${index};\n.k${index} out center tags ${perKind};`;
    });
    return `${header}\n${blocks.join('\n')}`;
  }

  return `${header}\n(\n${statements}\n);\nout center tags ${limit};`;
}

/**
 * How long to wait for one mirror before also asking the next.
 *
 * A healthy mirror answers a city query in a few seconds. Waiting the full
 * query timeout before trying another means one sick mirror costs the whole
 * search: overpass.kumi.systems was measured returning 504 after 94 seconds,
 * which the old sequential loop paid twice before moving on.
 */
const HEDGE_DELAY_MS = 6_000;

/**
 * Waits before asking a busy mirror again, in turn, before giving up on it.
 *
 * A busy mirror is not a broken one. On 3 December 2026 overpass-api.de
 * turned a Karachi query away in half a second ("at capacity ... the request
 * queue is full") and answered the same query a minute later, while both
 * other mirrors were down. With no retry, the search went ahead on Wikidata
 * alone: 8 museums instead of 11, Mohatta Palace and Wazir Mansion among the
 * missing.
 */
let busyRetryDelaysMs = [3_000, 6_000, 10_000, 15_000];

/** An answer this quick was a refusal at the door, not a query that ran and failed. */
const QUICK_REFUSAL_MS = 5_000;

/** Test seam -- shortens the waits between asks of a busy mirror. */
export function setBusyRetryDelays(delays: number[]): void {
  busyRetryDelaysMs = delays;
}

/**
 * True when a mirror refused the query at once for want of capacity, as
 * opposed to a gateway timeout minutes long, which is not worth paying twice.
 */
function isBusyRefusal(error: unknown, elapsedMs: number): boolean {
  return error instanceof HttpError
    && [429, 502, 503, 504].includes(error.status)
    && elapsedMs < QUICK_REFUSAL_MS;
}

/** Resolves after `ms`, or as soon as `signal` aborts. */
function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    }
    signal.addEventListener('abort', done);
  });
}

/**
 * The mirror that last answered, tried first next time.
 *
 * Mirrors differ in which extracts they carry -- one returned 0 elements for a
 * query another answered fully -- so remembering the one that worked keeps a
 * batch of 98 cities from re-discovering the same winner 98 times.
 */
let preferredEndpoint: string | undefined;

/**
 * Mirrors that just failed, and when they may be tried again.
 *
 * One mirror was measured answering 504 after 94 seconds. Without this, a
 * 98-city batch pays that 94 seconds once per city for a mirror that is simply
 * down. A sick mirror is set aside for a few minutes instead -- long enough to
 * matter for a batch, short enough that a recovered mirror comes back on its
 * own.
 */
const sickUntil = new Map<string, number>();
const SICK_FOR_MS = 5 * 60_000;

function orderedEndpoints(): string[] {
  const all = config.overpassEndpoints;
  const now = Date.now();
  const healthy = all.filter((endpoint) => (sickUntil.get(endpoint) ?? 0) <= now);
  // If every mirror is in cool-off, something is wrong with the network rather
  // than the mirrors: try them all again rather than failing without asking.
  const usable = healthy.length > 0 ? healthy : [...all];
  if (!preferredEndpoint || !usable.includes(preferredEndpoint)) return usable;
  return [preferredEndpoint, ...usable.filter((endpoint) => endpoint !== preferredEndpoint)];
}

/** Test seam — forgets which mirrors were failing. */
export function resetOverpassHealth(): void {
  sickUntil.clear();
  preferredEndpoint = undefined;
}

/**
 * Asks the mirrors for the same query, staggered, and takes the first real
 * answer.
 *
 * Mirrors are asked one at a time, a further one joining every HEDGE_DELAY_MS
 * until one answers -- so a healthy first mirror still means exactly one
 * request, and a dead one no longer blocks the rest. The losers are aborted as
 * soon as a winner is found.
 *
 * An empty answer does not win. Mirrors carry different extracts, and one was
 * measured returning 200 with zero elements for an area query that another
 * answered with 150 -- racing on speed alone would hand back "no places found"
 * for a city full of them. Empty is kept aside and only used if every mirror
 * agrees the area really is empty.
 */
async function runQuery(query: string, stop?: AbortSignal): Promise<OverpassResponse> {
  stop?.throwIfAborted();
  const endpoints = orderedEndpoints();
  const errors: string[] = [];
  const controllers = endpoints.map(() => new AbortController());

  async function ask(index: number): Promise<OverpassResponse> {
    const signal = controllers[index]!.signal;
    let response: Response;
    for (let attempt = 0; ; attempt += 1) {
      const started = Date.now();
      try {
        response = await fetchWithPolicy(endpoints[index]!, {
          method: 'POST',
          body: new URLSearchParams({ data: query }).toString(),
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            Accept: 'application/json',
          },
          timeoutMs: config.overpassTimeoutMs,
          // No blanket retry: the failure seen in practice is a gateway
          // timeout minutes long, and asking the same sick mirror again just
          // pays it twice. The other mirrors are the retry. Only a refusal at
          // the door is asked again, below.
          retries: 0,
          signal,
        });
        break;
      } catch (error) {
        const delay = busyRetryDelaysMs[attempt];
        if (delay === undefined || signal.aborted || !isBusyRefusal(error, Date.now() - started)) throw error;
        await pause(delay, AbortSignal.any([signal, cancelSignal() ?? new AbortController().signal]));
      }
    }

    const payload = (await response.json()) as OverpassResponse;

    // Overpass reports query/runtime problems in `remark` with HTTP 200.
    if (payload.remark && /error|exceeded|timed out/i.test(payload.remark)) {
      throw new Error(payload.remark);
    }
    return payload;
  }

  return new Promise<OverpassResponse>((resolve, reject) => {
    let next = 0;
    let running = 0;
    let decided = false;
    let hedge: ReturnType<typeof setTimeout> | undefined;
    let emptyAnswer: OverpassResponse | undefined;

    const finish = (fn: () => void) => {
      decided = true;
      if (hedge) clearTimeout(hedge);
      for (const controller of controllers) controller.abort();
      fn();
    };

    // Every mirror has answered or failed. "Nothing here" is believed only
    // when no mirror failed: a regional mirror (overpass.osm.ch holds only
    // Switzerland) answers "nothing" at once for anywhere else, and while the
    // main one was timing out that turned whole batches into 0 places.
    const settle = (): void => {
      if (emptyAnswer && errors.length === 0) finish(() => resolve(emptyAnswer!));
      else {
        finish(() => reject(new OverpassError(
          `No OpenStreetMap server answered. ${errors.join(' | ')}`,
        )));
      }
    };

    const launch = (): void => {
      const index = next;
      next += 1;
      running += 1;

      void ask(index).then(
        (payload) => {
          running -= 1;
          if (decided) return;

          if ((payload.elements ?? []).length === 0) {
            // Hold it, keep asking: another mirror may actually have the data.
            emptyAnswer ??= payload;
            if (next < endpoints.length) launch();
            else if (running === 0) settle();
            return;
          }

          preferredEndpoint = endpoints[index];
          sickUntil.delete(endpoints[index]!);
          finish(() => resolve(payload));
        },
        (error: unknown) => {
          running -= 1;
          if (decided) return;

          // A cancelled search is not a mirror failure; surface it as itself.
          if (isCancellation(error)) {
            finish(() => reject(error));
            return;
          }

          errors.push(
            `${new URL(endpoints[index]!).host}: ${error instanceof Error ? error.message : String(error)}`,
          );
          sickUntil.set(endpoints[index]!, Date.now() + SICK_FOR_MS);
          if (preferredEndpoint === endpoints[index]) preferredEndpoint = undefined;

          if (next < endpoints.length) launch();
          else if (running === 0) settle();
        },
      );

      if (next < endpoints.length) {
        if (hedge) clearTimeout(hedge);
        hedge = setTimeout(() => {
          if (!decided && next < endpoints.length) launch();
        }, HEDGE_DELAY_MS);
      }
    };

    // The caller has stopped waiting: drop every ask, retries included, so a
    // busy mirror is not asked again for an answer nobody will read.
    stop?.addEventListener('abort', () => {
      if (!decided) finish(() => reject(stop.reason));
    }, { once: true });

    launch();
  });
}

/**
 * Picks a display name. English wins whenever the local name is in a script
 * the export cannot carry (CJK, Arabic, Cyrillic…): those names become
 * unreadable folder names, the PDF core fonts cannot draw them, and the
 * write-up model has nothing to anchor on. The local name is always kept in
 * `name:local` so nothing is lost.
 */
function preferredName(tags: Record<string, string>): { name: string; nameEn?: string } {
  const local = cleanText(tags.name, 160);
  const english = cleanText(tags['name:en'], 160)
    || cleanText(tags['official_name:en'], 160);
  const international = cleanText(tags.int_name, 160);
  const operator = cleanText(tags.operator, 160);
  const brand = cleanText(tags.brand, 160);

  const latinAlternative = english || international;
  const name = isMostlyNonLatin(local) && latinAlternative
    ? latinAlternative
    : local || latinAlternative || operator || brand;

  return { name, nameEn: latinAlternative || undefined };
}

function coordsOf(element: OverpassElement): { lat: number; lon: number } | undefined {
  if (typeof element.lat === 'number' && typeof element.lon === 'number') {
    return { lat: element.lat, lon: element.lon };
  }
  if (element.center) return { lat: element.center.lat, lon: element.center.lon };
  return undefined;
}

/** Rough metres between two WGS84 points — good enough for dedupe radii. */
export function distanceMeters(a: { lat: number; lon: number }, b: { lat: number; lon: number }): number {
  const R = 6_371_000;
  const dLat = ((b.lat - a.lat) * Math.PI) / 180;
  const dLon = ((b.lon - a.lon) * Math.PI) / 180;
  const lat1 = (a.lat * Math.PI) / 180;
  const lat2 = (b.lat * Math.PI) / 180;
  const h = Math.sin(dLat / 2) ** 2 + Math.sin(dLon / 2) ** 2 * Math.cos(lat1) * Math.cos(lat2);
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}

/**
 * How richly described a place is. Drives both dedupe (keep the better record)
 * and the pre-LLM candidate ordering, so a place with a Wikipedia article beats
 * one that merely has many address tags.
 */
export function informationScore(place: RawPlace): number {
  const tags = place.tags;
  let score = Object.keys(tags).length;
  if (tags.wikidata) score += 8;
  if (tags.wikipedia) score += 6;
  if (tags.website || tags['contact:website']) score += 4;
  if (tags.phone || tags['contact:phone']) score += 4;
  if (tags.description) score += 3;
  if (tags['addr:street']) score += 2;
  if (place.osmType !== 'node') score += 1; // ways/relations are mapped in detail
  if (isChainBranch(place)) score -= 20;
  return score;
}

/**
 * One branch of a brand, with no Wikidata item of its own. It belongs to the
 * chain rather than the city, and chains map their branches in detail, so
 * it outranked the city's own places: two Starbucks were among the 17 cafés
 * a Paris search showed (4 December 2026). Ranked last, not left out.
 */
export function isChainBranch(place: RawPlace): boolean {
  const tags = place.tags;
  return Boolean(tags.brand || tags['brand:wikidata']) && !tags.wikidata && !tags.wikipedia;
}

/**
 * Values that mark a place as one branch of something, where two entries
 * sharing a name really are two different places a user can visit.
 */
const CHAIN_VALUES = new Set([
  'cafe', 'restaurant', 'fast_food', 'bar', 'pub', 'ice_cream', 'bakery',
  'bank', 'atm', 'pharmacy', 'fuel', 'convenience', 'supermarket',
  'clothes', 'hairdresser', 'car_repair', 'hotel', 'motel', 'guest_house',
  'clinic', 'doctors', 'dentist', 'kindergarten', 'post_office', 'toilets',
  'parking', 'bus_station', 'bicycle_parking',
]);

/**
 * True when repeated names are expected — chains and utilities. Everything
 * else (a wall, a park, a temple, a museum) is treated as a single landmark
 * that OSM may simply have split into pieces.
 */
export function isChainLike(place: RawPlace): boolean {
  const tags = place.tags;
  if (tags.brand || tags['brand:wikidata'] || tags.operator) return true;
  for (const key of ['shop', 'amenity', 'tourism', 'healthcare', 'office']) {
    const value = tags[key];
    if (value && CHAIN_VALUES.has(value)) return true;
  }
  return false;
}

/** A name that only says what kind of place it is: "museum", "Art Gallery". */
export function isGenericName(name: string): boolean {
  const words = wordsOf(name);
  return words.length > 0 && words.every((word) => GENERIC_WORDS.has(word));
}

/**
 * A place mapped under a bare kind word ("museum") takes the title of the
 * English Wikipedia article it is tagged with, when it has one.
 */
function nameFromWikipedia(place: RawPlace): RawPlace {
  if (!isGenericName(place.name)) return place;
  const title = /^en:(.+)$/.exec(place.tags.wikipedia ?? '')?.[1]?.trim();
  if (!title || isGenericName(title)) return place;
  return { ...place, name: title, tags: { ...place.tags, name: title, 'name:osm': place.name } };
}

/** Two records of one place, as one: the richer record wins, the other fills its gaps. */
function mergeRecords(existing: RawPlace, candidate: RawPlace): RawPlace {
  const [base, other] = informationScore(candidate) > informationScore(existing)
    ? [candidate, existing]
    : [existing, candidate];
  const merged: RawPlace = { ...base, tags: { ...other.tags, ...base.tags } };
  // The richer record can carry the poorer name.
  if (isGenericName(base.name) && !isGenericName(other.name)) {
    merged.name = other.name;
    merged.tags.name = other.name;
  }
  // Nominatim's records know no kind; the other source's does.
  if (base.category === 'custom' && other.category !== 'custom') {
    merged.category = other.category;
    merged.categoryLabel = other.categoryLabel;
  }
  return merged;
}

/**
 * Records of one map element are one place, whatever each source calls it.
 * Overpass named a Tartu museum "Eesti Rahva Muuseum" and Nominatim, asked in
 * English, "Estonian National Museum": kept apart by name, the two shared
 * one id, so photos shared out by id left both with none, and a Tartu museum
 * search lost seven museums whenever Overpass answered (4 December 2026).
 */
function mergeById(places: RawPlace[]): RawPlace[] {
  const kept: RawPlace[] = [];
  const byId = new Map<string, number>();
  for (const place of places) {
    const index = byId.get(place.id);
    if (index === undefined) {
      byId.set(place.id, kept.length);
      kept.push(place);
      continue;
    }
    const existing = kept[index]!;
    const merged = mergeRecords(existing, place);
    // The name that lost is kept for matching photos, as for name variants.
    const nameTags = new Set(
      Object.entries(merged.tags)
        .filter(([key]) => key === 'name' || key.startsWith('name:'))
        .map(([, value]) => value.trim().toLowerCase()),
    );
    const other = [existing.name, place.name].find((name) => !nameTags.has(name.trim().toLowerCase()) && name !== merged.name);
    if (other) {
      const alternatives = new Set([
        ...(merged.tags.alt_name ?? '').split(';').map((name) => name.trim()).filter(Boolean),
        other,
      ]);
      merged.tags = { ...merged.tags, alt_name: [...alternatives].join(';') };
    }
    kept[index] = merged;
  }
  return kept;
}

/** How far apart two records of one Wikidata item may sit and still be merged. */
const SAME_ITEM_METERS = 2_000;

/**
 * One Wikidata item is one place, whatever each source calls it. A Karachi
 * museum search listed an OSM node named just "museum" (Q2157417) beside
 * Wikidata's own record of the Pakistan Maritime Museum, the same item.
 * Branches of a chain are left alone: mappers sometimes give every branch
 * the brand's item.
 */
function mergeByWikidata(places: RawPlace[]): RawPlace[] {
  const kept: RawPlace[] = [];
  const byItem = new Map<string, number>();

  for (const place of places) {
    const item = isChainLike(place) ? undefined : place.tags.wikidata?.trim();
    const index = item ? byItem.get(item) : undefined;

    if (index !== undefined && distanceMeters(kept[index]!, place) <= SAME_ITEM_METERS) {
      kept[index] = mergeRecords(kept[index]!, place);
      continue;
    }
    if (item && index === undefined) byItem.set(item, kept.length);
    kept.push(place);
  }

  return kept;
}

/**
 * How far apart two differently named records may sit and still be one place.
 * Measured in Karachi: the pairs below sat 32, 46 and 362 metres apart, the
 * last because Wikidata places the PAF Museum by its gate.
 */
const NAME_VARIANT_METERS = 500;
/** The same, when the shorter name says only what kind of place it is. */
const GENERIC_VARIANT_METERS = 150;

/** A name's words, joining words dropped: "Museum of Pakistan" -> museum, pakistan. */
function nameWords(name: string): string[] {
  return wordsOf(name).filter((word) => !FILLER_WORDS.has(word));
}

/**
 * The words of `name`, with an acronym spelled out when `other` spells it:
 * "PAF Museum" against "Pakistan Air Force Museum" reads as pakistan, air,
 * force, museum.
 */
function spelledOut(name: string, other: string[]): string[] {
  const out: string[] = [];
  for (const token of name.normalize('NFC').split(/[^\p{L}\p{N}]+/u).filter(Boolean)) {
    if (/^\p{Lu}{2,6}$/u.test(token)) {
      const letters = token.toLowerCase();
      const start = other.findIndex((_, index) => (
        index + letters.length <= other.length
        && [...letters].every((letter, offset) => other[index + offset]!.startsWith(letter))
      ));
      if (start >= 0) {
        out.push(...other.slice(start, start + letters.length));
        continue;
      }
    }
    out.push(...nameWords(token));
  }
  return out;
}

/**
 * Whether two records a short walk apart are one place under two names: one
 * name holds every word of the other, acronyms spelled out. A Karachi museum
 * search listed each of these twice, once from OpenStreetMap and once from
 * Wikidata or a second OSM element:
 *   PAF Museum           /  Pakistan Air Force Museum
 *   MagnifiScience Centre  /  TDF MagnifiScience Centre
 *   National Museum      /  National Museum of Pakistan
 * "National History Museum" and "Karachi Zoo Museum", 50 m apart, stay two:
 * neither name holds the other.
 */
function isNameVariant(a: RawPlace, b: RawPlace, meters: number): boolean {
  if (a.category !== b.category && a.category !== 'custom' && b.category !== 'custom') return false;
  // Two Wikidata items are two places, however alike their names.
  const qa = a.tags.wikidata?.trim();
  const qb = b.tags.wikidata?.trim();
  if (qa && qb && qa !== qb) return false;
  // Branches of a chain legitimately share most of a name.
  if (a.tags.brand || b.tags.brand || a.tags['brand:wikidata'] || b.tags['brand:wikidata']) return false;

  const wordsA = spelledOut(a.name, nameWords(b.name));
  const wordsB = spelledOut(b.name, nameWords(a.name));
  const [shorter, longer] = wordsA.length <= wordsB.length ? [wordsA, wordsB] : [wordsB, wordsA];
  if (shorter.length === 0) return false;
  if (!shorter.every((word) => longer.some((candidate) => sameWord(candidate, word)))) return false;

  const generic = shorter.every((word) => GENERIC_WORDS.has(word) || /^\d+$/.test(word));
  return meters <= (generic ? GENERIC_VARIANT_METERS : NAME_VARIANT_METERS);
}

/** One record for a place found under two names; the fuller name leads, the other is kept as alt_name. */
function mergeNameVariants(places: RawPlace[]): RawPlace[] {
  const kept: RawPlace[] = [];
  const latitudeSpan = NAME_VARIANT_METERS / 111_000;

  for (const place of places) {
    const index = kept.findIndex((existing) => {
      if (Math.abs(existing.lat - place.lat) > latitudeSpan || isChainLikeValue(existing) || isChainLikeValue(place)) {
        return false;
      }
      return isNameVariant(existing, place, distanceMeters(existing, place));
    });
    if (index === -1) {
      kept.push(place);
      continue;
    }

    const existing = kept[index]!;
    const merged = mergeRecords(existing, place);
    const names = [existing.name, place.name];
    const fuller = names.reduce((best, name) => (name.length > best.length ? name : best));
    const others = names.filter((name) => name !== fuller);
    const alternatives = new Set([
      ...(merged.tags.alt_name ?? '').split(';').map((name) => name.trim()).filter(Boolean),
      ...others,
    ]);
    merged.name = fuller;
    merged.tags = { ...merged.tags, name: fuller, alt_name: [...alternatives].join(';') };
    kept[index] = merged;
  }

  return kept;
}

/** A branch of something by what it is (a cafe, a bank), whoever runs it. */
function isChainLikeValue(place: RawPlace): boolean {
  return ['shop', 'amenity', 'tourism', 'healthcare', 'office'].some((key) => CHAIN_VALUES.has(place.tags[key] ?? ''));
}

/**
 * OSM holds one real-world place in several ways: as a node *and* a building
 * way, and — for anything long or large — as dozens of separate segments that
 * all carry the same name. A search of Baoding returned the Great Wall of
 * China twenty-five times for exactly that reason.
 *
 * So: entries sharing a name collapse into the richest single record. Distance
 * is only consulted for chain-like places (two branches of the same cafe are
 * genuinely two places); for landmarks, a shared name anywhere in the search
 * area means one destination. `segments` records how many pieces were folded
 * together so the export can say so.
 */
export function dedupePlaces(places: RawPlace[]): RawPlace[] {
  const byName = new Map<string, RawPlace[]>();

  for (const place of mergeByWikidata(mergeById(places).map(nameFromWikipedia))) {
    // Normalising to letters/digits also folds "Great Wall (Jinshanling)"-style
    // punctuation variants onto the same key.
    const key = place.name.toLowerCase().replace(/[^a-z0-9㐀-鿿]+/g, '');
    const bucket = byName.get(key);
    if (bucket) bucket.push(place);
    else byName.set(key, [place]);
  }

  const output: RawPlace[] = [];
  for (const bucket of byName.values()) {
    const kept: RawPlace[] = [];
    const mergedInto = new Map<number, number>();

    for (const candidate of bucket) {
      const chain = isChainLike(candidate);
      const matchIndex = kept.findIndex((existing) => (
        chain || isChainLike(existing)
          ? distanceMeters(existing, candidate) < 250
          : true // same-named landmark: one place, however far the pieces sit
      ));

      if (matchIndex === -1) {
        kept.push(candidate);
        continue;
      }

      mergedInto.set(matchIndex, (mergedInto.get(matchIndex) ?? 1) + 1);
      kept[matchIndex] = mergeRecords(kept[matchIndex]!, candidate);
    }

    kept.forEach((place, index) => {
      const count = mergedInto.get(index);
      if (count && count > 1) place.tags['x:segments'] = String(count);
    });

    output.push(...kept);
  }

  return mergeNameVariants(output);
}

export interface OverpassSearchResult {
  places: RawPlace[];
  rawCount: number;
  query: string;
}

export async function searchOverpass(
  resolved: ResolvedKeyword,
  area: GeoArea,
  limit: number,
  /** Aborting it stops every mirror ask; the search rejects with its reason. */
  stop?: AbortSignal,
): Promise<OverpassSearchResult> {
  // Over-fetch: most elements are unnamed and get dropped below, and same-named
  // segments then collapse, so the raw pull must be far larger than the target.
  // The 3000 ceiling is Overpass politeness, not a product decision.
  const fetchLimit = Math.min(3000, Math.max(limit * 6, 150));
  const query = buildOverpassQuery(resolved, area, fetchLimit);
  const payload = await runQuery(query, stop);
  const elements = payload.elements ?? [];

  const places: RawPlace[] = [];
  // With one output per kind, a place of two kinds arrives twice.
  const seen = new Set<string>();
  for (const element of elements) {
    const key = `${element.type}/${element.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const tags = element.tags ?? {};
    const coords = coordsOf(element);
    if (!coords) continue;

    const { name } = preferredName(tags);
    if (!name) continue; // anonymous geometry is useless to an end user

    const categoryLabel = labelFromTags(tags, resolved.label);

    // Keep the original script name when English has been promoted, so the
    // PDF and the write-up sources can still cite it.
    const localName = cleanText(tags.name, 160);
    const enrichedTags = localName && localName !== name
      ? { ...tags, 'name:local': localName }
      : tags;

    places.push({
      id: `${element.type}/${element.id}`,
      osmType: element.type as OsmType,
      osmId: element.id,
      name,
      lat: coords.lat,
      lon: coords.lon,
      tags: enrichedTags,
      // The kind this place actually is, so a search for several kinds can
      // give each its share (lib/kinds.ts).
      category: kindOf(tags, resolved.categories) ?? resolved.categories[0]?.id ?? 'custom',
      categoryLabel,
      source: 'overpass',
    });
  }

  const deduped = dedupePlaces(places).sort(
    (a, b) => informationScore(b) - informationScore(a),
  );

  return { places: deduped, rawCount: elements.length, query };
}
