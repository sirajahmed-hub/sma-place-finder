/**
 * Run with: npm test
 *
 * One place found under two names, from a Baoding and a Tokyo search of
 * 4 December 2026. The Wikipedia and Wikidata lookups are stood in for.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { dedupePlaces } from './overpass.ts';
import { articleOf, linkToWikidataItems, nameKey, tooVagueToCompare } from './sameItem.ts';

function place(id, name, lat, lon, tags = {}, extra = {}) {
  return { id, osmType: 'way', osmId: Number(id.replace(/\D/g, '')) || 1, name, lat, lon, tags: { name, ...tags }, category: 'tourism', source: 'overpass', ...extra };
}

const lotusGarden = place('w240474728', 'Ancient Lotus Garden', 38.8566928, 115.4917853, { wikipedia: 'zh:古莲花池', 'name:local': '古莲花池', leisure: 'park' }, { category: 'park', source: 'nominatim' });
const lotusPool = place('n10913544', 'Ancient Lotus Pool', 38.85666667, 115.49194444, { wikidata: 'Q10913544', wikimedia_commons: 'Category:Ancient Lotus Pool' }, { source: 'wikidata' });
const summerLand = place('w211459573', 'Tokyo Summer Land', 35.7314, 139.2697, { wikidata: 'Q5368597' });
const summerLandJa = place('w211459575', '東京サマーランド', 35.7302, 139.2699);

function lookups({ articles = {}, names = {} } = {}) {
  const asked = { articles: [], names: [] };
  return {
    asked,
    async articleItems(lang, titles) {
      asked.articles.push(...titles.map((title) => `${lang}:${title}`));
      return new Map(titles.filter((title) => articles[`${lang}:${title}`]).map((title) => [title, articles[`${lang}:${title}`]]));
    },
    async itemNames(qids) {
      asked.names.push(...qids);
      return new Map(qids.filter((qid) => names[qid]).map((qid) => [qid, names[qid]]));
    },
  };
}

describe('linkToWikidataItems', () => {
  it('gives a record the item its Wikipedia article belongs to, so the two merge', async () => {
    const linked = await linkToWikidataItems([lotusGarden, lotusPool], lookups({ articles: { 'zh:古莲花池': 'Q10913544' } }));
    assert.equal(linked[0].tags.wikidata, 'Q10913544');
    const merged = dedupePlaces(linked);
    assert.equal(merged.length, 1);
    assert.equal(merged[0].tags.wikimedia_commons, 'Category:Ancient Lotus Pool');
  });

  it('gives a record the item one of whose labels is its name, in any language', async () => {
    const linked = await linkToWikidataItems([summerLand, summerLandJa], lookups({
      names: { Q5368597: ['Tokyo Summerland', '東京サマーランド'] },
    }));
    assert.equal(linked[1].tags.wikidata, 'Q5368597');
    assert.equal(dedupePlaces(linked).length, 1);
  });

  it('ignores an article whose item no nearby record carries', async () => {
    // A statue tagged with its sculptor's article must not become the sculptor.
    const statue = place('n1', 'Carmen statue', 35.7100, 139.7600, { wikipedia: 'ja:堀口泰造' });
    const museum = place('w2', 'Some Museum', 35.7101, 139.7601, { wikidata: 'Q111' });
    const linked = await linkToWikidataItems([statue, museum], lookups({ articles: { 'ja:堀口泰造': 'Q999' } }));
    assert.equal(linked[0].tags.wikidata, undefined);
  });

  it('compares a Chinese name of four characters', async () => {
    // Baoding, 4 December 2026: the two stayed apart in the export.
    const bureau = place('n17029120', 'Qinghe Circuit Bureau', 38.8601, 115.4805, { wikidata: 'Q17029120' }, { source: 'wikidata' });
    const bureauZh = place('w5', '清河道署', 38.8603, 115.4806, { historic: 'building' });
    const linked = await linkToWikidataItems([bureau, bureauZh], lookups({
      names: { Q17029120: ['Qinghe Circuit Bureau', '清河道署'] },
    }));
    assert.equal(linked[1].tags.wikidata, 'Q17029120');
    assert.equal(dedupePlaces(linked).length, 1);
  });

  it('counts two Chinese characters, or a kind word, as too vague', () => {
    assert.ok(tooVagueToCompare('公园'));
    assert.ok(tooVagueToCompare('Park'));
    assert.ok(!tooVagueToCompare('清河道署'));
    assert.ok(!tooVagueToCompare('Tokyo Summer Land'));
  });

  it('does not compare a vague name, or a record too far away', async () => {
    const park = place('w3', 'Park', 35.7303, 139.2698);
    const far = place('w4', '東京サマーランド', 35.7500, 139.2697); // about 2 km north
    const fake = lookups({ names: { Q5368597: ['Park', '東京サマーランド'] } });
    const linked = await linkToWikidataItems([summerLand, park, far], fake);
    assert.equal(linked[1].tags.wikidata, undefined);
    assert.equal(linked[2].tags.wikidata, undefined);
  });

  it('asks nothing when no record has an item', async () => {
    const fake = lookups();
    await linkToWikidataItems([lotusGarden, summerLandJa], fake);
    assert.deepEqual(fake.asked, { articles: [], names: [] });
  });

  it('keeps going when a lookup fails', async () => {
    const failing = { articleItems: async () => { throw new Error('offline'); }, itemNames: async () => { throw new Error('offline'); } };
    const linked = await linkToWikidataItems([lotusGarden, lotusPool], failing);
    assert.equal(linked[0].tags.wikidata, undefined);
  });
});

describe('articleOf and nameKey', () => {
  it('reads an article tag, but not a category page', () => {
    assert.deepEqual(articleOf('zh:古莲花池'), { lang: 'zh', title: '古莲花池' });
    assert.equal(articleOf('ja:Category:PokéPark Kanto'), undefined);
    assert.equal(articleOf('古莲花池'), undefined);
  });

  it('compares names without case, spaces or punctuation', () => {
    assert.equal(nameKey('Tokyo Summer Land'), nameKey('TOKYO SUMMERLAND'));
    assert.equal(nameKey('東京 サマーランド'), nameKey('東京サマーランド'));
  });
});
