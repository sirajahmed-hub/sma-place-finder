/**
 * Run with: npm test
 *
 * A city or country typed wrong. On 5 December 2026 "Tokyo, France" searched
 * the Palais de Tokyo museum in Paris, "Karachi, India" a housing estate in
 * Mumbai, "Paris, Narnia" a village called Narna in India and "asdf, asdf" a
 * playground in Germany, with no word that anything was wrong. The answers
 * below are the ones Nominatim gave that day, cut down.
 */
import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';

// Hosts the request pacing does not know, so the tests do not wait on it.
process.env.NOMINATIM_URL = 'http://geo.test';
process.env.PHOTON_URL = 'http://backup-geo.test';
const { geocodeCity, GeocodeError } = await import('./geocode.ts');
const { resetHttpPolicy } = await import('../lib/http.ts');
const { countryMatches, isCountryName } = await import('../lib/countries.ts');

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
  resetHttpPolicy();
});

const box = ['35.5', '35.9', '139.5', '139.9'];
function found(name, category, type, rank, countryCode, country, extra = {}) {
  return {
    place_id: 1, osm_type: category === 'boundary' ? 'relation' : 'way', osm_id: 1, lat: '35.7', lon: '139.7',
    display_name: `${name}, ${country}`, boundingbox: box, category, type, name, place_rank: rank,
    address: { country_code: countryCode, country, ...extra },
  };
}
const tokyoJapan = found('Tokyo', 'boundary', 'administrative', 8, 'jp', 'Japan');

/**
 * Answers each lookup from `answers`: `city` for the lookup by city and
 * country, `text` for the free-text one, `alone` for the city by itself and
 * `backup` for Photon. Records what was asked.
 */
function fakeServices(answers) {
  const asked = [];
  globalThis.fetch = async (input) => {
    const url = new URL(String(input));
    asked.push(url);
    let body;
    if (url.hostname === 'backup-geo.test') body = { features: answers.backup ?? [] };
    else if (url.searchParams.has('city')) body = answers.city ?? [];
    else if ((url.searchParams.get('q') ?? '').includes(',')) body = answers.text ?? [];
    else body = answers.alone ?? [];
    return new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });
  };
  return asked;
}

async function lookupError(city, country) {
  try {
    await geocodeCity(city, country);
  } catch (error) {
    assert.ok(error instanceof GeocodeError, `${error}`);
    return error.message;
  }
  assert.fail(`"${city}, ${country}" was searched instead of refused`);
}

describe('a city or country typed wrong', () => {
  it('refuses a real city in the wrong country, and names the right one', async () => {
    fakeServices({
      text: [
        found('Palace of Tokyo', 'tourism', 'museum', 30, 'fr', 'France'),
        found('Tokyo', 'amenity', 'restaurant', 30, 'fr', 'France'),
      ],
      alone: [tokyoJapan],
    });
    const message = await lookupError('Tokyo', 'France');
    assert.match(message, /Could not locate "Tokyo, France"/);
    assert.match(message, /Did you mean "Tokyo, Japan"\?/);
  });

  it('does not take a housing estate that shares the name', async () => {
    fakeServices({
      city: [found('THE KARACHI CITIZEN chs', 'landuse', 'residential', 24, 'in', 'India')],
      alone: [found('Karachi Division', 'boundary', 'administrative', 10, 'pk', 'Pakistan')],
    });
    assert.match(await lookupError('Karachi', 'India'), /Did you mean "Karachi Division, Pakistan"\?/);
  });

  it('refuses a country that does not exist', async () => {
    fakeServices({
      text: [found('Narna', 'boundary', 'administrative', 16, 'in', 'India')],
      backup: [{ geometry: { coordinates: [77, 23] }, properties: { osm_key: 'place', osm_value: 'village', name: 'Narna', country: 'India', countrycode: 'IN' } }],
      alone: [found('Paris', 'boundary', 'administrative', 12, 'fr', 'France')],
    });
    assert.match(await lookupError('Paris', 'Narnia'), /Did you mean "Paris, France"\?/);
  });

  it('refuses nonsense without suggesting a playground', async () => {
    fakeServices({
      text: [found('Spielplatz Oberasdorf', 'leisure', 'playground', 30, 'de', 'Germany')],
      alone: [found('Spielplatz Oberasdorf', 'leisure', 'playground', 30, 'de', 'Germany')],
    });
    const message = await lookupError('asdf', 'asdf');
    assert.doesNotMatch(message, /Did you mean/);
  });

  it('still finds a city when the country has a slip of a letter', async () => {
    fakeServices({ text: [tokyoJapan] });
    const area = await geocodeCity('Tokyo', 'Japn');
    assert.equal(area.countryCode, 'JP');
  });

  it('finds a city in a nation of a country ("Edinburgh, Scotland")', async () => {
    fakeServices({ text: [found('City of Edinburgh', 'boundary', 'administrative', 12, 'gb', 'United Kingdom', { state: 'Scotland' })] });
    const area = await geocodeCity('Edinburgh', 'Scotland');
    assert.equal(area.countryCode, 'GB');
  });

  it('looks up a city and country typed the wrong way round', async () => {
    const asked = fakeServices({ city: [found('Osaka', 'boundary', 'administrative', 12, 'jp', 'Japan')] });
    const area = await geocodeCity('Japan', 'Osaka');
    assert.equal(asked[0].searchParams.get('city'), 'Osaka');
    assert.equal(asked[0].searchParams.get('country'), 'Japan');
    assert.equal(area.country, 'Japan');
  });

  it('does not suggest a whole country as the city', async () => {
    fakeServices({ alone: [found('Estonia', 'boundary', 'administrative', 4, 'ee', 'Estonia', {})] });
    const message = await lookupError('Estonia', 'Estonia Republic');
    assert.doesNotMatch(message, /Did you mean/);
  });

  it('takes the city over a little-known namesake with a boundary ("Chongqing, China")', async () => {
    // As Nominatim answered on 7 December 2026: the city as a point, and a
    // subdistrict of Changchun, 2,000 km away, as a boundary.
    fakeServices({
      city: [
        {
          ...found('Chongqing', 'place', 'city', 16, 'cn', 'China', { state: 'Chongqing' }),
          osm_type: 'node', importance: 0.68, display_name: 'Chongqing, Yuzhong District, Chongqing, 400014, China',
        },
        {
          ...found('Chongqing Subdistrict', 'boundary', 'administrative', 16, 'cn', 'China', { state: 'Jilin' }),
          importance: 0.24, display_name: 'Chongqing Subdistrict, Chaoyang District, Changchun City, Jilin, China',
        },
      ],
    });
    const area = await geocodeCity('Chongqing', 'China');
    assert.match(area.displayName, /Yuzhong District, Chongqing/);
  });

  it('still prefers the boundary of the same city to its point', async () => {
    fakeServices({
      city: [
        { ...found('Karachi', 'place', 'city', 16, 'pk', 'Pakistan'), osm_type: 'node', importance: 0.70, display_name: 'Karachi point' },
        { ...found('Karachi', 'boundary', 'administrative', 12, 'pk', 'Pakistan'), importance: 0.62, display_name: 'Karachi boundary' },
      ],
    });
    const area = await geocodeCity('Karachi', 'Pakistan');
    assert.equal(area.displayName, 'Karachi boundary');
  });

  it('does not let the backup service search another country', async () => {
    fakeServices({
      backup: [{ geometry: { coordinates: [139.7, 35.7] }, properties: { osm_key: 'place', osm_value: 'city', name: 'Tokyo', country: 'Japan', countrycode: 'JP' } }],
    });
    await lookupError('Tokyo', 'Peru');
  });
});

describe('country names', () => {
  it('knows the usual names, codes and other names', () => {
    for (const name of ['Japan', 'japan', 'UK', 'USA', 'United States', 'Holland', 'Turkey', 'Türkiye', "Côte d'Ivoire", 'Ivory Coast', 'jp']) {
      assert.ok(isCountryName(name), name);
    }
    for (const name of ['Narnia', 'Tokyo', 'asdf', 'Japn']) assert.ok(!isCountryName(name), name);
  });

  it('knows every country without Node\'s region names, which the packaged app lacks', () => {
    const real = Intl.DisplayNames;
    // countryNames.ts is a written-out list: nothing here asks Intl.
    Intl.DisplayNames = undefined;
    try {
      for (const name of ['Estonia', 'Pakistan', 'Bosnia and Herzegovina', 'Bosnia & Herzegovina', 'Saint Lucia', 'Myanmar', 'Hong Kong']) {
        assert.ok(isCountryName(name), name);
      }
    } finally {
      Intl.DisplayNames = real;
    }
  });

  it('matches a place to the country typed', () => {
    assert.ok(countryMatches('Pakistan', { countryCode: 'pk', country: 'Pakistan' }));
    assert.ok(countryMatches('USA', { countryCode: 'us', country: 'United States' }));
    assert.ok(countryMatches('Japn', { countryCode: 'jp', country: 'Japan' }));
    assert.ok(!countryMatches('India', { countryCode: 'pk', country: 'Pakistan' }));
    // One letter apart, but both real countries.
    assert.ok(!countryMatches('Iran', { countryCode: 'iq', country: 'Iraq' }));
    assert.ok(!countryMatches('Narnia', { countryCode: 'in', country: 'India' }));
  });
});
