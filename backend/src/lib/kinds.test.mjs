/**
 * Run with: npm test
 *
 * A Japan batch of 17 October 2026 asked every city for seven kinds of place
 * and got twelve hotels in Tokyo and mostly zoos in Yokohama: results were
 * ranked by data alone, so one kind took every slot.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { interleaveByKind, kindOf, matchesSelector } from './kinds.ts';
import { resolveKeyword } from './taxonomy.ts';
import { buildOverpassQuery } from '../services/overpass.ts';

describe('matchesSelector', () => {
  it('handles presence, equality, regex and case-insensitive regex', () => {
    assert.equal(matchesSelector({ historic: 'castle' }, '["historic"]'), true);
    assert.equal(matchesSelector({ amenity: 'university' }, '["amenity"="university"]'), true);
    assert.equal(matchesSelector({ amenity: 'college' }, '["amenity"="university"]'), false);
    assert.equal(matchesSelector({ tourism: 'gallery' }, '["tourism"~"^(museum|gallery)$"]'), true);
    assert.equal(matchesSelector({ name: 'Grand HOTEL' }, '["name"~"hotel",i]'), true);
  });

  it('needs every clause of a chained selector', () => {
    const selector = '["tourism"="museum"]["museum"~"history|local"]';
    assert.equal(matchesSelector({ tourism: 'museum', museum: 'history' }, selector), true);
    assert.equal(matchesSelector({ tourism: 'museum' }, selector), false);
  });
});

describe('kindOf', () => {
  const { categories } = resolveKeyword('museums, parks, hotels, hospitals');

  it('names the requested kind a place belongs to', () => {
    assert.equal(kindOf({ tourism: 'hotel' }, categories), categories.find((c) => /hotel/i.test(c.label))?.id);
    assert.equal(kindOf({ leisure: 'park' }, categories), categories.find((c) => /park/i.test(c.label))?.id);
    assert.equal(kindOf({ amenity: 'hospital' }, categories), categories.find((c) => /hospital/i.test(c.label))?.id);
  });

  it('says nothing for a place of no requested kind', () => {
    assert.equal(kindOf({ shop: 'bakery' }, categories), undefined);
  });
});

describe('interleaveByKind', () => {
  it('lets the kinds take turns, best of each first', () => {
    const ranked = [
      { id: 'h1', category: 'hotel' }, { id: 'h2', category: 'hotel' }, { id: 'h3', category: 'hotel' },
      { id: 'm1', category: 'museum' }, { id: 'p1', category: 'park' }, { id: 'm2', category: 'museum' },
    ];
    const order = interleaveByKind(ranked, ['museum', 'park', 'hotel']).map((p) => p.id);
    assert.deepEqual(order, ['m1', 'p1', 'h1', 'm2', 'h2', 'h3']);
  });

  it('keeps every place, putting unrequested kinds last in each turn', () => {
    const ranked = [{ id: 'x', category: 'custom' }, { id: 'm', category: 'museum' }, { id: 'h', category: 'hotel' }];
    assert.deepEqual(interleaveByKind(ranked, ['museum', 'hotel']).map((p) => p.id), ['m', 'h', 'x']);
  });

  it('leaves a single-kind search as ranked', () => {
    const ranked = [{ id: 'b', category: 'museum' }, { id: 'a', category: 'museum' }];
    assert.deepEqual(interleaveByKind(ranked, ['museum']).map((p) => p.id), ['b', 'a']);
  });
});

describe('buildOverpassQuery for several kinds', () => {
  const area = { areaId: 3600347950, bbox: [41.3, 2.05, 41.47, 2.23] };

  it('gives each kind its own capped output', () => {
    const resolved = resolveKeyword('museums, parks, hotels');
    const query = buildOverpassQuery(resolved, area, 150);
    const outputs = query.match(/out center tags \d+;/g) ?? [];
    assert.equal(outputs.length, resolved.categories.length);
    for (const line of query.split('\n').filter((l) => l.trim().startsWith('nwr'))) {
      assert.ok(line.includes('["name"]'), line);
    }
  });

  it('keeps one output for a single kind', () => {
    const query = buildOverpassQuery(resolveKeyword('museums'), area, 150);
    assert.equal((query.match(/out center tags \d+;/g) ?? []).length, 1);
  });
});

describe('kindOf with overlapping kinds', () => {
  it('gives a museum to "museums", not to the broader "tourist places"', () => {
    const { categories } = resolveKeyword('tourist places, museums, historical sites, parks');
    const museum = categories.find((c) => /museum/i.test(c.label) && !/tourist/i.test(c.label));
    assert.ok(museum, 'museums resolved');
    assert.equal(kindOf({ tourism: 'museum' }, categories), museum.id);
  });
});
