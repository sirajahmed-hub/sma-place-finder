import type { CategorySuggestion, Place, SearchQuery, SearchResult, SourceLink } from './types';

export const API_BASE_URL = (
  process.env.NEXT_PUBLIC_API_BASE_URL ?? 'http://localhost:4000'
).replace(/\/+$/, '');

// ---------------------------------------------------------------------------
// Network status utilities
// ---------------------------------------------------------------------------

export type NetworkStatus = 'online' | 'offline' | 'checking';

let currentStatus: NetworkStatus = typeof navigator !== 'undefined' && navigator.onLine ? 'online' : 'offline';
const listeners = new Set<(status: NetworkStatus) => void>();

function updateStatus(status: NetworkStatus): void {
  if (currentStatus === status) return;
  currentStatus = status;
  for (const listener of listeners) listener(status);
}

if (typeof window !== 'undefined') {
  window.addEventListener('online', () => {
    updateStatus('checking');
    void refreshNetworkStatus();
  });
  window.addEventListener('offline', () => updateStatus('offline'));
}

/**
 * Asks the server whether *it* can reach the internet, and believes that
 * over the browser.
 *
 * The UI talks only to localhost, which keeps answering happily while every
 * upstream call fails, so the browser alone can never report an outage.
 */
export async function refreshNetworkStatus(): Promise<NetworkStatus> {
  if (typeof navigator !== 'undefined' && !navigator.onLine) {
    updateStatus('offline');
    return 'offline';
  }

  try {
    const response = await fetch(`${API_BASE_URL}/api/health`, {
      signal: AbortSignal.timeout(6_000),
    });
    if (!response.ok) throw new Error('health check failed');
    const payload = (await response.json()) as { internet?: { online?: boolean } };
    const status: NetworkStatus = payload.internet?.online === false ? 'offline' : 'online';
    updateStatus(status);
    return status;
  } catch {
    // The server itself is unreachable, which the user also needs to know.
    updateStatus('offline');
    return 'offline';
  }
}

export function getNetworkStatus(): NetworkStatus {
  return currentStatus;
}

export function onNetworkStatusChange(callback: (status: NetworkStatus) => void): () => void {
  listeners.add(callback);
  return () => { listeners.delete(callback); };
}

export function isOffline(): boolean {
  return currentStatus === 'offline';
}

/**
 * A fetch wrapper that times out and detects network failures distinctly.
 * Returns a structured error that callers can distinguish:
 * - 'no-internet': navigator.onLine is false or fetch failed immediately
 * - 'timeout': the request took too long
 * - 'api-error': the server responded with an error status
 * - 'network-error': other fetch failure
 * - 'app-stopped': this app's own server stopped answering (closed or restarted)
 */
export class NetworkError extends Error {
  constructor(
    readonly kind: 'no-internet' | 'timeout' | 'api-error' | 'network-error' | 'app-stopped',
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = 'NetworkError';
  }
}

export async function fetchWithTimeout(
  url: string,
  options: RequestInit & { timeoutMs?: number } = {},
): Promise<Response> {
  const { timeoutMs = 15_000, ...fetchOptions } = options;


  try {
    const response = await fetch(url, {
      ...fetchOptions,
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (!response.ok) {
      let message = `${response.status} ${response.statusText}`;
      try {
        const payload = (await response.json()) as { error?: string };
        if (payload.error) message = payload.error;
      } catch { /* keep status text */ }
      throw new NetworkError('api-error', message, response.status);
    }

    return response;
  } catch (error) {
    if (error instanceof NetworkError) throw error;
    if (error instanceof DOMException && error.name === 'TimeoutError') {
      throw new NetworkError('timeout', 'Request timed out. The server may be slow or unreachable.');
    }
    if (!navigator.onLine) {
      throw new NetworkError('no-internet', 'No internet connection detected.');
    }
    throw new NetworkError('network-error', error instanceof Error ? error.message : String(error));
  }
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

async function readError(response: Response): Promise<never> {
  let message = `${response.status} ${response.statusText}`;
  let details: unknown;
  try {
    const payload = (await response.json()) as { error?: string; details?: unknown };
    if (payload.error) message = payload.error;
    details = payload.details;
  } catch {
    // Non-JSON error body — keep the status line.
  }
  throw new ApiError(response.status, message, details);
}

export type SearchStage =
  | 'starting' | 'geocoding' | 'discovering' | 'naming'
  | 'filtering' | 'imagery' | 'done' | 'failed';

export interface SearchProgress {
  id: string;
  stage: SearchStage;
  message: string;
  done?: number;
  total?: number;
  startedAt: number;
  updatedAt: number;
  error?: string;
  /** Places found since the poll's `from`; one may come again, updated, under its id. */
  found?: Place[];
  /** How many places the server has sent in all, the next poll's `from`. */
  foundCount?: number;
}

/**
 * Runs a search and reports progress while it is in flight.
 *
 * A whole-city search takes minutes, so the request returns a progress id in a
 * header and this polls it until the body arrives. `onProgress` is called with
 * each stage so the UI can show what the server is actually doing.
 */
export async function searchPlaces(
  query: SearchQuery & { refresh?: boolean },
  signal?: AbortSignal,
  onProgress?: (progress: SearchProgress) => void,
  /** The places found so far, in the order found, while the search goes on. */
  onPlaces?: (places: Place[]) => void,
): Promise<SearchResult> {
  // Our own id, sent with the request, so polling can begin immediately.
  const progressId =
    globalThis.crypto?.randomUUID?.() ?? `s${Date.now()}${Math.floor(Math.random() * 1e6)}`;

  let poller: ReturnType<typeof setInterval> | undefined;
  let pollFailures = 0;
  // Each poll asks only for the places found since the last; a place sent
  // again replaces itself where it first appeared. The server's list only
  // grows, so of two polls that overlap, each entry is applied once, in order.
  const found = new Map<string, Place>();
  let applied = 0;
  if (onProgress) {
    poller = setInterval(() => {
      if (signal?.aborted) return;
      const from = applied;
      void fetch(`${API_BASE_URL}/api/search/progress/${progressId}?from=${from}`, {
        signal: AbortSignal.timeout(8_000),
      })
        .then((r) => {
          if (r.ok) return r.json();
          throw new Error(`Progress poll failed: ${r.status}`);
        })
        .then((p) => {
          if (p) {
            const progress = p as SearchProgress;
            const places = (progress.found ?? []).slice(Math.max(0, applied - from));
            applied = Math.max(applied, from + (progress.found?.length ?? 0));
            if (places.length > 0 && onPlaces && !signal?.aborted) {
              for (const place of places) found.set(place.id, place);
              onPlaces([...found.values()]);
            }
            onProgress({ ...progress, found: undefined });
            pollFailures = 0;
          }
        })
        .catch(() => {
          pollFailures += 1;
          // Don't let polling failures cascade — the main search request
          // will eventually resolve or fail on its own.
        });
    }, 1_200);
  }

  try {
    // A whole-city search legitimately runs for minutes, so this has no
    // timeout of its own; a dead connection surfaces as a NetworkError from
    // the catch below instead of a raw "Failed to fetch".
    const response = await fetch(`${API_BASE_URL}/api/search`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...query, progressId }),
      signal,
    });
    if (!response.ok) await readError(response);
    return (await response.json()) as SearchResult;
  } catch (error) {
    if (signal?.aborted) throw error;
    if (error instanceof ApiError) {
      // The server answered, so this is its message, not a network fault.
      throw error;
    }
    // The app's own server not answering is not the internet being down: the
    // app was closed or restarted, which ends the search. On 4 December 2026
    // a restart was reported as "No internet connection".
    const health = await fetch(`${API_BASE_URL}/api/health`, { signal: AbortSignal.timeout(6_000) })
      .then((response) => (response.ok ? response.json() as Promise<{ internet?: { online?: boolean } }> : null))
      .catch(() => null);
    void refreshNetworkStatus();
    if (health?.internet?.online === false) {
      throw new NetworkError('no-internet', 'No internet connection.');
    }
    throw new NetworkError(
      'app-stopped',
      'The connection to Place Finder was lost during the search: the app was closed or restarted. '
        + 'If its window is closed, start it again, then search again.',
    );
  } finally {
    if (poller) clearInterval(poller);
  }
}

export async function fetchCategories(signal?: AbortSignal): Promise<CategorySuggestion[]> {
  try {
    const response = await fetch(`${API_BASE_URL}/api/categories`, { signal });
    if (!response.ok) return [];
    const payload = (await response.json()) as { categories?: CategorySuggestion[] };
    return payload.categories ?? [];
  } catch {
    return [];
  }
}

/**
 * The services this install searches.
 *
 * Fetched rather than listed in the UI so the two cannot drift: the backend
 * builds this from the same tables a finished search reports against.
 */
export async function fetchSourceCatalogue(
  signal?: AbortSignal,
  country?: string,
): Promise<SourceLink[]> {
  try {
    // With a country the list also names that country's official tourism site.
    const query = country?.trim() ? `?country=${encodeURIComponent(country.trim())}` : '';
    const response = await fetch(`${API_BASE_URL}/api/sources${query}`, { signal });
    if (!response.ok) return [];
    const payload = (await response.json()) as { sources?: SourceLink[] };
    return payload.sources ?? [];
  } catch {
    return [];
  }
}

export interface DownloadRequest {
  searchId: string;
  /** Omit to download every place in the search. */
  placeIds?: string[];
  includeImages?: boolean;
  includeSummary?: boolean;
  /** Absolute folder. When set, the server writes the places there instead of
   *  returning it as a browser download. */
  savePath?: string;
  /**
   * One per search run: every save of that run goes into its own folder, and
   * another run of the same city gets the next one (Japan01, Japan02...).
   */
  saveKey?: string;
}

/** Where the archive ended up, so the UI can say something specific. */
export interface DownloadOutcome {
  /** 'saved' means it was written to the operator's folder on this machine. */
  kind: 'saved' | 'downloaded';
  filename: string;
  /** Full path, only for a server-side save. */
  path?: string;
}

function filenameFromDisposition(header: string | null, fallback: string): string {
  if (!header) return fallback;
  const utf8 = /filename\*=UTF-8''([^;]+)/i.exec(header);
  if (utf8?.[1]) return decodeURIComponent(utf8[1]);
  const plain = /filename="?([^";]+)"?/i.exec(header);
  return plain?.[1] ?? fallback;
}

/**
 * Builds the archive.
 *
 * Two outcomes: with a save folder the server writes the places there as
 * plain folders and we just report the path; without one -- only when the app
 * is opened from another computer, where no folder can be picked -- a ZIP
 * streams back and the browser downloads it. A web page cannot choose a folder itself, which
 * is why the server-side path exists at all.
 */
export async function downloadArchive(
  request: DownloadRequest,
  fallbackName = 'places.zip',
  signal?: AbortSignal,
): Promise<DownloadOutcome> {
  const response = await fetch(`${API_BASE_URL}/api/download`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(request),
    signal,
  });

  if (!response.ok) await readError(response);

  // Saved on the server: a small JSON receipt rather than a file stream.
  if (response.headers.get('content-type')?.includes('application/json')) {
    const saved = (await response.json()) as { path?: string; filename?: string };
    return { kind: 'saved', filename: saved.filename ?? fallbackName, path: saved.path };
  }

  const blob = await response.blob();
  const filename = filenameFromDisposition(
    response.headers.get('content-disposition'),
    fallbackName,
  );

  const objectUrl = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = objectUrl;
  anchor.download = filename;
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  // Revoke on the next tick so Safari has time to start the download.
  setTimeout(() => URL.revokeObjectURL(objectUrl), 2_000);

  return { kind: 'downloaded', filename };
}

// ---------------------------------------------------------------------------
// Batch (CSV) automation
// ---------------------------------------------------------------------------

export interface BatchPreview {
  targets: Array<{ country: string; region: string; kind: 'city' | 'province' }>;
  attribute?: string;
  outputPath?: string;
  sourceLinks: string[];
  warnings: string[];
}

export type BatchRowStatus = 'pending' | 'searching' | 'exporting' | 'done' | 'skipped' | 'failed';

export interface BatchRow {
  country: string;
  region: string;
  kind: 'city' | 'province';
  status: BatchRowStatus;
  placeCount?: number;
  /** Matches dropped because another region already exported them. */
  duplicatesSkipped?: number;
  /** Folder the region’s places were written into. */
  outputPath?: string;
  error?: string;
  /** When this region started and finished (ISO), and how long each part took. */
  startedAt?: string;
  finishedAt?: string;
  /** Finding places, checking them and looking up photos. */
  searchMs?: number;
  /** Writing articles, downloading photos and building the folder. */
  exportMs?: number;
  durationMs?: number;
  /** Live stage while this row runs; absent once it settles. */
  progress?: {
    stage: SearchStage;
    message: string;
    done?: number;
    total?: number;
  };
}

export interface BatchJob {
  id: string;
  status: 'running' | 'completed' | 'cancelled' | 'failed';
  attribute: string;
  outputPath: string;
  extraSources: string[];
  rows: BatchRow[];
  currentIndex: number;
  exportedPlaceIds: string[];
  notes: string[];
  /** True while the server is parked waiting for the internet to return. */
  networkDown?: boolean;
  startedAt: string;
  finishedAt?: string;
}

export interface StartBatchRequest {
  csv: string;
  attribute: string;
  outputPath: string;
  extraSources?: string;
  includeImages?: boolean;
  detailedWriteups?: boolean;
  limit?: number;
  overwrite?: boolean;
  allowDuplicates?: boolean;
  source?: 'osm' | 'google';
}

export interface EngineInfo {
  /** Which engines this install offers. */
  mode: 'both' | 'osm' | 'google';
  googleConfigured: boolean;
  /** Maps JS key served at runtime by Google-enabled installs, else null. */
  mapsBrowserKey?: string | null;
}

const DEFAULT_ENGINE_INFO: EngineInfo = { mode: 'both', googleConfigured: false, mapsBrowserKey: null };

export async function fetchEngineInfo(signal?: AbortSignal): Promise<EngineInfo> {
  try {
    const response = await fetch(`${API_BASE_URL}/api/health`, { signal });
    if (!response.ok) return DEFAULT_ENGINE_INFO;
    const payload = (await response.json()) as { engines?: EngineInfo };
    return payload.engines ?? DEFAULT_ENGINE_INFO;
  } catch {
    return DEFAULT_ENGINE_INFO;
  }
}

/**
 * Which build is answering.
 *
 * Copies of the exe on different machines look identical, so a stale one is
 * impossible to spot without this.
 */
export async function fetchBuildInfo(signal?: AbortSignal): Promise<string | null> {
  try {
    const response = await fetch(`${API_BASE_URL}/api/health`, { signal });
    if (!response.ok) return null;
    const payload = (await response.json()) as { build?: string; commit?: string };
    if (!payload.build) return null;
    return payload.commit ? `${payload.build} (${payload.commit})` : payload.build;
  } catch {
    return null;
  }
}

export async function previewBatchCsv(csv: string, signal?: AbortSignal): Promise<BatchPreview> {
  const response = await fetch(`${API_BASE_URL}/api/batch/preview`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ csv }),
    signal,
  });
  if (!response.ok) await readError(response);
  return (await response.json()) as BatchPreview;
}

export async function startBatch(request: StartBatchRequest, signal?: AbortSignal): Promise<BatchJob> {
  const response = await fetch(`${API_BASE_URL}/api/batch`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(request),
    signal,
  });
  if (!response.ok) await readError(response);
  const payload = (await response.json()) as { job: BatchJob };
  return payload.job;
}

export async function fetchBatchJob(jobId: string, signal?: AbortSignal): Promise<BatchJob | null> {
  const response = await fetch(`${API_BASE_URL}/api/batch/${encodeURIComponent(jobId)}`, { signal });
  if (response.status === 404) return null;
  if (!response.ok) await readError(response);
  const payload = (await response.json()) as { job: BatchJob };
  return payload.job;
}

export async function fetchRunningBatchJob(signal?: AbortSignal): Promise<BatchJob | null> {
  try {
    const response = await fetch(`${API_BASE_URL}/api/batch/current`, { signal });
    if (!response.ok) return null;
    const payload = (await response.json()) as { job: BatchJob | null };
    return payload.job;
  } catch {
    return null;
  }
}

/**
 * Opens a native folder-picker on the machine running the backend (the same
 * computer as the browser, since this app is self-hosted). The dialog can sit
 * open for minutes, so the request starts it and then polls for the result.
 * Resolves to null when the user cancels.
 */
export async function browseFolder(signal?: AbortSignal): Promise<string | null> {
  const start = await fetch(`${API_BASE_URL}/api/browse-folder`, { method: 'POST', signal });
  if (!start.ok) await readError(start);

  while (!signal?.aborted) {
    await new Promise((resolve) => setTimeout(resolve, 700));

    const poll = await fetch(`${API_BASE_URL}/api/browse-folder`, { signal });
    if (!poll.ok) await readError(poll);

    const outcome = (await poll.json()) as
      | { status: 'pending' }
      | { status: 'done'; path: string }
      | { status: 'cancelled' }
      | { status: 'error'; message: string };

    if (outcome.status === 'done') return outcome.path;
    if (outcome.status === 'cancelled') return null;
    if (outcome.status === 'error') throw new ApiError(500, outcome.message);
  }

  return null;
}

/**
 * Puts failed regions back in the queue.
 *
 * Omit the index to retry every failed region in the job.
 */
export async function retryBatchRows(jobId: string, index?: number): Promise<number> {
  const response = await fetch(`${API_BASE_URL}/api/batch/${encodeURIComponent(jobId)}/retry`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(index === undefined ? {} : { index }),
  });
  if (!response.ok) await readError(response);
  const payload = (await response.json()) as { requeued?: number };
  return payload.requeued ?? 0;
}

export async function cancelBatch(jobId: string): Promise<void> {
  const response = await fetch(`${API_BASE_URL}/api/batch/${encodeURIComponent(jobId)}/cancel`, {
    method: 'POST',
  });
  if (!response.ok) await readError(response);
}

export function placeSlug(place: Place): string {
  return place.name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 60) || place.id.replace('/', '-');
}
