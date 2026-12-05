/**
 * Does a piece of text -- a photo's title, description and categories -- name
 * this place?
 *
 * Photos found by position or by a loose text search are only as good as this
 * test. Without it, a Shenzhen batch filled museum folders with whatever a
 * prolific photographer had uploaded nearby: a Mazda, an air-conditioner, a
 * metro platform, Pizza Hut. A photo now counts when its own words name the
 * place: every word of one of its names bar the city and joining words
 * ("Science", "Technology", "Museum" in Shenzhen Science & Technology
 * Museum), or, when a name has nothing distinctive ("Shenzhen Museum"), the
 * whole name as a phrase. Chinese, Japanese and Korean names are matched as
 * written.
 */

/** Words that say what kind of place it is, not which one. */
export const GENERIC_WORDS = new Set((
  'the and des del der die das les los las von van city town old new national state royal great saint '
  + 'museum muuseum museo musee muzeum gallery galerie art arts church kirik kirche iglesia chapel cathedral '
  + 'castle palace loss schloss house home hall park garden gardens square plats platz plaza market tower '
  + 'bridge monument memorial theatre theater centre center hotel restaurant cafe bar pub beach lake '
  + 'island hill mountain river street road apartment temple mosque shrine station building '
  + 'china chinese province district').split(' '));

/** Words that join a name together but say nothing about the place. */
export const FILLER_WORDS = new Set('the and of de la le les des del der die das los las von van di da du et und'.split(' '));

/** Words naming the region around a place rather than the place itself. */
const REGION_WORDS = new Set('china chinese province district division'.split(' '));

/** Lowercased and stripped of accents, so "Košice" matches "kosice". */
export function fold(value: string): string {
  return value.normalize('NFD').replace(/\p{Diacritic}/gu, '').toLowerCase();
}

/** The words of a text; underscores, dashes and %20 in file names count as spaces. */
export function wordsOf(text: string): string[] {
  return fold(text).replace(/%20/g, ' ').split(/[^\p{L}\p{N}]+/u).filter(Boolean);
}

/** The same word, or one a declension away: "Ericu" is Estonian for Eric's. */
export function sameWord(a: string, b: string): boolean {
  return a === b || (Math.min(a.length, b.length) >= 4 && (a.startsWith(b) || b.startsWith(a)));
}

const CJK = /[぀-ヿ㐀-鿿가-힯]/u;

/**
 * Whether `text` names one of `names`. `city` is left out of a name's words,
 * since every photo in the city may carry it.
 *
 * `exact` asks for each word as written, for photos from a free-text search:
 * there "Land" took "Landscapes" and "Bank" took "Banks", and a Tokyo search
 * filed Kano Naonobu's "Summer and Winter Landscapes" under Tokyo Summer Land
 * and Cézanne's "Banks of the Marne" under BANK GALLERY.
 */
export function describesPlace(text: string, names: string[], city?: string, { exact = false } = {}): boolean {
  if (!text) return false;
  const matches = exact ? (a: string, b: string) => a === b : sameWord;
  const have = wordsOf(text);
  const joined = ` ${have.join(' ')} `;
  const raw = text.normalize('NFC');
  const cityWords = new Set(city ? wordsOf(city) : []);

  return names.some((name) => {
    if (!name) return false;
    // A Chinese, Japanese or Korean name is not split into words: match it whole.
    if (CJK.test(name)) {
      const compact = name.replace(/\s+/g, '');
      return compact.length >= 2 && raw.replace(/\s+/g, '').includes(compact);
    }
    const words = wordsOf(name).filter((word) => word.length >= 2);
    if (words.length === 0) return false;
    const distinctive = words.filter((word) => word.length >= 3 && !GENERIC_WORDS.has(word) && !cityWords.has(word));
    if (distinctive.length > 0) {
      // Every word of the name, the generic ones included: one distinctive
      // word is often a neighbourhood. "Clifton Art Gallery" took Clifton
      // Beach and a Clifton mall on "Clifton" alone, and "Karachi Zoo Museum"
      // took the zoo's elephants on "Zoo".
      const required = words.filter((word) => !FILLER_WORDS.has(word) && !REGION_WORDS.has(word) && !cityWords.has(word));
      return required.every((word) => have.some((candidate) => matches(candidate, word)));
    }
    // Nothing distinctive ("Shenzhen Museum"): the whole name, as a phrase,
    // its one-letter words included: "Gallery X" took every photo near it
    // that said "gallery".
    return joined.includes(` ${wordsOf(name).join(' ')} `);
  });
}

/**
 * A name with too little in it to search the whole of Commons by: one word
 * that is not a kind of place, alone or with words that are ("Carmen",
 * "2549", "Skate Park", "Rose Garden"), only words for a kind of place ("Art
 * Gallery"), or a Chinese, Japanese or Korean name of four characters or
 * fewer ("生誕", "birth"). Searched by name, it finds whatever else shares the
 * word: in a Tokyo search of 4 December 2026, idol birthday concerts for the
 * statue "生誕", a 1971 bus and a McDonald's pie for the gallery "2549", an
 * opera singer for the statue "Carmen", and every skate park in Tokyo for a
 * "Skate Park" in Hachiōji.
 */
export function isVagueName(name: string, city?: string): boolean {
  const trimmed = name.trim();
  if (CJK.test(trimmed)) {
    let compact = trimmed.normalize('NFC').replace(/\s+/g, '');
    if (city && CJK.test(city)) compact = compact.split(city.replace(/\s+/g, '')).join('');
    return [...compact].length <= 4;
  }
  const cityWords = new Set(city ? wordsOf(city) : []);
  const words = wordsOf(trimmed).filter((word) => word.length >= 2 && !FILLER_WORDS.has(word) && !cityWords.has(word));
  return words.filter((word) => !GENERIC_WORDS.has(word)).length <= 1;
}
