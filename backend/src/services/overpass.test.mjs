/** Run with: npm test */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { dedupePlaces, mergeSelectors } from './overpass.ts';
import { resolveKeyword } from '../lib/taxonomy.ts';

describe('mergeSelectors', () => {
  it('collapses several values on one key into a single term', () => {
    assert.deepEqual(
      mergeSelectors(['["amenity"="cafe"]', '["amenity"~"^(bar|pub)$"]']),
      ['["amenity"~"^(cafe|bar|pub)$"]'],
    );
  });

  it('keeps a lone value as an equality match rather than a regex', () => {
    assert.deepEqual(mergeSelectors(['["amenity"="cafe"]']), ['["amenity"="cafe"]']);
  });

  it('drops duplicates that appear in more than one category', () => {
    // "university" is both its own category and part of the college group.
    assert.deepEqual(
      mergeSelectors(['["amenity"="university"]', '["amenity"~"^(college|university)$"]']),
      ['["amenity"~"^(university|college)$"]'],
    );
  });

  it('lets a presence selector subsume the values for that key', () => {
    assert.deepEqual(
      mergeSelectors(['["historic"="castle"]', '["historic"]']),
      ['["historic"]'],
    );
  });

  it('keeps separate keys separate, in the order first seen', () => {
    assert.deepEqual(
      mergeSelectors(['["tourism"="museum"]', '["amenity"="cafe"]', '["tourism"="zoo"]']),
      ['["tourism"~"^(museum|zoo)$"]', '["amenity"="cafe"]'],
    );
  });

  it('passes compound selectors through untouched', () => {
    // Merging this into ["tourism"] would widen it to every museum.
    const compound = '["tourism"="museum"]["museum"~"history|local"]';
    assert.deepEqual(mergeSelectors([compound]), [compound]);
    assert.deepEqual(
      mergeSelectors(['["tourism"="zoo"]', compound]),
      ['["tourism"="zoo"]', compound],
    );
  });

  it('passes an unanchored regex through rather than mis-parsing it', () => {
    const loose = '["cuisine"~"coffee_shop"]';
    assert.deepEqual(mergeSelectors([loose]), [loose]);
  });

  it('leaves an empty list alone', () => {
    assert.deepEqual(mergeSelectors([]), []);
  });

  it('asks for every value "all" resolves to, in far fewer statements', () => {
    const selectors = resolveKeyword('all').selectors;
    const merged = mergeSelectors(selectors);
    assert.ok(merged.length < selectors.length / 2, 'should more than halve the statement count');

    // Nothing may be narrowed away. A merged term covers a value when it lists
    // it, or when it asks for the whole key -- ["office"] already matches every
    // office, so it subsumes ["office"~"^(financial|insurance)$"].
    const asked = (list) => {
      const byKey = new Map();
      for (const selector of list) {
        const simple = /^\["([a-z_:]+)"(?:="([^"]+)"|~"\^\(([^)]+)\)\$")?\]$/.exec(selector);
        if (!simple) continue;
        const [, key, single, alternatives] = simple;
        const entry = byKey.get(key) ?? { presence: false, values: new Set() };
        if (single !== undefined) entry.values.add(single);
        else if (alternatives !== undefined) for (const v of alternatives.split('|')) entry.values.add(v);
        else entry.presence = true;
        byKey.set(key, entry);
      }
      return byKey;
    };

    const before = asked(selectors);
    const after = asked(merged);
    for (const [key, entry] of before) {
      const now = after.get(key);
      assert.ok(now, `merged query dropped the "${key}" key entirely`);
      if (now.presence) continue; // asks for more than before, not less
      for (const value of entry.values) {
        assert.ok(now.values.has(value), `merged query lost ${key}=${value}`);
      }
    }
  });
});

it('asks Overpass for named places only', async () => {
  // Parks in Barcelona: the 150-element limit was filled by unnamed
  // playgrounds, and only one named park came back.
  const { buildOverpassQuery } = await import('./overpass.ts');
  const { resolveKeyword } = await import('../lib/taxonomy.ts');
  const query = buildOverpassQuery(resolveKeyword('parks'), { areaId: 3600347950, bbox: [41.3, 2.05, 41.47, 2.23] }, 150);
  for (const line of query.split('\n').filter((l) => l.trim().startsWith('nwr'))) {
    assert.ok(line.includes('["name"]'), `unnamed elements would fill the limit: ${line}`);
  }
});

describe('dedupePlaces across sources', () => {
  const place = (name, lat, lon, tags = {}, source = 'overpass') => ({
    id: `${source}/${name}`, osmType: 'node', osmId: 1, name, lat, lon,
    tags: { name, ...tags }, category: 'museum', categoryLabel: 'Museum', source,
  });

  it('merges records of one Wikidata item and keeps the specific name', () => {
    // Karachi, 3 December 2026: an OSM node named just "museum" was listed
    // beside Wikidata's record of the same Pakistan Maritime Museum.
    const merged = dedupePlaces([
      place('museum', 24.8869931, 67.0890607, { wikidata: 'Q2157417', tourism: 'attraction', 'addr:street': 'Karsaz Service Road' }, 'nominatim'),
      place('Pakistan Maritime Museum', 24.88609, 67.08994, { wikidata: 'Q2157417' }, 'wikidata'),
    ]);
    assert.equal(merged.length, 1);
    assert.equal(merged[0].name, 'Pakistan Maritime Museum');
    assert.equal(merged[0].tags['addr:street'], 'Karsaz Service Road');
  });

  it('names a bare "museum" after its Wikipedia article', () => {
    const [only] = dedupePlaces([place('museum', 24.88, 67.08, { wikipedia: 'en:Pakistan Maritime Museum' })]);
    assert.equal(only.name, 'Pakistan Maritime Museum');
  });

  it('keeps chain branches that share a brand item apart', () => {
    const branches = dedupePlaces([
      place('Cafe One', 24.80, 67.00, { wikidata: 'Q1', brand: 'Cafe' }),
      place('Cafe Two', 24.81, 67.01, { wikidata: 'Q1', brand: 'Cafe' }),
    ]);
    assert.equal(branches.length, 2);
  });

  it('keeps far-apart records of one item apart', () => {
    const far = dedupePlaces([
      place('Museum A', 24.80, 67.00, { wikidata: 'Q9' }),
      place('Museum B', 25.10, 67.30, { wikidata: 'Q9' }),
    ]);
    assert.equal(far.length, 2);
  });
});

describe('a busy Overpass mirror', () => {
  const area = { displayName: 'Karachi', city: 'Karachi', country: 'Pakistan', lat: 24.86, lon: 67.01, areaId: 3606080948, bbox: [24.42, 66.28, 25.67, 67.58] };
  const museum = { type: 'node', id: 1, lat: 24.8153, lon: 67.0347, tags: { name: 'Mohatta Palace', tourism: 'museum' } };
  const realFetch = globalThis.fetch;

  it('is asked again when it turns the query away at once', async () => {
    // 3 December 2026: overpass-api.de refused a Karachi query in half a
    // second, at capacity, while both other mirrors had no database at all.
    const { resetOverpassHealth, searchOverpass, setBusyRetryDelays } = await import('./overpass.ts');
    resetOverpassHealth();
    setBusyRetryDelays([10, 10]);
    const asks = new Map();
    globalThis.fetch = async (input) => {
      const host = new URL(typeof input === 'string' ? input : input.url).host;
      asks.set(host, (asks.get(host) ?? 0) + 1);
      if (host !== 'overpass-api.de') {
        return new Response('<?xml version="1.0"?><html>runtime error: open64: 2 No such file or directory</html>', { status: 200 });
      }
      return asks.get(host) === 1
        ? new Response('This Overpass API server is currently at capacity.', { status: 502 })
        : new Response(JSON.stringify({ elements: [museum] }), { status: 200 });
    };
    try {
      const { places } = await searchOverpass(resolveKeyword('museums'), area, 10);
      assert.deepEqual(places.map((place) => place.name), ['Mohatta Palace']);
      assert.equal(asks.get('overpass-api.de'), 2);
    } finally {
      globalThis.fetch = realFetch;
      setBusyRetryDelays([3_000, 6_000, 10_000, 15_000]);
      resetOverpassHealth();
    }
  });

  it('is not asked again after a slow failure', async () => {
    const { resetOverpassHealth, searchOverpass, setBusyRetryDelays } = await import('./overpass.ts');
    resetOverpassHealth();
    setBusyRetryDelays([10, 10]);
    let asks = 0;
    globalThis.fetch = async (input) => {
      const host = new URL(typeof input === 'string' ? input : input.url).host;
      if (host !== 'overpass-api.de') return new Response('<html>down</html>', { status: 200 });
      asks += 1;
      // A gateway timeout that took its time: the query ran and failed.
      await new Promise((resolve) => setTimeout(resolve, 5_100));
      return new Response('Gateway Timeout', { status: 504 });
    };
    try {
      await assert.rejects(searchOverpass(resolveKeyword('museums'), area, 10), /No OpenStreetMap server answered/);
      assert.equal(asks, 1);
    } finally {
      globalThis.fetch = realFetch;
      setBusyRetryDelays([3_000, 6_000, 10_000, 15_000]);
      resetOverpassHealth();
    }
  });
});

describe('dedupePlaces across names', () => {
  const place = (name, lat, lon, tags = {}, source = 'overpass', category = 'museum') => ({
    id: `${source}/${name}`, osmType: 'node', osmId: 1, name, lat, lon,
    tags: { name, ...tags }, category, categoryLabel: 'Museum', source,
  });

  it('merges one museum listed under two names, keeping the fuller one', () => {
    // Karachi, 3 December 2026, with positions as each source gives them.
    const merged = dedupePlaces([
      place('PAF Museum', 24.872, 67.0974, { wikidata: 'Q7118096' }, 'wikidata'),
      place('Pakistan Air Force Museum', 24.8698102, 67.0947496),
      place('MagnifiScience Centre', 24.846389, 67.002778, { wikidata: 'Q111602905' }, 'wikidata'),
      place('TDF MagnifiScience Centre', 24.8467603, 67.0029824),
      place('National Museum of Pakistan', 24.85261, 67.01791, { wikidata: 'Q1967486' }),
      place('National Museum', 24.8527107, 67.0176137),
    ]);
    assert.deepEqual(merged.map((p) => p.name).sort(), [
      'National Museum of Pakistan', 'Pakistan Air Force Museum', 'TDF MagnifiScience Centre',
    ]);
    const paf = merged.find((p) => p.name === 'Pakistan Air Force Museum');
    assert.equal(paf.tags.wikidata, 'Q7118096', 'the Wikidata link survives the merge');
    assert.equal(paf.tags.alt_name, 'PAF Museum', 'the other name is kept for photo matching');
  });

  it('keeps neighbours whose names only overlap apart', () => {
    const kept = dedupePlaces([
      place('National History Museum', 24.874837, 67.0252209),
      place('Karachi Zoo Museum', 24.8753015, 67.0248193),
      place('Quaid-e-Azam House', 24.8457, 67.0322, { wikidata: 'Q7268481' }, 'wikidata'),
      place('Aiwan-e-Nawadrat-e-Quaid-i-Azam', 24.8459, 67.0320, { wikidata: 'Q122169101' }, 'wikidata'),
    ]);
    assert.equal(kept.length, 4);
  });

  it('keeps two Wikidata items apart however alike their names', () => {
    const kept = dedupePlaces([
      place('Frere Hall', 24.8475, 67.0331, { wikidata: 'Q1' }, 'wikidata'),
      place('Frere Hall Library', 24.8476, 67.0332, { wikidata: 'Q2' }, 'wikidata'),
    ]);
    assert.equal(kept.length, 2);
  });

  it('keeps a generic name apart unless it is next door', () => {
    const near = dedupePlaces([place('City Museum', 24.80, 67.00), place('Old City Museum', 24.8005, 67.00)]);
    assert.equal(near.length, 1, '55 m apart');
    const far = dedupePlaces([place('City Museum', 24.80, 67.00), place('Old City Museum', 24.803, 67.00)]);
    assert.equal(far.length, 2, '330 m apart');
  });

  it('merges one map element that two sources name differently', () => {
    // Tartu, 4 December 2026: Overpass gave the local name, Nominatim (asked in
    // English) the English one, under the same id.
    const element = (name, tags, source) => ({
      id: 'relation/6109929', osmType: 'relation', osmId: 6109929, name, lat: 58.3946, lon: 26.7491,
      tags: { name, ...tags }, category: 'museum', categoryLabel: 'Museum', source,
    });
    const merged = dedupePlaces([
      element('Eesti Rahva Muuseum', { tourism: 'museum', website: 'https://www.erm.ee', 'name:en': 'Estonian National Museum' }, 'overpass'),
      element('Estonian National Museum', {}, 'nominatim'),
    ]);
    assert.equal(merged.length, 1);
    assert.equal(merged[0].name, 'Eesti Rahva Muuseum', 'the fuller record leads');
    assert.equal(merged[0].tags['name:en'], 'Estonian National Museum');
    assert.equal(merged[0].tags.alt_name, undefined, 'the English name is already one of its names');

    const unnamed = dedupePlaces([
      element('Eesti Rahva Muuseum', { tourism: 'museum', website: 'https://www.erm.ee' }, 'overpass'),
      element('Estonian National Museum', {}, 'nominatim'),
    ]);
    assert.equal(unnamed.length, 1);
    assert.equal(unnamed[0].tags.alt_name, 'Estonian National Museum', 'kept for matching photos');
  });

  it('keeps chain branches apart', () => {
    const kept = dedupePlaces([
      place('Espresso', 24.80, 67.00, { amenity: 'cafe' }, 'overpass', 'cafe'),
      place('Espresso Clifton', 24.801, 67.00, { amenity: 'cafe' }, 'overpass', 'cafe'),
    ]);
    assert.equal(kept.length, 2);
  });
});

describe('stopping an Overpass search', () => {
  const area = { displayName: 'Karachi', city: 'Karachi', country: 'Pakistan', lat: 24.86, lon: 67.01, areaId: 3606080948, bbox: [24.42, 66.28, 25.67, 67.58] };
  const realFetch = globalThis.fetch;

  it('drops a busy mirror the moment the caller stops waiting', async () => {
    const { resetOverpassHealth, searchOverpass, setBusyRetryDelays, OverpassError } = await import('./overpass.ts');
    resetOverpassHealth();
    setBusyRetryDelays([200, 200, 200, 200, 200, 200]);
    let asks = 0;
    globalThis.fetch = async (input) => {
      const host = new URL(typeof input === 'string' ? input : input.url).host;
      if (host !== 'overpass-api.de') return new Response('<html>runtime error</html>', { status: 200 });
      asks += 1;
      return new Response('This Overpass API server is currently at capacity.', { status: 502 });
    };
    const stop = new AbortController();
    try {
      const search = searchOverpass(resolveKeyword('museums'), area, 10, stop.signal);
      setTimeout(() => stop.abort(new OverpassError('did not answer within 45 s')), 300);
      await assert.rejects(search, /did not answer within 45 s/);
      const asksAtStop = asks;
      await new Promise((resolve) => setTimeout(resolve, 2_500));
      assert.equal(asks, asksAtStop, 'no ask after the stop');
    } finally {
      globalThis.fetch = realFetch;
      setBusyRetryDelays([3_000, 6_000, 10_000, 15_000]);
      resetOverpassHealth();
    }
  });
});
