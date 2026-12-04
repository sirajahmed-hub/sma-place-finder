import { randomUUID } from 'node:crypto';import { findTourismSource, tourismSourceByName, type TourismSource } from '../data/tourismSources.js';
import { findCountryReference, type CountryReference } from '../data/countryReferences.js';
import { config } from '../config.js';
import { isMostlyNonLatin } from '../lib/sanitize.js';
import { interleaveByKind } from '../lib/kinds.js';
import { resolveKeyword } from '../lib/taxonomy.js';
import { buildTravelLinks } from '../lib/travelLinks.js';
import { cacheKeyFor, getStore } from './cache.js';
import { discoverViaNominatim, discoverViaWikidata } from './discovery.js';
import { geocodeCity, isWithinArea } from './geocode.js';
import { runGoogleSearch } from './googleSearch.js';
import { fetchImagesForPlaces, selectIllustrated, isCommonsUnreachable, isCommonsViaGateway } from './images.js';
import { enrichPlaces, type EnrichedPlace } from './llm.js';
import { dedupePlaces, informationScore, OverpassError, searchOverpass, type OverpassSearchResult } from './overpass.js';
import { setStage, type SearchProgress } from './progress.js';
import { semanticDedupe } from './semanticDedupe.js';
import { applyEnglishNames } from './translate.js';
import type { Place, PlaceImage, RawPlace, SearchQuery, SearchResult, SourceLink } from '../types.js';

function wikipediaUrl(tag: string | undefined): string | undefined {
  if (!tag) return undefined;
  const match = /^([a-z-]{2,12}):(.+)$/i.exec(tag.trim());
  const lang = match ? match[1]!.toLowerCase() : 'en';
  const title = match ? match[2]! : tag.trim();
  return `https://${lang}.wikipedia.org/wiki/${encodeURIComponent(title.replace(/ /g, '_'))}`;
}

function wikidataUrl(tag: string | undefined): string | undefined {
  if (!tag || !/^Q\d+$/.test(tag.trim())) return undefined;
  return `https://www.wikidata.org/wiki/${tag.trim()}`;
}

export function googleMapsUrl(place: Pick<RawPlace, 'name' | 'lat' | 'lon'>): string {
  const query = encodeURIComponent(`${place.name} ${place.lat},${place.lon}`);
  return `https://www.google.com/maps/search/?api=1&query=${query}`;
}

export interface RunSearchOptions {
  /** Bypass the cache and re-query the upstream APIs. */
  refresh?: boolean;
  /** Receives stage updates so a long search can show live progress. */
  progress?: SearchProgress;
  /**
   * Abandons the search at the next stage boundary. A whole-city search
   * runs for minutes, so a batch cancel has to be able to interrupt it.
   */
  signal?: AbortSignal;
  /**
   * Places to leave out because they were exported already -- by a batch,
   * for an earlier region or run. Applied as soon as places are found, so no
   * time goes on naming, checking or photographing them, and the places
   * found next fill the limit instead. Searches that pass this are neither
   * read from nor saved to the cache, since what they leave out changes.
   */
  exclude?: (place: RawPlace) => boolean;
}

/**
 * Full pipeline: geocode -> Overpass -> LLM filter/clean -> imagery.
 *
 * Filtering runs *before* image lookup so we never spend requests on entries
 * that are about to be discarded.
 */
/**
 * Places looked up for photos per place reported, when photos are mandatory.
 * Enough spare that a city where many places have no HD photo still fills
 * the requested count, without imaging the whole candidate list.
 */
const IMAGE_LOOKUP_OVERSAMPLE = 2;

/** Passes over the candidate pool before a search settles for fewer than its limit. */
const MAX_SEARCH_ROUNDS = 3;

/** Services every OSM search queries, whatever it finds. */
const DISCOVERY_SOURCES: SourceLink[] = [
  { label: 'OpenStreetMap Overpass', url: 'https://overpass-api.de/', kind: 'discovery' },
  { label: 'Wikidata SPARQL', url: 'https://query.wikidata.org/sparql', kind: 'discovery' },
  { label: 'Nominatim Geocoding', url: 'https://nominatim.openstreetmap.org/', kind: 'discovery' },
];

/** Where imagery can come from, keyed by the tag each image carries. */
const IMAGE_SOURCES: Record<string, { label: string; url: string }> = {
  wikidata: { label: 'Wikimedia Commons (Wikidata)', url: 'https://www.wikidata.org/' },
  wikipedia: { label: 'Wikipedia', url: 'https://www.wikipedia.org/' },
  commons: { label: 'Wikimedia Commons', url: 'https://commons.wikimedia.org/' },
  'commons-category': { label: 'Wikimedia Commons', url: 'https://commons.wikimedia.org/' },
  'commons-geo': { label: 'Wikimedia Commons (Geo)', url: 'https://commons.wikimedia.org/' },
  'wikipedia-article': { label: 'Wikipedia Articles', url: 'https://www.wikipedia.org/' },
  flickr: { label: 'Flickr (CC-licensed)', url: 'https://www.flickr.com/' },
  europeana: { label: 'Europeana', url: 'https://www.europeana.eu/' },
  openverse: { label: 'Openverse', url: 'https://openverse.org/' },
  unsplash: { label: 'Unsplash', url: 'https://unsplash.com/' },
  brave: { label: 'Brave Image Search (licence unknown)', url: 'https://search.brave.com/images' },
  google: { label: 'Google Places', url: 'https://maps.google.com/' },
};

/**
 * Everything this install can draw on, for the form to show up front.
 *
 * A finished search reports what it actually used; this is the menu.
 */
export function sourceCatalogue(country?: string): SourceLink[] {
  const seen = new Set<string>();
  const out: SourceLink[] = [];

  // The country's own tourism site, once the form knows which country. It is
  // listed first because it is the most specific source in the list.
  const tourism = tourismSourceByName(country);
  if (tourism) {
    seen.add(tourism.url.toLowerCase());
    out.push({ label: `${tourism.organisation} (official)`, url: tourism.url, kind: 'extra' });
  }
  for (const link of countryLinks(findCountryReference(undefined, country))) {
    if (seen.has(link.url.toLowerCase())) continue;
    seen.add(link.url.toLowerCase());
    out.push(link);
  }

  for (const source of DISCOVERY_SOURCES) {
    seen.add(source.url.toLowerCase());
    out.push(source);
  }

  for (const [key, info] of Object.entries(IMAGE_SOURCES)) {
    // Google imagery only exists in the Google edition.
    if (key === 'google' && config.placeSource === 'osm') continue;
    // Web image search is only a source when the operator has enabled it.
    if (key === 'brave' && !config.images.braveApiKey) continue;
    if (seen.has(info.url.toLowerCase())) continue;
    seen.add(info.url.toLowerCase());
    out.push({ label: info.label, url: info.url, kind: 'image' });
  }

  return out;
}

/**
 * The country's pages from the sources sheet. Wikivoyage and Wikipedia are
 * read for the write-ups (services/countryPages.ts); the Commons category is
 * a link to browse, since a whole country's photos are not photos of a place.
 */
function countryLinks(reference: CountryReference | undefined): SourceLink[] {
  if (!reference || !config.content.countryPages) return [];
  const out: SourceLink[] = [];
  if (reference.wikivoyage) {
    out.push({ label: `Wikivoyage — ${reference.country} guide`, url: reference.wikivoyage, kind: 'reference' });
  }
  if (reference.wikipedia) {
    out.push({ label: `Wikipedia — ${reference.country}`, url: reference.wikipedia, kind: 'reference' });
  }
  if (reference.commons) {
    out.push({ label: `Wikimedia Commons — ${reference.country} (to browse)`, url: reference.commons, kind: 'reference' });
  }
  return out;
}

type Settled<T> = { ok: true; result: T } | { ok: false; error: unknown };

/**
 * Waits for `promise` until the clock reaches `at` (epoch ms), then gives up
 * on it: resolves to the value, or to null when time ran out first. An
 * already-settled promise wins even when the time has passed.
 */
export async function beforeDeadline<T>(promise: Promise<T>, at: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), Math.max(0, at - Date.now())); });
  try {
    return await Promise.race([promise, late]);
  } finally {
    clearTimeout(timer);
  }
}

/** Collect unique sources used during the search. */
function collectSources(
  places: Place[],
  includeImages: boolean,
  extraSources?: string | string[],
  tourism?: TourismSource,
  reference?: CountryReference,
): SourceLink[] {
  const seen = new Set<string>();
  const sources: SourceLink[] = [];

  function add(label: string, url: string, kind: SourceLink['kind']): void {
    const key = url.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    sources.push({ label, url, kind });
  }

  // The country's official tourism site, read for the write-ups and, when the
  // open sources fell short, for photos. Those are the site's own, so say so.
  if (tourism) {
    const photos = includeImages && places.some((place) => place.images.some((image) => image.source === 'tourism'));
    add(`${tourism.organisation} (official${photos ? '; its photos are all rights reserved' : ''})`, tourism.url, 'extra');
  }

  for (const link of countryLinks(reference)) add(link.label, link.url, link.kind);

  // Discovery sources — every search hits all three.
  for (const source of DISCOVERY_SOURCES) add(source.label, source.url, source.kind);

  // Image sources
  if (includeImages) {
    const imageSources = new Set<string>();
    for (const place of places) {
      for (const image of place.images) {
        imageSources.add(image.source);
      }
    }
    const IMAGE_SOURCE_MAP = IMAGE_SOURCES;
    for (const source of imageSources) {
      const info = IMAGE_SOURCE_MAP[source];
      if (info) add(info.label, info.url, 'image');
    }

    // Add Wikipedia article source pages from place images
    for (const place of places) {
      for (const image of place.images) {
        if (image.sourcePage) {
          add(
            image.title ?? `${image.source} image`,
            image.sourcePage,
            'image',
          );
        }
      }
    }
  }

  // Reference sources (Wikipedia articles for places)
  for (const place of places) {
    if (place.wikipediaUrl) {
      add(`Wikipedia — ${place.name}`, place.wikipediaUrl, 'reference');
    }
    if (place.osmUrl) {
      add(`OpenStreetMap — ${place.name}`, place.osmUrl, 'reference');
    }
  }

  // Extra user-provided sources
  if (extraSources) {
    const urls = Array.isArray(extraSources)
      ? extraSources
      : extraSources.split(/[,\n]+/).map((s) => s.trim()).filter(Boolean);
    for (const url of urls) {
      try {
        const parsed = new URL(url);
        add(parsed.hostname, url, 'extra');
      } catch {
        // Invalid URL — skip
      }
    }
  }

  return sources;
}

export async function runSearch(query: SearchQuery, options: RunSearchOptions = {}): Promise<SearchResult> {
  const startedAt = Date.now();
  const warnings: string[] = [];

  const keyword = query.keyword.trim();
  const city = query.city.trim();
  const country = query.country.trim();
  // No limit given means "everything this city has", not a sample of 20.
  const limit = Math.min(Math.max(query.limit ?? config.maxResults, 1), config.maxResults);
  const useLlm = query.useLlm !== false;
  const includeImages = query.includeImages !== false;
  const source: 'osm' | 'google' = query.source === 'google' ? 'google' : 'osm';

  const store = await getStore();
  const cacheKey = cacheKeyFor(keyword, city, country, limit, useLlm, source)
    + (query.extraSources?.trim() ? `|${query.extraSources.trim()}` : '');

  if (!options.refresh && !options.exclude) {
    const cached = await store.get(cacheKey).catch(() => null);
    if (cached) return cached;
  }

  // The Google engine is a self-contained pipeline; only caching is shared.
  if (source === 'google') {
    const result = await runGoogleSearch({ keyword, city, country, limit, includeImages });
    await store.save(cacheKey, result).catch((error: unknown) => {
      console.warn('[search] failed to cache result:', error instanceof Error ? error.message : error);
    });
    return result;
  }

  const resolved = resolveKeyword(keyword);
  if (resolved.generic) {
    warnings.push(
      `"${keyword}" is not a known category, so OpenStreetMap tags and names were matched directly. `
        + 'Results may be broader than expected.',
    );
  }

  options.signal?.throwIfAborted();
  setStage(options.progress, 'geocoding', { message: `Locating ${city}, ${country}` });
  const area = await geocodeCity(city, country);

  // Overpass is the primary source; Wikidata and Nominatim run alongside it to
  // catch landmarks that are notable but thinly mapped in OSM.
  options.signal?.throwIfAborted();
  setStage(options.progress, 'discovering');
  const discoveryStarted = Date.now();
  // Wikidata and Nominatim are asked for the bounding box, which takes in the
  // neighbours of an irregular area; Overpass already kept to the boundary.
  const inArea = (place: RawPlace) => isWithinArea(area, place);
  const stopOverpass = new AbortController();
  const stopWikidata = new AbortController();
  const settled: { overpass?: Settled<OverpassSearchResult>; wikidata?: RawPlace[] } = {};
  const overpassAnswer = searchOverpass(resolved, area, limit, stopOverpass.signal).then(
    (result) => (settled.overpass = { ok: true, result }),
    (error: unknown) => (settled.overpass = { ok: false, error }),
  );
  const wikidataAnswer = discoverViaWikidata(resolved, area, limit, stopWikidata.signal)
    .catch(() => [] as RawPlace[])
    .then((places) => (settled.wikidata = places));
  const nominatimFound = await discoverViaNominatim(keyword, area, limit, resolved).catch(() => [] as RawPlace[]);
  const nominatimPlaces = nominatimFound.filter(inArea);

  // Overpass and Wikidata each get until the deadline. Past it, the search
  // stops waiting as soon as any source has places: one source that never
  // answers no longer holds up the rest (Overpass took 55-90 s, and Wikidata
  // timed out after 45 s on an "all places" query). With nothing found yet,
  // it waits on, since a slow source may be all there is.
  const foundSomething = () =>
    nominatimPlaces.length > 0
    || (settled.wikidata ?? []).some(inArea)
    || (settled.overpass?.ok === true && settled.overpass.result.places.length > 0);
  await beforeDeadline(Promise.all([overpassAnswer, wikidataAnswer]), discoveryStarted + config.discoveryWaitMs);
  while (!foundSomething()) {
    const pending = [
      ...(settled.overpass ? [] : [overpassAnswer]),
      ...(settled.wikidata ? [] : [wikidataAnswer]),
    ];
    if (pending.length === 0) break;
    await Promise.race(pending);
  }
  const waitSeconds = Math.round(config.discoveryWaitMs / 1000);
  if (!settled.overpass) {
    stopOverpass.abort(new OverpassError(`the OpenStreetMap server did not answer within ${waitSeconds} s`));
  }
  if (!settled.wikidata) {
    stopWikidata.abort();
    warnings.push(`Wikidata did not answer within ${waitSeconds} s, so the search went on without it.`);
  }
  const [overpassOutcome, wikidataFound] = await Promise.all([overpassAnswer, wikidataAnswer]);
  const wikidataPlaces = wikidataFound.filter(inArea);
  // Counted by id: Wikidata answers once per type a place has.
  const outsideArea = new Set(
    [...wikidataFound, ...nominatimFound].filter((place) => !isWithinArea(area, place)).map((place) => place.id),
  ).size;
  if (outsideArea > 0) {
    warnings.push(`${outsideArea} place(s) from Wikidata/Nominatim lie outside ${area.city} and were left out.`);
  }

  // OpenStreetMap not answering is not the same as the city having nothing.
  // With places from Wikidata or Nominatim the search carries on and says so;
  // with none it fails, so a batch marks the city failed (and retryable)
  // instead of "done, 0 places".
  if (!overpassOutcome.ok) {
    options.signal?.throwIfAborted();
    if (wikidataPlaces.length + nominatimPlaces.length === 0) throw overpassOutcome.error;
    const reason = overpassOutcome.error instanceof Error ? overpassOutcome.error.message : String(overpassOutcome.error);
    warnings.push(`OpenStreetMap's Overpass server did not answer, so places came from Nominatim (the same OpenStreetMap data, searched by tag) and Wikidata. (${reason})`);
  }
  if (area.clipped) {
    warnings.push(`${area.city}'s boundary is far larger than the city, so the search covered about 80 km round its centre.`);
  }

  const { places: overpassPlaces, rawCount } = overpassOutcome.ok
    ? overpassOutcome.result
    : { places: [] as RawPlace[], rawCount: 0 };

  // dedupePlaces merges by name + 250 m proximity, so a place present in both
  // OSM and Wikidata collapses into one richer record. Rank by informationScore
  // (not raw tag count) so a place with a Wikipedia article outranks one that
  // merely carries a lot of address tags.
  const found = dedupePlaces([...overpassPlaces, ...wikidataPlaces, ...nominatimPlaces]).sort(
    (a, b) => informationScore(b) - informationScore(a),
  );

  // Already exported: dropped before anything is spent on them.
  const exclude = options.exclude;
  const rawPlaces = exclude ? found.filter((place) => !exclude(place)) : found;
  let alreadyExported = found.length - rawPlaces.length;

  const extraFound = rawPlaces.length - overpassPlaces.length;
  if (extraFound > 0 && overpassOutcome.ok) {
    warnings.push(
      `${extraFound} additional place(s) came from Wikidata/Nominatim rather than Overpass.`,
    );
  }

  if (rawPlaces.length === 0) {
    warnings.push(`No named "${keyword}" entries exist in OpenStreetMap for ${area.city}.`);
  }

  // The requested kinds take turns, so "museums, parks, hotels" is not twelve
  // hotels because hotels carry the most tags (lib/kinds.ts).
  const kindIds = resolved.categories.map((category) => category.id);
  const pool = interleaveByKind(rawPlaces, kindIds);
  // A place without an HD photo is not worth exporting, so it is left out --
  // unless the operator turned photos off, when there is nothing to require.
  const requireImages = includeImages && config.requireImages;

  // Work through the pool in rounds until the limit is met. One pass used to
  // take 1.8x the limit and stop, so once the relevance check and the photo
  // rule had dropped some, a city asked for 17 places came back with 9.
  const reported: RawPlace[] = [];
  const reportedIds = new Set<string>();
  const reportedNames = new Set<string>();
  const enrichedById = new Map<string, EnrichedPlace>();
  const imagesByPlace = new Map<string, PlaceImage[]>();
  const roundWarnings = new Set<string>();
  /** Relevant places from an earlier round whose photos were not looked up yet. */
  let carried: RawPlace[] = [];
  let llmUsed = false;
  let withoutImages = 0;
  let offset = 0;
  let rounds = 0;

  while (reported.length < limit && rounds < MAX_SEARCH_ROUNDS && (offset < pool.length || carried.length > 0)) {
    rounds += 1;
    const missing = limit - reported.length;

    // Send more candidates than needed so the filter has something to reject.
    const take = Math.max(0, Math.ceil(missing * (rounds === 1 ? 1.8 : 2.5)) - carried.length);
    const candidates = pool.slice(offset, offset + take);
    offset += candidates.length;

    let named: RawPlace[] = [];
    if (candidates.length > 0) {
      // Give non-Latin names an English form before anything downstream uses them:
      // the LLM filter, the image queries and the PDF all read `place.name`.
      options.signal?.throwIfAborted();
      setStage(options.progress, 'naming', { total: candidates.length });
      const naming = await applyEnglishNames(candidates).catch(() => ({ translated: 0, note: undefined }));
      if (naming.note) roundWarnings.add(naming.note);

      // Translation can make two differently-spelled originals collide on one
      // English name, so collapse again now that the final names are known.
      const exact = naming.translated > 0 ? dedupePlaces(candidates) : candidates;

      // Then the semantic pass, which catches what string equality cannot:
      // transposed characters, translated-vs-transliterated pairs, added articles.
      const semantic = await semanticDedupe(exact).catch(() => ({ places: exact, merged: 0, note: undefined }));
      if (semantic.note) roundWarnings.add(semantic.note);
      // Checked again under the English names, which can match an earlier
      // export that the original-script names did not -- or a place an earlier
      // round already took.
      const fresh = semantic.places.filter((place) => !reportedNames.has(place.name.trim().toLowerCase()));
      named = exclude ? fresh.filter((place) => !exclude(place)) : fresh;
      alreadyExported += fresh.length - named.length;
    }

    let relevant: RawPlace[] = [];
    if (named.length > 0) {
      options.signal?.throwIfAborted();
      setStage(options.progress, 'filtering', {
        total: named.length,
        message: `Checking ${named.length} places are relevant`,
      });
      const enrichment = await enrichPlaces(named, {
        keyword,
        city: area.city,
        country: area.country,
        useLlm,
        onBatch: (done, total) => {
          setStage(options.progress, 'filtering', {
            done: Math.min(done, total),
            total,
            message: `Checking ${Math.min(done, total)} of ${total} places are relevant`,
          });
        },
      });
      llmUsed ||= enrichment.llmUsed;
      for (const warning of enrichment.warnings) roundWarnings.add(warning);
      for (const entry of enrichment.places) enrichedById.set(entry.placeId, entry);
      relevant = named.filter((place) => enrichedById.get(place.id)?.keep !== false);
    }

    // Best first within each kind, the kinds still taking turns.
    const quality = (place: RawPlace) => enrichedById.get(place.id)?.qualityScore ?? 0;
    const ranked = interleaveByKind(
      [...carried, ...relevant].sort((a, b) => quality(b) - quality(a)),
      kindIds,
    );
    // When a photo is mandatory some of these will be dropped, so look up
    // more than are missing and keep the first that have one.
    const lookUp = requireImages ? missing * IMAGE_LOOKUP_OVERSAMPLE : missing;
    const kept = ranked.slice(0, lookUp);
    carried = ranked.slice(lookUp);

    if (includeImages && kept.length > 0) {
      options.signal?.throwIfAborted();
      setStage(options.progress, 'imagery', {
        total: kept.length,
        message: `Finding photographs for ${kept.length} places`,
      });
      try {
        const found = await fetchImagesForPlaces(kept, {
          city: area.city,
          // "Karachi", not the geocoder's "Karachi Division": photo searches need every word.
          searchCity: city,
          country: area.country,
          countryCode: area.countryCode,
          perPlace: config.imagesPerPlace,
        });
        for (const [id, images] of found) imagesByPlace.set(id, images);
      } catch (error) {
        roundWarnings.add(`Image lookup failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }

    let chosen = kept.slice(0, missing);
    if (requireImages) {
      const { kept: illustrated, withoutImages: dropped } = selectIllustrated(kept, imagesByPlace, missing);
      chosen = illustrated;
      withoutImages += dropped;
    }
    for (const place of chosen) {
      if (reportedIds.has(place.id)) continue;
      reported.push(place);
      reportedIds.add(place.id);
      reportedNames.add(place.name.trim().toLowerCase());
    }
  }

  warnings.push(...roundWarnings);
  if (alreadyExported > 0) {
    warnings.push(`${alreadyExported} place(s) were already exported earlier and were skipped.`);
  }
  if (includeImages && isCommonsUnreachable()) {
    warnings.push(
      'Wikimedia Commons could not be reached, directly or through the Wikimedia API '
        + 'gateway, so its photos were skipped (Wikipedia and Openverse still worked).',
    );
  } else if (includeImages && isCommonsViaGateway()) {
    warnings.push(
      'commons.wikimedia.org is blocked on this network, so Commons photos were fetched '
        + 'through the Wikimedia API gateway instead. Results are complete but slower.',
    );
  }
  if (withoutImages > 0) {
    warnings.push(
      `${withoutImages} place(s) had no HD photo (${config.minImageWidth}px or larger) and were left out.`,
    );
  }
  if (reported.length < limit && rawPlaces.length > 0) {
    warnings.push(
      `Found ${reported.length} of the ${limit} asked for: ${area.city} had no more ${resolved.label.toLowerCase()} `
        + `that passed the relevance check and had an HD photo (${rawPlaces.length} candidates checked over ${rounds} round(s)).`,
    );
  }

  const places: Place[] = reported.map((place) => {
    const enriched = enrichedById.get(place.id);
    // The cleaner sees the raw OSM tags, so it happily echoes the original
    // script name back. Never let that undo a resolved English name.
    const enrichedName = enriched?.name && !(isMostlyNonLatin(enriched.name) && !isMostlyNonLatin(place.name))
      ? enriched.name
      : '';
    return {
      ...place,
      name: enrichedName || place.name,
      summary: enriched?.summary ?? '',
      contact: enriched?.contact ?? {},
      qualityScore: enriched?.qualityScore ?? 50,
      llmProcessed: enriched?.llmProcessed ?? false,
      images: imagesByPlace.get(place.id) ?? [],
      travelLinks: buildTravelLinks({
        name: enriched?.name || place.name,
        city: area.city,
        country: area.country,
        countryCode: area.countryCode,
      }),
      wikipediaUrl: wikipediaUrl(place.tags.wikipedia),
      wikidataUrl: wikidataUrl(place.tags.wikidata),
      googleMapsUrl: googleMapsUrl(place),
      osmUrl: `https://www.openstreetmap.org/${place.osmType}/${place.osmId}`,
    };
  });

  const sources = collectSources(
    places,
    includeImages,
    query.extraSources,
    config.crawl.tourismSources ? findTourismSource(area.countryCode, area.country) : undefined,
    findCountryReference(area.countryCode, area.country),
  );

  const result: SearchResult = {
    searchId: randomUUID(),
    query: { keyword, city, country, limit, useLlm, includeImages },
    area,
    places,
    stats: {
      overpassMatches: rawCount,
      afterDedupe: rawPlaces.length,
      afterFilter: places.length,
      withImages: places.filter((place) => place.images.length > 0).length,
      llmUsed,
      llmModel: llmUsed ? config.llm.model : undefined,
      elapsedMs: Date.now() - startedAt,
      warnings,
      ...(exclude ? { alreadyExported } : {}),
    },
    sources,
    cachedAt: new Date().toISOString(),
  };

  // A result with places left out is not the answer to this query for anyone
  // else, so it is not cached.
  if (!exclude) {
    await store.save(cacheKey, result).catch((error: unknown) => {
      console.warn('[search] failed to cache result:', error instanceof Error ? error.message : error);
    });
  }

  setStage(options.progress, 'done', {
    message: `Found ${result.places.length} places`,
    done: result.places.length,
    total: result.places.length,
  });
  return result;
}
