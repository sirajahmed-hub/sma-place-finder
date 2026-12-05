/**
 * Country names as people type them, checked against the country a map
 * service gives a place. On 5 December 2026 "Tokyo, France" searched the
 * Palais de Tokyo museum in Paris and "Paris, Narnia" a village called Narna
 * in India: a free-text lookup takes any match, in any country.
 */

import { COUNTRY_NAMES } from './countryNames.js';

/** Other names people use, by ISO code; COUNTRY_NAMES has the English ones. */
const ALIASES: Record<string, string[]> = {
  US: ['USA', 'US', 'United States of America', 'America'],
  GB: ['UK', 'Great Britain', 'Britain', 'England', 'Scotland', 'Wales', 'Northern Ireland'],
  AE: ['UAE', 'Emirates'],
  NL: ['Holland', 'The Netherlands'],
  CZ: ['Czech Republic'],
  TR: ['Turkey', 'Turkiye'],
  KR: ['Korea', 'Republic of Korea'],
  KP: ['North Korea'],
  RU: ['Russian Federation'],
  MM: ['Burma', 'Myanmar'],
  SZ: ['Swaziland'],
  MK: ['Macedonia'],
  CI: ['Ivory Coast'],
  CV: ['Cabo Verde'],
  VA: ['Vatican'],
  PS: ['Palestine'],
  CD: ['DR Congo', 'DRC', 'Democratic Republic of the Congo'],
  CG: ['Republic of the Congo'],
  HK: ['Hong Kong'],
  MO: ['Macau', 'Macao'],
};

/** Lower case, no accents, letters and digits only: "Côte d’Ivoire" is "cotedivoire". */
export function normaliseName(text: string): string {
  return text
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/^\s*the\s+/, '')
    .replace(/[^a-z0-9]/g, '');
}

let namesByCode: Map<string, Set<string>> | undefined;
let allNames: Set<string> | undefined;

function countryNames(): Map<string, Set<string>> {
  if (namesByCode) return namesByCode;
  const byCode = new Map<string, Set<string>>();
  const add = (code: string, name: string) => {
    const key = normaliseName(name);
    if (!key) return;
    if (!byCode.has(code)) byCode.set(code, new Set());
    byCode.get(code)!.add(key);
  };
  for (const [code, name] of COUNTRY_NAMES) {
    add(code, code);
    add(code, name);
    // "Myanmar (Burma)", "Hong Kong SAR China": also the first part.
    add(code, name.replace(/\s*\(.*\)\s*$/, '').replace(/\s+SAR China$/, ''));
    // "Bosnia & Herzegovina", "St. Lucia": also as people write them out.
    add(code, name.replace(/&/g, 'and').replace(/\bSt\.\s*/g, 'Saint '));
  }
  for (const [code, names] of Object.entries(ALIASES)) for (const name of names) add(code, name);
  namesByCode = byCode;
  allNames = new Set([...byCode.values()].flatMap((names) => [...names]));
  return byCode;
}

/** Whether `text` is a country's name or code ("Japan", "UK", "jp"). */
export function isCountryName(text: string): boolean {
  countryNames();
  return allNames!.has(normaliseName(text));
}

/** Edits (insert, delete, change one letter) that turn `a` into `b`. */
function editDistance(a: string, b: string): number {
  let previous = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i += 1) {
    const current = [i];
    for (let j = 1; j <= b.length; j += 1) {
      current[j] = Math.min(previous[j]! + 1, current[j - 1]! + 1, previous[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    previous = current;
  }
  return previous[b.length]!;
}

/**
 * Whether a place the map service found is in the country typed: its code,
 * its English name or another common one, or the nation or state it is in
 * ("Edinburgh, Scotland"). A slip of a letter or two is allowed ("Japn"),
 * unless what was typed is itself another country's name ("Iran" for Iraq).
 */
export function countryMatches(
  typed: string,
  place: { countryCode?: string; country?: string; state?: string },
): boolean {
  const wanted = normaliseName(typed);
  if (!wanted) return true;
  const names = new Set<string>(countryNames().get((place.countryCode ?? '').toUpperCase()) ?? []);
  for (const name of [place.country, place.state]) if (name) names.add(normaliseName(name));
  names.delete('');
  if (names.has(wanted)) return true;
  if (isCountryName(typed)) return false;
  const allowed = wanted.length >= 8 ? 2 : wanted.length >= 4 ? 1 : 0;
  return [...names].some((name) => editDistance(wanted, name) <= allowed);
}
