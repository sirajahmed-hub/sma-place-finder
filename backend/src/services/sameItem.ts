import { chunk } from '../lib/concurrency.js';
import { fetchJson, qs } from '../lib/http.js';
import { isVagueName } from '../lib/nameMatch.js';
import type { RawPlace } from '../types.js';
import { distanceMeters, isChainLike } from './overpass.js';

/**
 * Gives a record the Wikidata item of a nearby record when the two are one
 * place under two names, so the merge by item (dedupePlaces) folds them
 * together. Names alone cannot tell: on 4 December 2026 a Baoding search
 * listed the Ancient Lotus Garden from OpenStreetMap and the Ancient Lotus
 * Pool from Wikidata, 14 m apart, and a Tokyo search listed Tokyo Summer Land
 * and 東京サマーランド, 138 m apart. The links used are explicit ones:
 *
 *  1. The record's `wikipedia` tag names an article of that item (the OSM
 *     garden is tagged zh:古莲花池, the article of item Q10913544).
 *  2. One of the record's names is one of the item's labels or aliases, in
 *     any language (東京サマーランド is the Japanese label of Q5368597).
 *
 * Only an item a record already in the results carries is ever given, so a
 * tag pointing at a parent article or a person changes nothing.
 */

/** How far a record may sit from the item's record and still be compared with it. */
const LINK_METERS = 500;

const CJK = /[぀-ヿ㐀-鿿가-힯]/u;

/**
 * Too little of a name to show that two records 500 m apart are one place.
 * A Chinese or Japanese name says it in three or four characters: Baoding's
 * 清河道署 is the Qinghe Circuit Bureau, but isVagueName, made for photo
 * searches, wants five, so the two stayed apart. Two characters ("公园",
 * "生誕") still prove nothing.
 */
export function tooVagueToCompare(name: string): boolean {
  const trimmed = name.trim();
  if (CJK.test(trimmed)) return [...trimmed.normalize('NFC').replace(/\s+/g, '')].length <= 2;
  return isVagueName(trimmed);
}

/** Items whose names are asked for at once: the most Wikidata takes in one request. */
const ITEMS_PER_LOOKUP = 50;

const WIKIDATA_API = 'https://www.wikidata.org/w/api.php';

export interface ItemLookups {
  /** The Wikidata item of each article title, for one Wikipedia language. */
  articleItems(lang: string, titles: string[]): Promise<Map<string, string>>;
  /** Every label and alias of each item, in every language. */
  itemNames(qids: string[]): Promise<Map<string, string[]>>;
}

/** The article a `wikipedia` tag names: "zh:古莲花池" is zh, 古莲花池. Category pages are not a place's own. */
export function articleOf(tag: string | undefined): { lang: string; title: string } | undefined {
  const match = /^([a-z][a-z-]{1,11}):(.+)$/i.exec(tag?.trim() ?? '');
  if (!match) return undefined;
  const title = match[2]!.trim();
  if (!title || /^(category|file|image|template|portal|wikipedia|help|user|special|draft)\s*:/i.test(title)) return undefined;
  return { lang: match[1]!.toLowerCase(), title };
}

/** A name compared without case, spaces or punctuation, so "Tokyo Summerland" is "Tokyo Summer Land". */
export function nameKey(name: string): string {
  return name.normalize('NFKC').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');
}

/** Every name a record carries: name, name:xx, alt_name and the like. */
function namesOf(place: RawPlace): string[] {
  const names = [place.name];
  for (const [key, value] of Object.entries(place.tags)) {
    if (key === 'name' || key.startsWith('name:') || ['alt_name', 'official_name', 'int_name', 'old_name', 'short_name'].includes(key)) {
      names.push(...value.split(';'));
    }
  }
  return [...new Set(names.map((name) => name.trim()).filter(Boolean))];
}

function qidOf(place: RawPlace): string | undefined {
  const qid = place.tags.wikidata?.trim();
  return qid && /^Q\d+$/.test(qid) ? qid : undefined;
}

export async function linkToWikidataItems(
  places: RawPlace[],
  lookups: ItemLookups = wikimediaLookups,
): Promise<RawPlace[]> {
  const items = places.filter((place) => qidOf(place) && !isChainLike(place));
  if (items.length === 0) return places;

  // Records with no item that sit near one that has an item.
  const nearby = new Map<RawPlace, RawPlace[]>();
  for (const place of places) {
    if (qidOf(place) || isChainLike(place)) continue;
    const near = items.filter((item) => distanceMeters(item, place) <= LINK_METERS);
    if (near.length > 0) nearby.set(place, near);
  }
  if (nearby.size === 0) return places;

  const linked = new Map<RawPlace, string>();
  const nearQids = (place: RawPlace) => new Set(nearby.get(place)!.map((item) => qidOf(item)!));

  // 1. The item of the article the record is tagged with.
  const byLang = new Map<string, Map<string, RawPlace[]>>();
  for (const place of nearby.keys()) {
    const article = articleOf(place.tags.wikipedia);
    if (!article) continue;
    const titles = byLang.get(article.lang) ?? new Map<string, RawPlace[]>();
    titles.set(article.title, [...(titles.get(article.title) ?? []), place]);
    byLang.set(article.lang, titles);
  }
  for (const [lang, titles] of byLang) {
    const found = await lookups.articleItems(lang, [...titles.keys()]).catch(() => new Map<string, string>());
    for (const [title, tagged] of titles) {
      const qid = found.get(title);
      if (!qid) continue;
      for (const place of tagged) if (nearQids(place).has(qid)) linked.set(place, qid);
    }
  }

  // 2. A name of the record among the item's labels and aliases. A vague
  // name ("Park", "生誕") proves nothing, so it is not compared.
  const rest = [...nearby.keys()].filter((place) => !linked.has(place));
  const restNames = new Map(rest.map((place) => [
    place,
    namesOf(place).filter((name) => !tooVagueToCompare(name)).map(nameKey).filter(Boolean),
  ]));
  const wanted = [...new Set(rest.filter((place) => restNames.get(place)!.length > 0).flatMap((place) => [...nearQids(place)]))];
  if (wanted.length > 0) {
    const names = new Map<string, string[]>();
    for (let start = 0; start < wanted.length; start += ITEMS_PER_LOOKUP) {
      const part = await lookups.itemNames(wanted.slice(start, start + ITEMS_PER_LOOKUP)).catch(() => new Map<string, string[]>());
      for (const [qid, list] of part) names.set(qid, list);
    }
    const keys = new Map([...names].map(([qid, list]) => [qid, new Set(list.map(nameKey))]));
    for (const place of rest) {
      const mine = restNames.get(place)!;
      const match = nearby.get(place)!
        .filter((item) => mine.some((name) => keys.get(qidOf(item)!)?.has(name)))
        .sort((a, b) => distanceMeters(a, place) - distanceMeters(b, place))[0];
      if (match) linked.set(place, qidOf(match)!);
    }
  }

  if (linked.size === 0) return places;
  return places.map((place) => {
    const qid = linked.get(place);
    return qid ? { ...place, tags: { ...place.tags, wikidata: qid } } : place;
  });
}

interface PagePropsResponse {
  query?: {
    normalized?: Array<{ from: string; to: string }>;
    redirects?: Array<{ from: string; to: string }>;
    pages?: Array<{ title?: string; pageprops?: { wikibase_item?: string } }>;
  };
}

interface EntityNamesResponse {
  entities?: Record<string, {
    labels?: Record<string, { value?: string }>;
    aliases?: Record<string, Array<{ value?: string }>>;
  }>;
}

const wikimediaLookups: ItemLookups = {
  async articleItems(lang, titles) {
    const out = new Map<string, string>();
    for (const batch of chunk(titles, 50)) {
      const payload = await fetchJson<PagePropsResponse>(`https://${lang}.wikipedia.org/w/api.php?${qs({
        action: 'query',
        format: 'json',
        formatversion: 2,
        prop: 'pageprops',
        ppprop: 'wikibase_item',
        redirects: 1,
        titles: batch.join('|'),
        origin: '*',
      })}`, { timeoutMs: 15_000, retries: 1 }).catch(() => null);
      if (!payload?.query) continue;
      // A title asked for may come back spelt otherwise, or as its redirect's target.
      const renamed = new Map<string, string>();
      for (const step of [...(payload.query.normalized ?? []), ...(payload.query.redirects ?? [])]) renamed.set(step.from, step.to);
      const itemByTitle = new Map<string, string>();
      for (const page of payload.query.pages ?? []) {
        if (page.title && page.pageprops?.wikibase_item) itemByTitle.set(page.title, page.pageprops.wikibase_item);
      }
      for (const asked of batch) {
        let title = asked;
        for (let hops = 0; hops < 3 && renamed.has(title); hops++) title = renamed.get(title)!;
        const qid = itemByTitle.get(title);
        if (qid) out.set(asked, qid);
      }
    }
    return out;
  },

  async itemNames(qids) {
    const out = new Map<string, string[]>();
    for (const batch of chunk(qids, ITEMS_PER_LOOKUP)) {
      const payload = await fetchJson<EntityNamesResponse>(`${WIKIDATA_API}?${qs({
        action: 'wbgetentities',
        format: 'json',
        props: 'labels|aliases',
        ids: batch.join('|'),
        origin: '*',
      })}`, { timeoutMs: 15_000, retries: 1 }).catch(() => null);
      for (const [qid, entity] of Object.entries(payload?.entities ?? {})) {
        const names = [
          ...Object.values(entity.labels ?? {}).map((label) => label.value ?? ''),
          ...Object.values(entity.aliases ?? {}).flat().map((alias) => alias.value ?? ''),
        ].filter(Boolean);
        out.set(qid, names);
      }
    }
    return out;
  },
};
