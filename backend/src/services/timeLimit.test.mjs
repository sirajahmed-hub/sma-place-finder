/**
 * Run with: npm test
 *
 * 4 December 2026: a Paris search for "amusement park, cafe, historical
 * sites" found 1,787 places and would have run 30-40 minutes. Photo lookups
 * now go best place first and stop once the search has its places, ask for
 * fewer photo details per place, and "amusement park" no longer means every
 * park. (A 2-minute time limit was tried the same day and removed: it left
 * out places the search had found.)
 */
import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';

import { resolveKeyword } from '../lib/taxonomy.ts';
import { resetHttpPolicy } from '../lib/http.ts';
import { commonsFilesViaGateway, fetchImagesForPlaces } from './images.ts';

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

const imageinfoPage = (title, width) => ({
  title,
  imageinfo: [{
    url: `https://upload.wikimedia.org/wikipedia/commons/a/ab/${encodeURIComponent(title.replace(/^File:/, ''))}`,
    width,
    height: Math.round(width * 0.66),
    mime: 'image/jpeg',
  }],
});

describe('requests queued for a blocked Commons host', () => {
  it('give up as soon as the first one finds it blocked', async () => {
    // Runs first in this file: Commons is not yet known to be blocked.
    resetHttpPolicy();
    let commons = 0;
    let gateway = 0;
    globalThis.fetch = async (url) => {
      const { hostname, searchParams } = new URL(String(url));
      if (hostname === 'api.wikimedia.org') {
        gateway += 1;
        return Response.json({ pages: [{ key: `File:Queued_${gateway}.jpg` }] });
      }
      if (hostname === 'commons.wikimedia.org') {
        commons += 1;
        throw new TypeError('fetch failed');
      }
      const pages = Object.fromEntries(searchParams.get('titles').split('|').map((title, i) => [String(-1 - i), imageinfoPage(title, 3000)]));
      return Response.json({ query: { pages } });
    };

    const found = await Promise.all([1, 2, 3, 4].map(() => commonsFilesViaGateway('Tartu', 1, 'commons')));
    assert.deepEqual(found.map((images) => images.length), [1, 1, 1, 1], 'every photo still arrives through Wikipedia');
    // The first lookup's own two tries; the three queued behind it never went out.
    assert.equal(commons, 2);
  });
});

/** Gateway search finds `names`; Wikipedia answers imageinfo, logging which titles were described. */
function fakeGatewaySearch(names, described) {
  return async (url) => {
    const { hostname, searchParams } = new URL(String(url));
    if (hostname === 'api.wikimedia.org') {
      return Response.json({ pages: names.map((name) => ({ key: `File:${name}.jpg` })) });
    }
    if (hostname === 'commons.wikimedia.org') throw new TypeError('fetch failed');
    const titles = searchParams.get('titles').split('|');
    if (searchParams.get('iiprop').includes('extmetadata')) described.push(...titles);
    const pages = Object.fromEntries(titles.map((title, i) => [String(-1 - i), imageinfoPage(title, title.includes('Small') ? 800 : 3000)]));
    return Response.json({ query: { pages } });
  };
}

describe("a place's own Commons category", () => {
  it('is not described during the search, and its small files are dropped', async () => {
    resetHttpPolicy();
    const described = [];
    globalThis.fetch = fakeGatewaySearch(['Cat_Small_1', 'Cat_Big_1', 'Cat_Small_2', 'Cat_Big_2', 'Cat_Big_3', 'Cat_Big_4'], described);

    const images = await commonsFilesViaGateway('incategory:"Jardin du Luxembourg"', 2, 'commons-category');
    assert.deepEqual(described, []);
    assert.deepEqual(images.map((image) => image.title), ['Cat Big 1.jpg', 'Cat Big 2.jpg', 'Cat Big 3.jpg', 'Cat Big 4.jpg']);
    assert.ok(images.every((image) => image.credit === undefined && image.license === undefined));
  });
});

describe('photos found by name or position', () => {
  it('are sized first, and only the files big enough to use are described', async () => {
    resetHttpPolicy();
    const described = [];
    globalThis.fetch = fakeGatewaySearch(['Near_Small_1', 'Near_Big_1', 'Near_Small_2', 'Near_Big_2', 'Near_Small_3', 'Near_Big_3'], described);

    const images = await commonsFilesViaGateway('nearcoord:500m,48.84,2.33 Luxembourg', 6, 'commons-geo');
    assert.deepEqual(described, ['File:Near Big 1.jpg', 'File:Near Big 2.jpg', 'File:Near Big 3.jpg']);
    assert.equal(images.length, 3);
  });

  it('are described straight away when there are only a few', async () => {
    resetHttpPolicy();
    const described = [];
    globalThis.fetch = fakeGatewaySearch(['Few_Small_1', 'Few_Big_1'], described);

    const images = await commonsFilesViaGateway('nearcoord:500m,48.85,2.34 Pantheon', 2, 'commons-geo');
    assert.deepEqual(described, ['File:Few Small 1.jpg', 'File:Few Big 1.jpg']);
    assert.deepEqual(images.map((image) => image.title), ['Few Big 1.jpg']);
  });
});

describe('fillPhotoCredits', () => {
  it('credits photos taken without credits, in batches, place by place', async () => {
    resetHttpPolicy();
    const asked = [];
    globalThis.fetch = async (url) => {
      const { hostname, searchParams } = new URL(String(url));
      if (hostname === 'commons.wikimedia.org') throw new TypeError('fetch failed');
      const titles = searchParams.get('titles').split('|');
      asked.push(titles.length);
      const pages = Object.fromEntries(titles.map((title, i) => [String(-1 - i), {
        title,
        imageinfo: [{ extmetadata: { Artist: { value: `<a href="#">Author of ${title}</a>` }, LicenseShortName: { value: 'CC BY-SA 4.0' } } }],
      }]));
      return Response.json({ query: { pages } });
    };
    const photo = (name, extra = {}) => ({
      url: 'u', downloadUrl: 'u', thumbUrl: 'u', width: 3000, height: 2000, source: 'commons-category',
      title: `${name}.jpg`, sourcePage: `https://commons.wikimedia.org/wiki/File:${encodeURIComponent(name.replace(/ /g, '_'))}.jpg`, ...extra,
    });
    const lists = Array.from({ length: 9 }, (_, p) => Array.from({ length: 10 }, (_, i) => photo(`Place ${p} photo ${i}`)));
    // Already credited, or not a Wikimedia file: left as they are.
    lists[0].push(photo('Credited', { credit: 'Someone', license: 'CC0' }));
    lists[0].push({ ...photo('Openverse'), source: 'openverse' });

    const { fillPhotoCredits } = await import('./images.ts');
    await Promise.all(fillPhotoCredits(lists));
    assert.equal(lists[3][7].credit, 'Author of File:Place 3 photo 7.jpg');
    assert.equal(lists[8][9].license, 'CC BY-SA 4.0');
    assert.equal(lists[0][10].credit, 'Someone');
    assert.equal(lists[0][11].credit, undefined);
    // 90 files, whole places of 10 at a time, 40 to a request.
    assert.deepEqual(asked, [40, 40, 10]);
  });
});

describe('fetchImagesForPlaces, best first', () => {
  const places = Array.from({ length: 30 }, (_, i) => ({
    id: `node/${i}`,
    name: `Place ${i}`,
    lat: 48.85,
    lon: 2.35,
    category: 'park',
    tags: { wikidata: `Q${1000 + i}` },
  }));

  function fakeWikimedia(calls) {
    return async (url) => {
      const { hostname, searchParams } = new URL(String(url));
      if (hostname === 'www.wikidata.org') {
        const ids = searchParams.get('ids').split('|');
        calls.push(ids.length);
        const entities = Object.fromEntries(ids.map((id) => [id, {
          claims: { P18: [{ mainsnak: { datavalue: { value: `Photo of ${id}.jpg` } } }] },
        }]));
        return Response.json({ entities });
      }
      if (hostname === 'commons.wikimedia.org') throw new TypeError('fetch failed');
      const titles = (searchParams.get('titles') ?? '').split('|').filter(Boolean);
      const pages = Object.fromEntries(titles.map((title, i) => [String(-1 - i), imageinfoPage(title, 3000)]));
      return Response.json({ query: { pages } });
    };
  }

  it('stops once enough places have a photo', async () => {
    resetHttpPolicy();
    const calls = [];
    globalThis.fetch = fakeWikimedia(calls);
    const lookedUp = new Set();
    const found = await fetchImagesForPlaces(places, { city: 'Paris', country: 'France', perPlace: 1, enough: 5, lookedUp });
    // One group of 24 was enough; the last 6 places were never asked about.
    assert.deepEqual(calls, [24]);
    assert.equal(lookedUp.size, 24);
    assert.ok(!lookedUp.has('node/29'));
    assert.equal(found.size, 24);
  });

  it('looks up every place when no number is set', async () => {
    resetHttpPolicy();
    const calls = [];
    globalThis.fetch = fakeWikimedia(calls);
    const lookedUp = new Set();
    const found = await fetchImagesForPlaces(places, { city: 'Paris', country: 'France', perPlace: 1, lookedUp });
    assert.equal(lookedUp.size, 30);
    assert.equal(found.size, 30);
  });

  it('shows each group as it finishes, and can stop between groups', async () => {
    resetHttpPolicy();
    const calls = [];
    globalThis.fetch = fakeWikimedia(calls);
    const shown = [];
    const found = await fetchImagesForPlaces(places, {
      city: 'Paris', country: 'France', perPlace: 1,
      onGroup: (group) => shown.push(group.map(({ place, images }) => [place.id, images.length])),
      stop: () => shown.length >= 1,
    });
    assert.deepEqual(calls, [24], 'the second group was never asked about');
    assert.equal(shown.length, 1);
    assert.equal(shown[0].length, 24);
    assert.ok(shown[0].every(([, count]) => count === 1));
    assert.equal(found.size, 24);
  });

  it('reuses an earlier lookup of the same place, not of one that changed since', async () => {
    resetHttpPolicy();
    const calls = [];
    globalThis.fetch = fakeWikimedia(calls);
    const known = new Map();
    let groups = 0;
    await fetchImagesForPlaces(places, {
      city: 'Paris', country: 'France', perPlace: 1, known, stop: () => groups >= 1, onGroup: () => { groups += 1; },
    });
    assert.equal(known.size, 24);

    calls.length = 0;
    const lookedUp = new Set();
    const found = await fetchImagesForPlaces(places, { city: 'Paris', country: 'France', perPlace: 1, known, lookedUp });
    assert.deepEqual(calls, [6], 'only the six not looked up before');
    assert.equal(found.size, 30);
    assert.equal(lookedUp.size, 30);
    assert.equal(found.get('node/3')[0].title, 'Photo of Q1003.jpg');

    // Given an item of its own since, a place is looked up again.
    calls.length = 0;
    const linked = places.map((place, i) => (i === 0 ? { ...place, tags: { wikidata: 'Q999' } } : place));
    const again = await fetchImagesForPlaces(linked, { city: 'Paris', country: 'France', perPlace: 1, known });
    assert.deepEqual(calls, [1]);
    assert.equal(again.get('node/0')[0].title, 'Photo of Q999.jpg');
  });
});

describe('places found while a search goes on', () => {
  it('are sent to each poll from where the last one stopped', async () => {
    const { createProgress, progressSince, showFound } = await import('./progress.ts');
    const place = (id) => ({ id, name: id });
    const watched = createProgress(undefined, { showPlaces: true });
    showFound(watched, [place('a'), place('b')]);
    showFound(watched, [place('c')]);
    assert.deepEqual(progressSince(watched, 0).found.map((p) => p.id), ['a', 'b', 'c']);
    const later = progressSince(watched, 2);
    assert.deepEqual(later.found.map((p) => p.id), ['c']);
    assert.equal(later.foundCount, 3);
    assert.equal(progressSince(watched, 9).found.length, 0);

    // A batch's rows send their progress whole: they keep no places.
    const batchRow = createProgress();
    showFound(batchRow, [place('a')]);
    assert.equal(batchRow.found, undefined);
  });
});

describe('resolveKeyword', () => {
  it('reads "amusement park" as amusement parks, not every park', () => {
    assert.deepEqual(resolveKeyword('amusement park').categories.map((c) => c.id), ['amusement']);
    assert.deepEqual(resolveKeyword('theme parks').categories.map((c) => c.id), ['amusement']);
    assert.deepEqual(
      resolveKeyword('amusement park, cafe, historical sites').categories.map((c) => c.id),
      ['amusement', 'cafe', 'historic'],
    );
  });

  it('still reads "parks" as parks', () => {
    assert.deepEqual(resolveKeyword('parks').categories.map((c) => c.id), ['park']);
  });
});

describe('a branch of a chain', () => {
  it('ranks below the city\'s own places, unless it has an item of its own', async () => {
    const { informationScore, isChainBranch } = await import('./overpass.ts');
    // Tagged as OSM tags a Paris Starbucks and an independent café.
    const starbucks = {
      id: 'node/1', osmType: 'node', name: 'Starbucks', lat: 48.87, lon: 2.33, category: 'cafe',
      tags: {
        name: 'Starbucks', amenity: 'cafe', brand: 'Starbucks', 'brand:wikidata': 'Q37158', 'brand:wikipedia': 'en:Starbucks',
        cuisine: 'coffee_shop', opening_hours: 'Mo-Su 07:00-21:00', website: 'https://www.starbucks.fr', phone: '+33 1 00 00 00 00',
        'addr:street': 'Rue de Rivoli', 'addr:housenumber': '1', 'addr:postcode': '75001', 'addr:city': 'Paris',
        takeaway: 'yes', wheelchair: 'yes', internet_access: 'wlan', outdoor_seating: 'no',
      },
    };
    const palette = {
      id: 'node/2', osmType: 'node', name: 'La Palette', lat: 48.855, lon: 2.336, category: 'cafe',
      tags: { name: 'La Palette', amenity: 'cafe', website: 'https://www.cafelapaletteparis.com', 'addr:street': 'Rue de Seine', opening_hours: 'Mo-Su 08:00-02:00' },
    };
    assert.ok(isChainBranch(starbucks));
    assert.ok(!isChainBranch(palette));
    assert.ok(informationScore(palette) > informationScore(starbucks));
    assert.ok(!isChainBranch({ ...starbucks, tags: { ...starbucks.tags, wikidata: 'Q123' } }), 'a branch notable in itself');
  });
});
