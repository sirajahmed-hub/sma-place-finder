/**
 * Run with: npm test
 *
 * 4 December 2026: saving 79 Tokyo places took 11 minutes, almost all of it
 * downloading photos at up to 3840 px over a 1.7 MB/s line. Wikimedia's own
 * 1920 px copies of the same photos were a quarter of the bytes.
 */
import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';

import { config } from '../config.ts';
import { exportPhotoUrl } from './images.ts';
import { collectSources, imageSourceAsked } from './search.ts';

describe('exportPhotoUrl', () => {
  it('fetches the 1920 px copy of a wider original', () => {
    assert.equal(
      exportPhotoUrl({
        downloadUrl: 'https://upload.wikimedia.org/wikipedia/commons/a/a5/Sega_Joypolis_Odaiba.jpg?utm_source=en.wikipedia.org&utm_content=original',
        width: 3000,
      }, 1920),
      'https://upload.wikimedia.org/wikipedia/commons/thumb/a/a5/Sega_Joypolis_Odaiba.jpg/1920px-Sega_Joypolis_Odaiba.jpg',
    );
  });

  it('scales from the original when the address is already the 3840 px copy, on either host', () => {
    // Half of the Tokyo photos were addressed on thumb.wikimedia.org.
    assert.equal(
      exportPhotoUrl({
        downloadUrl: 'https://thumb.wikimedia.org/wikipedia/commons/thumb/4/4f/Joypolis%2C_Decks.jpg/3840px-Joypolis%2C_Decks.jpg?utm_source=x',
        width: 5000,
      }, 1920),
      'https://upload.wikimedia.org/wikipedia/commons/thumb/4/4f/Joypolis%2C_Decks.jpg/1920px-Joypolis%2C_Decks.jpg',
    );
  });

  it('keeps a photo that is not wider than the limit', () => {
    const image = { downloadUrl: 'https://upload.wikimedia.org/wikipedia/commons/a/a5/Small.jpg', width: 1800 };
    assert.equal(exportPhotoUrl(image, 1920), image.downloadUrl);
  });

  it('keeps the photo when no smaller standard copy exists', () => {
    // A 2000 px limit rounds up to Wikimedia's 3840 px copy, no smaller than this photo.
    const image = { downloadUrl: 'https://upload.wikimedia.org/wikipedia/commons/a/a5/Wide.jpg', width: 3000 };
    assert.equal(exportPhotoUrl(image, 2000), image.downloadUrl);
  });

  it('keeps what Wikimedia does not scale to a plain copy, and other hosts', () => {
    for (const downloadUrl of [
      'https://upload.wikimedia.org/wikipedia/commons/1/1f/Scan.tif',
      'https://live.staticflickr.com/1/2_3_o.jpg',
    ]) {
      assert.equal(exportPhotoUrl({ downloadUrl, width: 9000 }, 1920), downloadUrl);
    }
  });

  it('keeps every photo at the size found when the limit is 0, or the width unknown', () => {
    const image = { downloadUrl: 'https://upload.wikimedia.org/wikipedia/commons/a/a5/Big.jpg', width: 6000 };
    assert.equal(exportPhotoUrl(image, 0), image.downloadUrl);
    assert.equal(exportPhotoUrl({ downloadUrl: image.downloadUrl }, 1920), image.downloadUrl);
  });
});

describe('imageSourceAsked', () => {
  const saved = {
    wikipediaImages: config.images.wikipediaImages,
    openverseEnabled: config.openverseEnabled,
    flickrApiKey: config.images.flickrApiKey,
  };
  afterEach(() => {
    config.images.wikipediaImages = saved.wikipediaImages;
    config.openverseEnabled = saved.openverseEnabled;
    config.images.flickrApiKey = saved.flickrApiKey;
  });

  it('lists the Wikipedia sources and Openverse only when switched on', () => {
    config.images.wikipediaImages = false;
    config.openverseEnabled = false;
    assert.equal(imageSourceAsked('wikipedia'), false);
    assert.equal(imageSourceAsked('wikipedia-article'), false);
    assert.equal(imageSourceAsked('openverse'), false);
    config.images.wikipediaImages = true;
    config.openverseEnabled = true;
    assert.equal(imageSourceAsked('wikipedia'), true);
    assert.equal(imageSourceAsked('openverse'), true);
  });

  it('lists a keyed source only when its key is set', () => {
    config.images.flickrApiKey = '';
    assert.equal(imageSourceAsked('flickr'), false);
    config.images.flickrApiKey = 'abc';
    assert.equal(imageSourceAsked('flickr'), true);
  });

  it('always lists the Commons and Wikidata lookups', () => {
    for (const key of ['wikidata', 'commons', 'commons-category', 'commons-geo']) {
      assert.equal(imageSourceAsked(key), true, key);
    }
  });
});

describe('collectSources', () => {
  const place = (images) => ({ name: 'Joypolis', osmUrl: 'https://www.openstreetmap.org/way/1', images });
  const discovery = (sources) => sources.filter((s) => s.kind === 'discovery').map((s) => s.label);

  it('lists only the place finders that answered', () => {
    // 4 December 2026, Tokyo: Overpass and Wikidata both timed out.
    assert.deepEqual(discovery(collectSources([], true, { overpass: false, wikidata: false })), ['Nominatim Geocoding']);
    assert.deepEqual(
      discovery(collectSources([], true, { overpass: true, wikidata: true })),
      ['OpenStreetMap Overpass', 'Wikidata SPARQL', 'Nominatim Geocoding'],
    );
  });

  it('names the Commons photos the same whichever lookup came first', () => {
    const sources = collectSources(
      [place([{ source: 'commons-geo' }, { source: 'commons' }])],
      true,
      { overpass: true, wikidata: true },
    );
    assert.deepEqual(sources.filter((s) => s.kind === 'image').map((s) => s.label), ['Wikimedia Commons']);
  });
});
