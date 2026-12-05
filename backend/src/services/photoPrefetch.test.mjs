/**
 * Run with: npm test
 *
 * 4 December 2026: a Tokyo save spent eight minutes downloading 373 photos two
 * at a time, after a search that had left that allowance unused for three.
 * Photos are now downloaded while the search runs, and the save takes them.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, afterEach, describe, it } from 'node:test';
import sharp from 'sharp';

import { resetHttpPolicy } from '../lib/http.ts';
import { writePlacesFolder } from './archive.ts';
import { exportAddress, resetDownloaded, startPhotoPrefetch, takeDownloaded } from './photoPrefetch.ts';

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
  resetDownloaded();
});
const roots = [];
after(() => {
  for (const dir of roots) fs.rmSync(dir, { recursive: true, force: true });
});

const jpeg = await sharp({ create: { width: 8, height: 6, channels: 3, background: '#7a9' } }).jpeg().toBuffer();

const photo = (name) => ({
  url: `https://upload.wikimedia.org/wikipedia/commons/a/ab/${name}.jpg`,
  downloadUrl: `https://upload.wikimedia.org/wikipedia/commons/a/ab/${name}.jpg`,
  thumbUrl: `https://upload.wikimedia.org/wikipedia/commons/a/ab/${name}.jpg`,
  // Narrower than the export width, so the save asks for the file itself.
  width: 1200,
  height: 900,
  source: 'commons-category',
  title: `${name}.jpg`,
});

/** Serves `jpeg` for every photo after `delayMs`, counting requests and how many ran at once. */
function fakeUpload(stats, delayMs = 20) {
  let inFlight = 0;
  return async (url) => {
    stats.asked.push(String(url));
    inFlight += 1;
    stats.most = Math.max(stats.most, inFlight);
    await new Promise((resolve) => setTimeout(resolve, delayMs));
    inFlight -= 1;
    return new Response(jpeg, { headers: { 'content-type': 'image/jpeg', 'content-length': String(jpeg.length) } });
  };
}

const waitFor = async (check) => {
  for (let i = 0; i < 200 && !check(); i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
};

/** A process id nothing is running under. */
function endedPid() {
  for (let pid = 4_000_000; ; pid -= 4) {
    try {
      process.kill(pid, 0);
    } catch (error) {
      if (error.code === 'ESRCH') return pid;
    }
  }
}

describe('photos downloaded during the search', () => {
  // Runs first: the leftovers are cleared before this run's first download.
  it("keep to this run's own folder, and clear only what ended runs left", async () => {
    resetHttpPolicy();
    const stats = { asked: [], most: 0 };
    globalThis.fetch = fakeUpload(stats);
    const root = path.join(os.tmpdir(), 'sma-place-finder-photos');
    const live = path.join(root, String(process.ppid));
    const ended = path.join(root, String(endedPid()));
    const liveExisted = fs.existsSync(live);
    for (const dir of [live, ended]) {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'kept-photo'), 'x');
    }

    const [first, second] = ['Q1', 'Q2'].map(photo);
    const prefetch = startPhotoPrefetch();
    prefetch.add([first]);
    assert.ok(await takeDownloaded(exportAddress(first)));
    assert.ok(fs.existsSync(path.join(live, 'kept-photo')), "the folder of a run still going is left alone");
    assert.ok(!fs.existsSync(ended), 'the folder of an ended run is cleared');

    // Something empties the temp folder mid-run: downloads still keep.
    fs.rmSync(path.join(root, String(process.pid)), { recursive: true, force: true });
    prefetch.add([second]);
    const taken = await takeDownloaded(exportAddress(second));
    assert.ok(taken && taken.buffer.equals(jpeg));
    prefetch.finish([]);
    if (!liveExisted) fs.rmSync(live, { recursive: true, force: true });
  });

  it('come down two at a time, once each, and are there for the save', async () => {
    resetHttpPolicy();
    const stats = { asked: [], most: 0 };
    globalThis.fetch = fakeUpload(stats);
    const photos = ['A', 'B', 'C', 'D', 'E'].map(photo);

    const prefetch = startPhotoPrefetch();
    prefetch.add(photos);
    prefetch.add(photos.slice(0, 2)); // shown again: not asked for twice
    const taken = await Promise.all(photos.map((image) => takeDownloaded(exportAddress(image))));

    assert.equal(stats.asked.length, 5);
    assert.ok(stats.most <= 2, `${stats.most} at once`);
    assert.ok(taken.every((entry) => entry && entry.buffer.equals(jpeg) && entry.contentType === 'image/jpeg'));
  });

  it('after the search, keep only the photos it will save, in the order it saves them', async () => {
    resetHttpPolicy();
    const stats = { asked: [], most: 0 };
    globalThis.fetch = fakeUpload(stats, 40);
    const [f, g, h, i, j, k, extra] = ['F', 'G', 'H', 'I', 'J', 'K', 'X'].map(photo);

    const prefetch = startPhotoPrefetch();
    prefetch.add([f, g, h, i, j, k]);
    // F and G are under way. H and I belonged to places the search dropped;
    // X was never shown but is in the result.
    prefetch.finish([k, f, extra, j]);
    await Promise.all([k, f, extra, j].map((image) => takeDownloaded(exportAddress(image))));

    const names = stats.asked.map((url) => url.split('/').pop());
    assert.deepEqual(names, ['F.jpg', 'G.jpg', 'K.jpg', 'X.jpg', 'J.jpg']);
    assert.equal(await takeDownloaded(exportAddress(h)), undefined, "a dropped place's photo is left to whoever wants it");
  });

  it('move a photo the save is waiting for to the front', async () => {
    resetHttpPolicy();
    const stats = { asked: [], most: 0 };
    globalThis.fetch = fakeUpload(stats, 40);
    const photos = ['P1', 'P2', 'P3', 'P4', 'P5', 'P6'].map(photo);

    const prefetch = startPhotoPrefetch();
    prefetch.add(photos);
    // The save asks for P6, then P4: they come next, in that order.
    const [six, four] = await Promise.all([takeDownloaded(exportAddress(photos[5])), takeDownloaded(exportAddress(photos[3]))]);
    assert.ok(six && four);
    const names = stats.asked.map((url) => url.split('/').pop());
    assert.deepEqual(names.slice(2, 4), ['P6.jpg', 'P4.jpg'], `asked in the order ${names.join(' ')}`);
    prefetch.finish(photos);
  });

  it('are not downloaded again by the save', async () => {
    resetHttpPolicy();
    const stats = { asked: [], most: 0 };
    globalThis.fetch = fakeUpload(stats);
    const photos = ['L', 'M', 'N'].map(photo);

    const prefetch = startPhotoPrefetch();
    prefetch.add(photos.slice(0, 2));
    await Promise.all(photos.slice(0, 2).map((image) => takeDownloaded(exportAddress(image))));
    prefetch.finish([]);
    assert.equal(stats.asked.length, 2);

    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-prefetch-'));
    roots.push(root);
    const place = {
      id: 'node/1', osmType: 'node', osmId: 1, name: 'Toomkirik', categoryLabel: 'Museum', category: 'museum',
      lat: 58.38, lon: 26.72, tags: { name: 'Toomkirik' }, contact: {}, images: photos, travelLinks: [],
      qualityScore: 50, llmProcessed: false, summary: '', osmUrl: '',
    };
    const written = await writePlacesFolder(root, {
      country: 'Estonia', city: 'Tartu', keyword: 'museums', places: [place],
      options: { includeImages: true, includeSummary: false, detailedWriteups: false },
    });

    const uploads = stats.asked.filter((url) => url.includes('upload.wikimedia.org'));
    assert.deepEqual(uploads.map((url) => url.split('/').pop()).sort(), ['L.jpg', 'M.jpg', 'N.jpg'], 'only N came down during the save');
    const saved = fs.readdirSync(path.join(written.path, 'Toomkirik')).filter((name) => name.endsWith('.jpeg'));
    assert.equal(saved.length, 3);
  });
});
