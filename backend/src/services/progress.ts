import { randomUUID } from 'node:crypto';

import type { Place } from '../types.js';

/**
 * Live progress for an in-flight search.
 *
 * A search over a whole city now runs for minutes — translating names, filtering
 * every candidate and fetching imagery — and an indeterminate spinner for that
 * long is indistinguishable from a hang. Each stage reports itself here and the
 * UI polls, so the user can see what is happening and that it is still moving.
 */

export type SearchStage =
  | 'starting'
  | 'geocoding'
  | 'discovering'
  | 'naming'
  | 'filtering'
  | 'imagery'
  | 'researching'
  | 'writing'
  | 'packaging'
  | 'done'
  | 'failed';

export interface SearchProgress {
  id: string;
  stage: SearchStage;
  /** Human-readable line for the current stage. */
  message: string;
  /** Completed units within the stage, when the stage has countable work. */
  done?: number;
  total?: number;
  startedAt: number;
  updatedAt: number;
  error?: string;
  /**
   * Places shown while the search goes on, in the order they were found. A
   * place found again later (renamed, or with more photos) comes again under
   * the same id. The finished result replaces the lot.
   */
  found?: Place[];
}

const STAGE_LABEL: Record<SearchStage, string> = {
  starting: 'Starting…',
  geocoding: 'Locating the city',
  discovering: 'Searching OpenStreetMap, Wikidata and Nominatim',
  naming: 'Translating place names into English',
  filtering: 'Checking each place is relevant',
  imagery: 'Finding photographs',
  researching: 'Reading Wikipedia, Wikidata and Wikivoyage',
  writing: 'Writing the articles',
  packaging: 'Building the PDFs and photos',
  done: 'Done',
  failed: 'Failed',
};

/** Only a handful are ever live; finished entries are reaped after a minute. */
const active = new Map<string, SearchProgress>();
const REAP_AFTER_MS = 60_000;

function reap(): void {
  const now = Date.now();
  for (const [id, entry] of active) {
    const finished = entry.stage === 'done' || entry.stage === 'failed';
    if (finished && now - entry.updatedAt > REAP_AFTER_MS) active.delete(id);
  }
}

/**
 * The client supplies the id so it can start polling immediately. Waiting for
 * the server to hand one back is not an option: Express does not flush headers
 * until the response ends, so the id would only arrive once the search was
 * already over.
 */
export function createProgress(id?: string, { showPlaces = false }: { showPlaces?: boolean } = {}): SearchProgress {
  reap();
  const now = Date.now();
  const entry: SearchProgress = {
    id: id && /^[A-Za-z0-9_-]{8,80}$/.test(id) ? id : randomUUID(),
    stage: 'starting',
    message: STAGE_LABEL.starting,
    startedAt: now,
    updatedAt: now,
    // Only a search someone is watching keeps the places it finds: a batch
    // sends its rows' progress whole, every poll.
    ...(showPlaces ? { found: [] } : {}),
  };
  active.set(entry.id, entry);
  return entry;
}

/**
 * The console window is the only feedback a packaged user has if the browser
 * tab is closed, and a slow local model can hold one stage for an hour. Each
 * change of stage prints once; repeats inside a stage do not.
 */
let lastLogged = '';

export function setStage(
  progress: SearchProgress | undefined,
  stage: SearchStage,
  detail?: { done?: number; total?: number; message?: string },
): void {
  if (!progress) return;
  progress.stage = stage;
  progress.message = detail?.message ?? STAGE_LABEL[stage];
  progress.done = detail?.done;
  progress.total = detail?.total;
  progress.updatedAt = Date.now();

  const line = `${stage}:${progress.message}`;
  if (line !== lastLogged) {
    lastLogged = line;
    console.log(`[place-finder] ${progress.message}`);
  }
}

/** Adds places to those shown while the search goes on, if anyone is shown them. */
export function showFound(progress: SearchProgress | undefined, places: Place[]): void {
  if (!progress?.found || places.length === 0) return;
  progress.found.push(...places);
  progress.updatedAt = Date.now();
}

/** Whether places found along the way are kept for anyone (building them is then worth it). */
export function showsPlaces(progress: SearchProgress | undefined): boolean {
  return Boolean(progress?.found);
}

/**
 * What a poll sends: the progress with only the places found since the
 * `from`-th, so a city's hundreds of places are not sent again every second.
 */
export function progressSince(progress: SearchProgress, from: number): Omit<SearchProgress, 'found'> & { found: Place[]; foundCount: number } {
  const { found = [], ...rest } = progress;
  const start = Number.isInteger(from) && from > 0 ? Math.min(from, found.length) : 0;
  return { ...rest, found: found.slice(start), foundCount: found.length };
}

export function failProgress(progress: SearchProgress | undefined, error: string): void {
  if (!progress) return;
  progress.stage = 'failed';
  progress.message = STAGE_LABEL.failed;
  progress.error = error;
  progress.updatedAt = Date.now();
}

export function getProgress(id: string): SearchProgress | null {
  return active.get(id) ?? null;
}
