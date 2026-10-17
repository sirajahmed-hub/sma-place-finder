/**
 * Run with: npm test
 *
 * Tokyo Metropolis runs out to the Ogasawara islands, so its bounding box
 * spans 16 degrees of ocean and every Overpass and Wikidata query on it timed
 * out: a five-city Japan batch of 17 October 2026 found 0 places everywhere.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { __testing } from './geocode.ts';
import { buildOverpassQuery } from './overpass.ts';
import { resolveKeyword } from '../lib/taxonomy.ts';

const { toGeoArea } = __testing;

/** Nominatim's answer for Tokyo, boundingbox as [south, north, west, east]. */
const TOKYO = {
  lat: '35.6768601',
  lon: '139.7638947',
  boundingbox: ['20.2145811', '35.8984245', '135.8536855', '154.205541'],
  osm_type: 'relation',
  osm_id: 1543125,
  display_name: 'Tokyo, Japan',
  address: { city: 'Tokyo', country: 'Japan', country_code: 'jp' },
};

const BARCELONA = {
  lat: '41.3828939',
  lon: '2.1774322',
  boundingbox: ['41.3170353', '41.4679135', '2.0524977', '2.2283555'],
  osm_type: 'relation',
  osm_id: 347950,
  display_name: 'Barcelona, Spain',
  address: { city: 'Barcelona', country: 'Spain', country_code: 'es' },
};

describe('toGeoArea', () => {
  it('cuts a boundary far larger than a city down to the area round its centre', () => {
    const area = toGeoArea(TOKYO, 'Tokyo', 'japan');
    assert.equal(area.clipped, true);
    const [south, west, north, east] = area.bbox;
    assert.ok(north - south <= 1.5 + 1e-9 && east - west <= 1.5 + 1e-9, `box ${area.bbox}`);
    assert.ok(south < 35.68 && north > 35.68 && west < 139.76 && east > 139.76, 'keeps the centre');
    assert.equal(area.areaId, 3_600_000_000 + 1543125, 'keeps the boundary itself');
  });

  it('leaves an ordinary city alone', () => {
    const area = toGeoArea(BARCELONA, 'Barcelona', 'Spain');
    assert.equal(area.clipped, undefined);
    assert.deepEqual(area.bbox, [41.3170353, 2.0524977, 41.4679135, 2.2283555]);
  });
});

describe('buildOverpassQuery with a clipped area', () => {
  it('keeps to the boundary and adds the box round the centre', () => {
    const area = toGeoArea(TOKYO, 'Tokyo', 'japan');
    const query = buildOverpassQuery(resolveKeyword('museums'), area, 150);
    assert.match(query, /\[bbox:[0-9.]+,[0-9.]+,[0-9.]+,[0-9.]+\]/);
    assert.match(query, /area\(id:3601543125\)/);
  });

  it('uses the boundary alone for an ordinary city', () => {
    const area = toGeoArea(BARCELONA, 'Barcelona', 'Spain');
    const query = buildOverpassQuery(resolveKeyword('museums'), area, 150);
    assert.doesNotMatch(query, /\[bbox:/);
  });
});
