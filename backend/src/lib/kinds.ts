import type { PlaceCategory } from './taxonomy.js';

/**
 * Which of the requested kinds a place is, and a fair order across kinds.
 *
 * A search for "tourist places, museums, …, hotels" is one Overpass query
 * whose results were ranked only by how much data each place has, so the kind
 * with the richest tagging took every slot: a Japan batch of 17 October 2026
 * came back as twelve hotels in Tokyo and mostly zoos in Yokohama. Knowing
 * each place's kind lets the search take them in turn instead.
 */

/** One `["key"…]` clause of an Overpass selector. */
interface Clause {
  key: string;
  op?: '=' | '~';
  value?: string;
  insensitive?: boolean;
}

const CLAUSE = /\["([^"]+)"(?:(=|~)"((?:[^"\\]|\\.)*)"(,i)?)?\]/g;
const parsed = new Map<string, Clause[]>();

function clausesOf(selector: string): Clause[] {
  let clauses = parsed.get(selector);
  if (!clauses) {
    clauses = [...selector.matchAll(CLAUSE)].map((match) => ({
      key: match[1]!,
      op: match[2] as Clause['op'],
      value: match[3]?.replace(/\\(.)/g, '$1'),
      insensitive: Boolean(match[4]),
    }));
    parsed.set(selector, clauses);
  }
  return clauses;
}

/** True when `tags` satisfy every clause of an Overpass tag selector. */
export function matchesSelector(tags: Record<string, string>, selector: string): boolean {
  const clauses = clausesOf(selector);
  if (clauses.length === 0) return false;
  return clauses.every((clause) => {
    const actual = tags[clause.key];
    if (actual === undefined) return false;
    if (!clause.op) return true;
    if (clause.op === '=') return actual === clause.value;
    try {
      return new RegExp(clause.value ?? '', clause.insensitive ? 'i' : '').test(actual);
    } catch {
      return false;
    }
  });
}

/**
 * The narrowest requested kind whose selectors match the place's tags.
 *
 * "Tourist places" also matches museums and historic sites, so taking the
 * first match labelled 80 of 90 Sapporo places as tourist places. The kind
 * with the fewest selectors is the most specific; ties keep the asked order.
 */
export function kindOf(
  tags: Record<string, string>,
  categories: readonly Pick<PlaceCategory, 'id' | 'selectors'>[],
): string | undefined {
  let best: Pick<PlaceCategory, 'id' | 'selectors'> | undefined;
  for (const category of categories) {
    if (!category.selectors.some((selector) => matchesSelector(tags, selector))) continue;
    if (!best || category.selectors.length < best.selectors.length) best = category;
  }
  return best?.id;
}

/**
 * Reorders ranked places so the requested kinds take turns: the best of each
 * kind, then the second best of each, and so on. Order within a kind is kept.
 * Places of no requested kind take their turn last in each round.
 */
export function interleaveByKind<T extends { category: string }>(ranked: readonly T[], kinds: readonly string[]): T[] {
  if (kinds.length <= 1) return [...ranked];

  const buckets = new Map<string, T[]>();
  for (const kind of kinds) buckets.set(kind, []);
  const other: T[] = [];
  for (const place of ranked) (buckets.get(place.category) ?? other).push(place);

  const queues = [...buckets.values(), other].filter((queue) => queue.length > 0);
  const out: T[] = [];
  for (let round = 0; out.length < ranked.length; round += 1) {
    for (const queue of queues) {
      const next = queue[round];
      if (next) out.push(next);
    }
  }
  return out;
}
