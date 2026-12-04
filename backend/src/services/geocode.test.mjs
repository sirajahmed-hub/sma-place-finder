/**
 * Run with: npm test
 *
 * Tokyo Metropolis runs out to the Ogasawara islands, so its bounding box
 * spans 16 degrees of ocean and every Overpass and Wikidata query on it timed
 * out: a five-city Japan batch of 17 October 2026 found 0 places everywhere.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { __testing, fromPhoton, nominatimRefusing, noteNominatimError } from './geocode.ts';
import { HttpError } from '../lib/http.ts';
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

describe('isWithinArea', () => {
  // A square about 11 km a side, standing in for a city outline.
  const square = {
    ...BARCELONA,
    geojson: { type: 'Polygon', coordinates: [[[67.0, 24.8], [67.1, 24.8], [67.1, 24.9], [67.0, 24.9], [67.0, 24.8]]] },
  };

  it('keeps places inside the outline and just outside it', async () => {
    const { isWithinArea } = await import('./geocode.ts');
    const area = toGeoArea(square, 'Karachi', 'Pakistan');
    assert.equal(isWithinArea(area, { lat: 24.85, lon: 67.05 }), true);
    // About 500 m east of the line: Wikidata may place a site by its far gate.
    assert.equal(isWithinArea(area, { lat: 24.85, lon: 67.105 }), true);
  });

  it('leaves out a place in the next district', async () => {
    // Banbhore, 60 km out of Karachi but inside its bounding box.
    const { isWithinArea } = await import('./geocode.ts');
    const area = toGeoArea(square, 'Karachi', 'Pakistan');
    assert.equal(isWithinArea(area, { lat: 24.755, lon: 67.523 }), false);
    assert.equal(isWithinArea(area, { lat: 24.85, lon: 67.12 }), false, 'about 2 km out');
  });

  it('keeps everything when no outline is known', async () => {
    const { isWithinArea } = await import('./geocode.ts');
    const area = toGeoArea(BARCELONA, 'Barcelona', 'Spain');
    assert.equal(isWithinArea(area, { lat: 0, lon: 0 }), true);
  });

  it('honours a hole in the outline', async () => {
    const { isWithinArea } = await import('./geocode.ts');
    const holed = {
      ...BARCELONA,
      geojson: { type: 'MultiPolygon', coordinates: [[
        [[67.0, 24.8], [67.2, 24.8], [67.2, 25.0], [67.0, 25.0], [67.0, 24.8]],
        [[67.05, 24.85], [67.15, 24.85], [67.15, 24.95], [67.05, 24.95], [67.05, 24.85]],
      ]] },
    };
    const area = toGeoArea(holed, 'Somewhere', 'Pakistan');
    assert.equal(isWithinArea(area, { lat: 24.9, lon: 67.1 }), false, 'in the hole, 5 km from its edge');
    assert.equal(isWithinArea(area, { lat: 24.82, lon: 67.02 }), true);
  });
});

// 3 December 2026: Nominatim answered this network with 629 after a morning
// of searches, and every search failed at "Could not locate Karachi".
describe('when Nominatim refuses', () => {
  it('pauses Nominatim after a refusal, and only after a refusal', () => {
    const now = Date.parse('2020-01-01T00:00:00Z');
    noteNominatimError(new Error('socket hang up'), now);
    noteNominatimError(new HttpError(404, 'https://nominatim.example/x', '404'), now);
    assert.equal(nominatimRefusing(now + 1), false);
    noteNominatimError(new HttpError(629, 'https://nominatim.example/x', '629 Unknown Error'), now);
    assert.equal(nominatimRefusing(now + 60_000), true);
    assert.equal(nominatimRefusing(now + 11 * 60_000), false);
  });

  it('reads a Photon city as Nominatim would give it', () => {
    // As Photon answered for "Karachi, Pakistan" with lang=en.
    const result = fromPhoton({
      geometry: { type: 'Point', coordinates: [67.0207055, 24.8546842] },
      properties: {
        osm_type: 'R', osm_id: 6080948, osm_key: 'place', osm_value: 'city', type: 'city',
        name: 'Karachi', state: 'Sindh', country: 'Pakistan', countrycode: 'PK',
        extent: [66.2862312, 25.676796, 67.5827753, 24.4273517],
      },
    });
    const area = toGeoArea(result, 'Karachi', 'Pakistan');
    assert.deepEqual(area.bbox, [24.4273517, 66.2862312, 25.676796, 67.5827753]);
    assert.equal(area.areaId, 3_606_080_948);
    assert.equal(area.city, 'Karachi');
    assert.equal(area.countryCode, 'PK');
  });

  it('gives a city Photon knows only as a point a box of about 15 km round it', () => {
    const result = fromPhoton({
      geometry: { type: 'Point', coordinates: [10, 50] },
      properties: { osm_type: 'N', osm_id: 1, osm_key: 'place', osm_value: 'town', name: 'Somewhere' },
    });
    assert.deepEqual(toGeoArea(result, 'Somewhere', '').bbox, [49.85, 9.85, 50.15, 10.15]);
  });

  it('skips a shop or street that shares the city name', () => {
    assert.equal(fromPhoton({
      geometry: { type: 'Point', coordinates: [67, 24.8] },
      properties: { osm_type: 'N', osm_id: 2, osm_key: 'shop', osm_value: 'bakery', name: 'Karachi Bakery' },
    }), undefined);
  });
});
