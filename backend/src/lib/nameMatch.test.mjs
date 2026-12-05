/**
 * Run with: npm test
 *
 * Photos found near a place, or by a loose search, are kept only when their
 * own words name it. The cases are the Shenzhen museum batch of 17 October
 * 2026, whose folders were filled with nearby cars, shops and metro stations.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { describesPlace, isVagueName } from './nameMatch.ts';

const city = 'Shenzhen';

describe('describesPlace', () => {
  it('rejects the nearby photos that filled the Shenzhen folders', () => {
    const wrong = [
      ['MAZDA3 HATCHBACK (BK) China.jpg', 'Shenzhen Art Academy'],
      ['National (Panasonic) AIR CONDITIONER OUTDOOR UNIT CU-HC912KW.jpg', 'Shenzhen Archives Center'],
      ['CBD SHENZHEN BOOK CITY (81).jpg', 'Shenzhen Industrial Museum'],
      ['Guangming Station Branch Line 6 platform 12-10-2026(6).jpg', 'Shenzhen Science & Technology Museum'],
      ['Longbei () Concourse L1 F2 (2023-03-04).webp', 'Shenzhen Natural History Museum'],
      ['SZ Shenzhen Nanshan Shenzhen Bay MixC mall shop Valerie May 2026', 'Shenzhen Bay Cultural Plaza'],
      ['Shenzhen Lianhuashan Park-20101231-RM-134111.jpg', 'Shenzhen Museum'],
    ];
    for (const [title, place] of wrong) assert.equal(describesPlace(title, [place], city), false, `${place} took "${title}"`);
  });

  it('rejects photos that share only a neighbourhood or one word with the place', () => {
    // A Karachi museum search of 3 December 2026 found these near the places.
    const karachi = 'Karachi Division';
    const wrong = [
      ['PK Karachi asv2020-02 img15 Clifton Beach.jpg', 'Clifton Art Gallery'],
      ['PK Karachi asv2020-02 img56 Dolmen Mall Clifton.jpg', 'Clifton Art Gallery'],
      ['PK Karachi asv2020-02 img86 Zoo gate.jpg', 'Karachi Zoo Museum'],
      ['Habib Bank Plaza.jpg | Habib Bank Plaza, a bank tower in Karachi, Pakistan', 'State Bank of Pakistan Museum & Art Gallery'],
    ];
    for (const [title, place] of wrong) assert.equal(describesPlace(title, [place], karachi), false, `${place} took "${title}"`);

    assert.ok(describesPlace('Side view of Mohatta Palace 2016.jpg', ['Mohatta Palace'], karachi));
    assert.ok(describesPlace('Pia planetarium farrah 2.jpg', ['PIA Planetarium'], karachi));
    assert.ok(describesPlace('Wazir Mansion, Kharadar 09.jpg', ['Wazir Mansion'], karachi));
  });

  it('keeps photos that name the place', () => {
    assert.ok(describesPlace('SZ Shenzhen Museum entrance building name Aug-2010.jpg', ['Shenzhen Museum'], city));
    assert.ok(describesPlace('Shenzhen Science and Technology Museum (3).jpg', ['Shenzhen Science & Technology Museum'], city));
    assert.ok(describesPlace('File:Shenzhen_Bay_Cultural_Plaza_2024.jpg', ['Shenzhen Bay Cultural Plaza'], city));
  });

  it('reads the description and categories too', () => {
    const about = 'IMG_2231.jpg | Main hall | Categories: Shenzhen Natural History Museum';
    assert.ok(describesPlace(about, ['Shenzhen Natural History Museum'], city));
  });

  it('matches a Chinese name as written', () => {
    assert.ok(describesPlace('深圳博物馆 历史民俗馆 正门.jpg', ['Shenzhen Museum', '深圳博物馆'], city));
    assert.equal(describesPlace('深圳图书馆.jpg', ['深圳博物馆'], city), false);
  });

  it('has nothing to match without text', () => {
    assert.equal(describesPlace('', ['Shenzhen Museum'], city), false);
  });
});

// A Tokyo search of 4 December 2026: photos found by a free-text search.
describe('describesPlace for a free-text search (exact)', () => {
  const tokyo = 'tokyo';
  const exact = { exact: true };

  it('does not let a longer word stand for a word of the name', () => {
    const wrong = [
      ['Kano Naonobu - Summer and Winter Landscapes - 2015.481 - Cleveland Museum of Art.tif', 'Tokyo Summer Land'],
      ['Paul Cézanne - Banks of the Marne - Google Art Project.jpg | National Gallery of Art', 'BANK GALLERY'],
      ['Sky, Cloud and Sea (18523509145).jpg', 'Sea of clouds'],
    ];
    for (const [title, place] of wrong) {
      assert.equal(describesPlace(title, [place], tokyo, exact), false, `${place} took "${title}"`);
    }
    // Found nearby, the looser match still applies.
    assert.ok(describesPlace('Kano Naonobu - Summer and Winter Landscapes', ['Tokyo Summer Land'], tokyo));
  });

  it('keeps photos that name the place word for word', () => {
    assert.ok(describesPlace('Exterior of Adventure Dome, Tokyo Summer Land - Jun 8, 2008.jpg', ['Tokyo Summer Land'], tokyo, exact));
    assert.ok(describesPlace('Icebreaker Soya @ Maritime Museum @ Tokyo -a.jpg', ['Sōya'], tokyo, exact));
    assert.ok(describesPlace('Lobelia boninensis in Tokyo Metropolitan Jindai Botanical Garden | 東京都神代植物公園', ['東京都神代植物公園'], tokyo, exact));
  });

  it('keeps the one-letter words of a name with nothing distinctive in it', () => {
    // Every photo near Gallery X that said "gallery" was taken for it.
    assert.equal(describesPlace('Exhibition "Arpeggio" at pixiv WAEN GALLERY.jpg', ['Gallery X'], tokyo), false);
    assert.ok(describesPlace('Gallery X, Parco Shibuya B1F.jpg', ['Gallery X'], tokyo));
  });
});

describe('isVagueName', () => {
  it('finds the Tokyo names whose search found other things', () => {
    for (const name of ['Carmen', 'FAITH', '2549', 'Ultraman', 'Parque', 'Art Gallery', 'Gallery X', 'Skate Park', 'Rose Garden', '生誕', '芝生広場', '少彦名命']) {
      assert.equal(isVagueName(name, 'tokyo'), true, name);
    }
  });

  it('passes names that say which place they are', () => {
    for (const name of ['Tokyo Summer Land', 'Sea of clouds', 'Machida Squirrel Garden', 'Institute for Nature Study', '東京都神代植物公園', 'うんこミュージアム TOKYO']) {
      assert.equal(isVagueName(name, 'tokyo'), false, name);
    }
  });

  it('does not count the city or joining words', () => {
    assert.equal(isVagueName('Museum of Tokyo', 'Tokyo'), true);
    assert.equal(isVagueName('東京タワー', '東京'), true);
  });
});
