/**
 * Run with: npm test
 *
 * Text for a PDF written with pdfkit's core fonts, which draw WinAnsi only.
 * A Paris PDF of 4 December 2026 listed "Au Cur Couronne" for Au Cœur
 * Couronné, and "Cafe" for every Café.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { toLatin1Safe } from './sanitize.ts';

describe('toLatin1Safe', () => {
  it('keeps the accented letters the core fonts draw', () => {
    for (const name of ['Au Cœur Couronné', 'Café de Flore', 'Salon de thé de La Mosquée de Paris', 'Le Père Lachaise', 'Crêperie Bretonne', 'Brûlerie Caumartin', 'Œuvre']) {
      assert.equal(toLatin1Safe(name), name);
    }
  });

  it('gives other Latin letters their base letter', () => {
    assert.equal(toLatin1Safe('Ōsaka Castle'), 'Osaka Castle');
    assert.equal(toLatin1Safe('Plzeň'), 'Plzen');
    assert.equal(toLatin1Safe('Łódź'), 'Lódz');
  });

  it('drops what cannot be drawn, and plain-texts typographic punctuation', () => {
    assert.equal(toLatin1Safe('東京 Tower'), 'Tower');
    assert.equal(toLatin1Safe('“Le Petit” – l’Express…'), '"Le Petit" - l\'Express...');
  });

  it('keeps line breaks only when asked', () => {
    assert.equal(toLatin1Safe('Café\n\n\n\nde Flore', true), 'Café\n\nde Flore');
    assert.equal(toLatin1Safe('Café\nde Flore'), 'Café de Flore');
  });
});
