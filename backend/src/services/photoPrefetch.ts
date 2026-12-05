import { createHash } from 'node:crypto';
import { readdirSync, rmSync } from 'node:fs';
import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { config } from '../config.js';
import { fetchBuffer } from '../lib/http.js';
import type { PlaceImage } from '../types.js';
import { exportPhotoUrl, isAllowedImageUrl } from './images.js';

/**
 * Photos downloaded from the moment a search finds them.
 *
 * Saving is held to Wikimedia's two downloads at a time, so a Tokyo save of
 * 373 photos took eight minutes after a three-minute search (4 December 2026),
 * while the search itself left that allowance unused. Now the search hands
 * over each place's photos as it finds them and they start downloading, under
 * the same allowance. When the search ends, only the photos its result will
 * save stay in line, in the order the save wants them, and the save takes
 * each from here: one it is waiting for goes to the front, and none is
 * downloaded twice. Kept on disk, not in memory: a city's photos run to
 * hundreds of MB.
 */

export interface Downloaded {
  buffer: Buffer;
  contentType: string;
}

interface Kept {
  file: string;
  contentType: string;
  bytes: number;
}

interface Slot {
  started: boolean;
  done: Promise<Kept | null>;
  settle: (kept: Kept | null) => void;
  /** Set once the download has finished. */
  result?: Kept | null;
}

const root = path.join(os.tmpdir(), 'sma-place-finder-photos');
/** This run's own folder: a test run beside the app must not empty the app's. */
const folder = path.join(root, String(process.pid));
/** Every photo in line or downloaded, by the address the save asks for; a failed one settles null. */
const slots = new Map<string, Slot>();
/** Addresses waiting for a download to start, first first. */
const line: string[] = [];
/** Of those, the ones a save is waiting for: at the front, in the order it asked. */
const awaited = new Set<string>();
let running = 0;
let keptBytes = 0;
/** Past this, the oldest downloaded photos are let go. */
const MAX_KEPT_BYTES = 3 * 1024 ** 3;

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Photos left by runs of the app that have ended: nothing refers to them any more. */
let cleared = false;
function clearLeftovers(): void {
  if (cleared) return;
  cleared = true;
  let names: string[];
  try {
    names = readdirSync(root);
  } catch {
    return;
  }
  for (const name of names) {
    const pid = /^\d+$/.test(name) ? Number(name) : 0;
    if (pid && pid !== process.pid && processAlive(pid)) continue;
    rmSync(path.join(root, name), { recursive: true, force: true });
  }
}

/**
 * The address the save downloads a photo from (archive.downloadPlaceImages),
 * or undefined for one it fetches some other way.
 */
export function exportAddress(image: PlaceImage): string | undefined {
  if (image.source === 'brave' || image.source === 'tourism') return undefined;
  if (!isAllowedImageUrl(image.downloadUrl)) return undefined;
  const scaled = exportPhotoUrl(image, config.images.exportPhotoWidth);
  return isAllowedImageUrl(scaled) ? scaled : image.downloadUrl;
}

function enqueue(url: string): void {
  if (slots.has(url)) return;
  let settle!: (kept: Kept | null) => void;
  const done = new Promise<Kept | null>((resolve) => (settle = resolve));
  const slot: Slot = { started: false, done, settle };
  void done.then((kept) => (slot.result = kept));
  slots.set(url, slot);
  line.push(url);
}

/** Takes a waiting photo out of line; anyone waiting on it downloads it themselves. */
function withdraw(url: string): void {
  const slot = slots.get(url);
  if (!slot || slot.started) return;
  slots.delete(url);
  awaited.delete(url);
  const index = line.indexOf(url);
  if (index >= 0) line.splice(index, 1);
  slot.settle(null);
}

function pump(): void {
  const workers = Math.max(1, config.wikimedia.mediaConcurrency);
  while (running < workers && line.length > 0) {
    const url = line.shift()!;
    awaited.delete(url);
    const slot = slots.get(url);
    if (!slot || slot.started) continue;
    slot.started = true;
    running += 1;
    fetchBuffer(url, { timeoutMs: 45_000, retries: 1 })
      .then(async ({ buffer, contentType }) => {
        clearLeftovers();
        // Made again each time, in case something cleared the temp folder.
        await mkdir(folder, { recursive: true });
        const file = path.join(folder, createHash('sha1').update(url).digest('hex'));
        await writeFile(file, buffer);
        keptBytes += buffer.length;
        return { file, contentType, bytes: buffer.length };
      })
      .catch(() => null)
      .then((kept) => {
        slot.settle(kept);
        running -= 1;
        void trim();
        pump();
      });
  }
}

/** Lets the oldest downloaded photos go once they take up too much room. */
async function trim(): Promise<void> {
  for (const [url, slot] of slots) {
    if (keptBytes <= MAX_KEPT_BYTES) return;
    if (slot.result === undefined) continue; // waiting or downloading
    slots.delete(url);
    if (slot.result) {
      keptBytes -= slot.result.bytes;
      await unlink(slot.result.file).catch(() => undefined);
    }
  }
}

/**
 * The photo at `url` if it is downloaded or in line (moving it to the front
 * and waiting for it), or undefined when the caller should download it itself.
 */
export async function takeDownloaded(url: string): Promise<Downloaded | undefined> {
  const slot = slots.get(url);
  if (!slot) return undefined;
  if (!slot.started && !awaited.has(url)) {
    // Behind the photos the save asked for before, ahead of the rest.
    const index = line.indexOf(url);
    if (index >= 0) line.splice(index, 1);
    let at = 0;
    while (at < line.length && awaited.has(line[at]!)) at += 1;
    line.splice(at, 0, url);
    awaited.add(url);
    pump();
  }
  const kept = await slot.done;
  if (!kept) return undefined;
  const buffer = await readFile(kept.file).catch(() => undefined);
  return buffer ? { buffer, contentType: kept.contentType } : undefined;
}

export interface PhotoPrefetch {
  /** Puts in line the photos a save would download for these. */
  add(images: PlaceImage[]): void;
  /**
   * The search is over: of its photos still waiting, only those `saved` keeps
   * stay in line, moved up in the order given, and any of them not yet in
   * line join it. With nothing given (a search that failed), all leave.
   */
  finish(saved?: PlaceImage[]): void;
}

/** One search's share of the downloads. */
export function startPhotoPrefetch(): PhotoPrefetch {
  const mine = new Set<string>();
  return {
    add(images) {
      for (const image of images) {
        const url = exportAddress(image);
        if (!url) continue;
        mine.add(url);
        enqueue(url);
      }
      pump();
    },
    finish(saved = []) {
      const wanted = [...new Set(saved.map(exportAddress).filter((url): url is string => Boolean(url)))];
      const keep = new Set(wanted);
      for (const url of mine) if (!keep.has(url)) withdraw(url);
      // Ahead of anything else waiting, in the save's order.
      for (const url of wanted) enqueue(url);
      const asked = line.filter((url) => awaited.has(url));
      const waiting = wanted.filter((url) => !slots.get(url)?.started && !awaited.has(url));
      const rest = line.filter((url) => !keep.has(url) && !awaited.has(url));
      line.splice(0, line.length, ...asked, ...waiting, ...rest);
      pump();
    },
  };
}

/** For tests: forgets every download and empties the line. */
export function resetDownloaded(): void {
  for (const url of [...line]) withdraw(url);
  slots.clear();
  keptBytes = 0;
}
