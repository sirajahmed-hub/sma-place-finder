/**
 * Run with: npm test
 *
 * 3 December 2026: overpass-api.de took a minute per Karachi query or refused
 * it, and both other mirrors were down. Searched by tag, Nominatim listed the
 * same museums in about two seconds.
 */
import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';

import { discoverViaNominatim, nominatimTagSearches, tagPairs } from './discovery.ts';
import { resetHttpPolicy } from '../lib/http.ts';
import { resolveKeyword } from '../lib/taxonomy.ts';

describe('tagPairs', () => {
  it('reads a single tag', () => {
    assert.deepEqual(tagPairs('["tourism"="museum"]'), [['tourism', 'museum']]);
  });

  it('reads every value of an alternation', () => {
    assert.deepEqual(tagPairs('["amenity"~"^(bar|pub)$"]'), [['amenity', 'bar'], ['amenity', 'pub']]);
  });

  it('gives nothing for a bare key or a compound selector', () => {
    assert.deepEqual(tagPairs('["historic"]'), []);
    assert.deepEqual(tagPairs('["tourism"="museum"]["museum"~"history|local"]'), []);
  });
});

describe('nominatimTagSearches', () => {
  it('searches museums by their tag alone', () => {
    assert.deepEqual(nominatimTagSearches(resolveKeyword('museums')), [{ category: 'museum', tag: '[tourism=museum]' }]);
  });

  it('gives each requested kind its main tag before any kind its second', () => {
    const searches = nominatimTagSearches(resolveKeyword('restaurants, museums, parks'));
    assert.deepEqual(searches.slice(0, 3).map((search) => search.category), ['restaurant', 'museum', 'park']);
  });

  it('stays within a dozen searches for "all"', () => {
    const searches = nominatimTagSearches(resolveKeyword('all'));
    assert.ok(searches.length > 0 && searches.length <= 12, `${searches.length} searches`);
    assert.equal(new Set(searches.map((search) => search.tag)).size, searches.length, 'no tag twice');
  });

  it('runs none for a keyword that is not a known kind', () => {
    assert.deepEqual(nominatimTagSearches(resolveKeyword('zorbing')), []);
  });
});

describe('discoverViaNominatim', () => {
  const realFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = realFetch;
    resetHttpPolicy();
  });

  it('lists the kind by tag, named places only, under that kind', async () => {
    const asked = [];
    globalThis.fetch = async (input) => {
      const q = new URL(typeof input === 'string' ? input : input.url).searchParams.get('q');
      asked.push(q);
      const body = q === '[tourism=museum]'
        ? [
          { osm_type: 'way', osm_id: 1, lat: '24.8153', lon: '67.0347', name: 'Mohatta Palace', category: 'tourism', type: 'museum', extratags: { wikidata: 'Q3456819' } },
          // Unnamed: Nominatim's display name would only be the street.
          { osm_type: 'node', osm_id: 2, lat: '24.85', lon: '67.02', name: '', display_name: 'Shahrah-e-Faisal, Karachi', category: 'tourism', type: 'museum' },
        ]
        : [];
      return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
    };
    const area = { displayName: 'Karachi', city: 'Karachi Division', country: 'Pakistan', lat: 24.86, lon: 67.01, bbox: [24.42, 66.28, 25.67, 67.58] };
    const places = await discoverViaNominatim('museums', area, 23, resolveKeyword('museums'));

    // The free-text search is bounded to the city, so the city is not in it:
    // "cafeterias Paris" found cafés named after Paris (4 December 2026).
    assert.deepEqual(asked, ['[tourism=museum]', 'museums']);
    assert.deepEqual(places.map((place) => place.name), ['Mohatta Palace']);
    assert.equal(places[0].category, 'museum');
    assert.equal(places[0].tags.wikidata, 'Q3456819');
    assert.equal(places[0].id, 'way/1', 'the same id Overpass gives, so the two merge');
  });
});
