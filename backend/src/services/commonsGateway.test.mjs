/** Run with: npm test */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { commonsGatewayQuery, nameQueryTerms } from './images.ts';

// Each expected string matches a form checked against the live gateway
// (api.wikimedia.org/core/v1/commons/search/page) before this was written.

describe('commonsGatewayQuery', () => {
  it('restricts a text search to images', () => {
    assert.equal(commonsGatewayQuery.search('Anshan museum'), 'filetype:bitmap Anshan museum');
  });

  it('lists a category with incategory:, with or without the prefix', () => {
    assert.equal(commonsGatewayQuery.category('Anshan'), 'filetype:bitmap incategory:"Anshan"');
    assert.equal(commonsGatewayQuery.category('Category:Anshan'), 'filetype:bitmap incategory:"Anshan"');
  });

  it('cannot be broken out of the category name by a quote', () => {
    // A stray quote would otherwise end the name and inject search syntax.
    assert.equal(
      commonsGatewayQuery.category('Bad" OR insource:"x'),
      'filetype:bitmap incategory:"Bad OR insource:x"',
    );
  });

  it('searches by position in whole metres', () => {
    assert.equal(
      commonsGatewayQuery.near(41.1087, 122.9946, 1),
      'filetype:bitmap nearcoord:1000m,41.108700,122.994600',
    );
  });

  it('caps the radius so a bad setting cannot search a whole region', () => {
    assert.match(commonsGatewayQuery.near(0, 0, 500), /nearcoord:10000m,/);
  });

  it('never asks for a zero radius', () => {
    assert.match(commonsGatewayQuery.near(0, 0, 0), /nearcoord:1m,/);
  });

  it('narrows a search by position to words of the name', () => {
    // 3 December 2026: every photo within a kilometre of a Karachi museum was
    // fetched and then dropped for not naming it; the words keep only those
    // that might, so far fewer pages are read.
    assert.equal(
      commonsGatewayQuery.near(24.8, 67.03, 1, 'mohatta palace'),
      'filetype:bitmap nearcoord:1000m,24.800000,67.030000 mohatta palace',
    );
  });
});

describe('nameQueryTerms', () => {
  it('leaves out the city and filler words, which a photo need not mention', () => {
    assert.equal(nameQueryTerms('The National Museum of Pakistan', 'Karachi'), 'national museum pakistan');
    assert.equal(nameQueryTerms('Karachi Zoo', 'Karachi'), 'zoo');
  });

  it('folds accents the way the search engine does', () => {
    assert.equal(nameQueryTerms('Frère Hall', 'Karachi'), 'frere hall');
  });

  it('keeps a Chinese or Japanese name whole, since it has no spaces to split on', () => {
    assert.equal(nameQueryTerms('故宫博物院', 'Beijing'), '"故宫博物院"');
  });

  it('cannot smuggle a search operator in through a place name', () => {
    const terms = nameQueryTerms('Bad" OR insource:x', 'Karachi');
    assert.doesNotMatch(terms, /["():]|OR/);
  });
});
