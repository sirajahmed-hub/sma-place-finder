/**
 * Run with: npm test
 *
 * Which photos a lookup may keep for a place. The cases are from a Tokyo
 * search of 4 December 2026.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { photoFitsPlace } from './images.ts';

const soya = { lat: 35.6177, lon: 139.7726 }; // the icebreaker, moored at Odaiba
const names = ['Sōya'];

describe('photoFitsPlace', () => {
  it('drops a photo found by name that says it was taken far away', () => {
    const capeSoya = { source: 'commons', title: 'Cape Sōya sunset (52357472884).jpg', takenAt: { lat: 45.522904, lon: 141.936477 } };
    assert.equal(photoFitsPlace(capeSoya, soya, names, 'tokyo'), false);
  });

  it('keeps a photo found by name that was taken at the place, or does not say where', () => {
    const title = 'Icebreaker Soya @ Maritime Museum @ Tokyo -a.jpg';
    assert.ok(photoFitsPlace({ source: 'commons', title, takenAt: { lat: 35.619, lon: 139.773 } }, soya, names, 'tokyo'));
    assert.ok(photoFitsPlace({ source: 'commons', title }, soya, names, 'tokyo'));
  });

  it('still asks a photo found by name to name the place', () => {
    assert.equal(photoFitsPlace({ source: 'commons', title: 'Tokyo Bay at dusk.jpg', takenAt: soya }, soya, names, 'tokyo'), false);
  });

  it('keeps photos linked to the place without asking', () => {
    assert.ok(photoFitsPlace({ source: 'wikidata', title: 'So-ya.jpg', takenAt: { lat: 0, lon: 0 } }, soya, names, 'tokyo'));
    assert.ok(photoFitsPlace({ source: 'commons-category', title: 'IMG_0001.jpg' }, soya, names, 'tokyo'));
  });
});
