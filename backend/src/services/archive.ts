import { execFile } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Writable } from 'node:stream';
import archiver from 'archiver';
import { config, isPackaged } from '../config.js';
import { mapLimit } from '../lib/concurrency.js';
import { fetchBuffer } from '../lib/http.js';
import { fetchPublicImage } from '../lib/publicUrl.js';
import { createNameDeduper, sanitizePathSegment } from '../lib/sanitize.js';
import { loadSharp } from '../lib/sharp.js';
import { fetchContentForPlaces } from './content.js';
import { excerptsForPlace, type ExtraSourceDoc } from './extraSources.js';
import { exportPhotoUrl, fillPhotoCredits, isAllowedImageUrl, notifyUnsplashDownload, standardThumbWidth } from './images.js';
import { renderPlacePdf, renderSummaryPdf, type PdfImageAsset } from './pdf.js';
import { takeDownloaded } from './photoPrefetch.js';
import { setStage, type SearchProgress } from './progress.js';
import { generateWriteupFor } from './writeup.js';
import type { Place, PlaceContent, PlaceWriteup, SearchResult } from '../types.js';

interface ConvertedImage {
  buffer: Buffer;
  /** Position in the place's photo list; the filename is built from it later. */
  index: number;
  caption?: string;
}

function captionFor(place: Place, index: number): string {
  const image = place.images[index];
  if (!image) return '';
  return [
    image.title ?? `${place.name} (${index + 1})`,
    image.credit ? `— ${image.credit}` : '',
    image.license ? `[${image.license}]` : '',
    `via ${image.source}`,
    // An all-rights-reserved photo needs its page, so permission can be asked.
    image.source === 'tourism' && image.sourcePage ? `(${image.sourcePage})` : '',
  ]
    .filter(Boolean)
    .join(' ');
}

function safeHost(value: string): string {
  try {
    return new URL(value).hostname;
  } catch {
    return 'invalid URL';
  }
}

async function toJpeg(input: Buffer, contentType: string): Promise<Buffer | null> {
  const sharp = await loadSharp();

  if (!sharp) {
    return /jpe?g/i.test(contentType) ? input : null;
  }

  try {
    return await sharp(input)
      .rotate() // honour EXIF orientation before stripping metadata
      // Plain libjpeg at 4:2:0, not mozjpeg at 4:4:4. On a 2341x2871 photo the
      // old settings took 1930ms to produce 2.17MB; these take 124ms to
      // produce 2.11MB -- fifteen times faster and slightly smaller. mozjpeg
      // was measured costing 11x the CPU for a file no smaller, and 4:2:0 is
      // what every camera and every photo site already uses; it is only worth
      // avoiding for text and line art, which these never are. An export of a
      // few hundred places spends minutes here, so this is the difference
      // between a wait and a coffee break.
      .jpeg({ quality: 90 })
      .toBuffer();
  } catch {
    return /jpe?g/i.test(contentType) ? input : null;
  }
}

async function downloadPlaceImages(
  place: Place,
  notes: string[],
): Promise<ConvertedImage[]> {
  const images = place.images.slice(0, config.limits.maxImagesPerPlace);
  if (images.length === 0) return [];

  const settled = await mapLimit(images, config.archiveDownloadConcurrency, async (image, index) => {
    // Web-search results and official tourism sites point at whatever host
    // serves the photo, so no allowlist can cover them; they must instead
    // reach a public address.
    // Everything else still has to come from a known image host.
    const { buffer, contentType } = image.source === 'brave' || image.source === 'tourism'
      ? await fetchPublicImage(image.downloadUrl, {
        referer: image.source === 'tourism' ? image.sourcePage : undefined,
      })
      : await (async () => {
        const fetchFrom = async (url: string) => {
          if (!isAllowedImageUrl(url)) throw new Error(`image host not allowed: ${safeHost(url)}`);
          // Downloaded while the search ran, if it got that far (photoPrefetch.ts).
          return (await takeDownloaded(url)) ?? fetchBuffer(url, { timeoutMs: 45_000, retries: 1 });
        };
        // Wikimedia's scaled copy when the photo is wider than the export
        // keeps (EXPORT_PHOTO_WIDTH); the address found, if that copy fails.
        const scaled = exportPhotoUrl(image, config.images.exportPhotoWidth);
        if (scaled === image.downloadUrl) return fetchFrom(image.downloadUrl);
        try {
          return await fetchFrom(scaled);
        } catch {
          return fetchFrom(image.downloadUrl);
        }
      })();
    notifyUnsplashDownload(image.sourcePage);

    const jpeg = await toJpeg(buffer, contentType);
    if (!jpeg) throw new Error(`unsupported image type "${contentType}"`);

    return {
      buffer: jpeg,
      index,
      caption: captionFor(place, index),
    } satisfies ConvertedImage;
  });

  const output: ConvertedImage[] = [];
  settled.forEach((result, index) => {
    if (result.ok) {
      output.push(result.value);
    } else {
      const message = result.error instanceof Error ? result.error.message : String(result.error);
      notes.push(`${place.name}: image ${index + 1} skipped (${message})`);
    }
  });

  return output;
}

export interface ArchiveOptions {
  /** Adds `[Country]/[City]/_search-summary.pdf` listing every place. */
  includeSummary?: boolean;
  includeImages?: boolean;
  /** Embed the first N images inside the per-place PDF as well. */
  embedImagesInPdf?: number;
  /**
   * Research each place (Wikipedia/Wikidata/Wikivoyage) and have the LLM write
   * a multi-section article for its PDF. Slow but it is the whole point of the
   * export, so it defaults on.
   */
  detailedWriteups?: boolean;
  /**
   * Abandons the archive between places. One place costs a research pass, a
   * handful of image downloads and a PDF render, so this bounds how long a
   * cancel waits to roughly one place.
   */
  signal?: AbortSignal;
  /** Reports the export phases, so a long archive is not a blank wait. */
  progress?: SearchProgress;
  /** User-supplied source pages, mined for passages that mention each place. */
  extraDocs?: ExtraSourceDoc[];
}

export interface ArchiveInput {
  country: string;
  city: string;
  keyword: string;
  places: Place[];
  summarySource?: SearchResult;
  options?: ArchiveOptions;
}

export function archiveFilename(input: Pick<ArchiveInput, 'country' | 'city' | 'keyword'>): string {
  const parts = [input.keyword, input.city, input.country]
    // Commas arrive from multi-type keywords ("museums, parks"). They are legal
    // in a filename but read badly, so they collapse into the word separator.
    .map((part) => sanitizePathSegment(part, 'export')
      .replace(/[,;]+/g, ' ')
      .replace(/\s+/g, '-')
      .replace(/-{2,}/g, '-')
      .replace(/^-+|-+$/g, '')
      .toLowerCase())
    .filter(Boolean);
  return `${parts.join('_')}.zip`;
}

/**
 * Streams a ZIP laid out as:
 *
 *   [Country]/[City]/_search-summary.pdf
 *   [Country]/[City]/[Place]/[Place]_details.pdf
 *   [Country]/[City]/[Place]/[Place]_01.jpeg
 *   ...
 *   README.txt
 */
export async function streamPlacesArchive(destination: Writable, input: ArchiveInput): Promise<void> {
  await buildInto({ kind: 'zip', stream: destination }, input);
}

export interface FolderResult {
  /** The directory the places were written into. */
  path: string;
  files: number;
  bytes: number;
  /** Places that really reached the folder; one with no photo is left out. */
  exportedIds: string[];
}

/**
 * Writes the same tree straight into a folder, with no ZIP in between.
 *
 * When the operator has named a folder there is nothing for a ZIP to do: it
 * only writes every byte a second time and leaves the reader to unpack it
 * before they can look at anything. Writing the files where they are wanted
 * also means the folder fills up as the run goes, rather than appearing whole
 * at the end.
 *
 * Nothing is deleted to make room. Files are written over, and anything else
 * already in the folder is left alone -- this path takes a directory the user
 * typed, and a recursive delete there is not worth the convenience.
 *
 * `nest` adds the Country/City folders; a caller that already put them in the
 * path passes false.
 */
export async function writePlacesFolder(
  root: string,
  input: ArchiveInput,
  options: {
    nest?: boolean;
    /**
     * One search's own key: its saves go into a folder of its own, never into
     * one another search saved (see searchFolder). Without one, every save of
     * a city goes into [Country]/[City], as a batch's must.
     */
    saveKey?: string;
  } = {},
): Promise<FolderResult> {
  const country = sanitizePathSegment(input.country, 'Unknown Country');
  const city = sanitizePathSegment(input.city, 'Unknown City');
  const target = options.nest === false
    ? root
    : options.saveKey
      ? await searchFolder(root, country, city, options.saveKey)
      : path.join(root, country, city);

  const written = await buildInto({ kind: 'folder', root: target }, input);
  return { path: target, ...written };
}

/** Names the search a city folder belongs to. Hidden: it is the app's, not the reader's. */
export const SEARCH_MARKER = '.sma-search';

/**
 * [Country]/[City] the first time a city is saved in a folder; after that,
 * for another search, [Country]01/[City], [Country]02/[City] and so on. A
 * second Tokyo search saved to the Desktop used to write over the first one's
 * files (4 December 2026). A search's own later saves, such as one place
 * downloaded again, go back into the folder it was given.
 */
export async function searchFolder(root: string, country: string, city: string, saveKey: string): Promise<string> {
  for (let number = 0; number < 1000; number += 1) {
    const countryFolder = path.join(root, number === 0 ? country : `${country}${String(number).padStart(2, '0')}`);
    const folder = path.join(countryFolder, city);
    const marker = path.join(folder, SEARCH_MARKER);
    const owner = await readFile(marker, 'utf8').catch(() => null);
    if (owner !== null) {
      if (owner.trim() === saveKey) return folder;
      continue;
    }
    await mkdir(countryFolder, { recursive: true });
    try {
      // Not recursive: of two saves after the same number, one gets it.
      await mkdir(folder);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') continue;
      throw error;
    }
    await writeFile(marker, saveKey);
    if (process.platform === 'win32') execFile('attrib', ['+h', marker], () => undefined);
    return folder;
  }
  throw new Error(`${city} has been saved in ${root} a thousand times already; choose another folder.`);
}

type Destination =
  | { kind: 'zip'; stream: Writable }
  | { kind: 'folder'; root: string };

/** Somewhere to put one finished file, whether that is a ZIP entry or a path. */
interface OutputSink {
  add(name: string, data: Buffer | string): Promise<void>;
  finish(): Promise<void>;
  written: { files: number; bytes: number };
}

function zipSink(destination: Writable, notes: string[]): OutputSink {
  const archive = archiver('zip', { zlib: { level: 6 } });
  const written = { files: 0, bytes: 0 };

  const closed = new Promise<void>((resolve, reject) => {
    archive.on('error', reject);
    archive.on('warning', (warning) => {
      // Missing-entry warnings are non-fatal; anything else is a real failure.
      if ((warning as NodeJS.ErrnoException).code === 'ENOENT') notes.push(warning.message);
      else reject(warning);
    });
    destination.on('error', reject);
    destination.on('close', resolve);
    archive.on('end', resolve);
  });

  archive.pipe(destination);

  return {
    async add(name, data) {
      archive.append(data, { name });
      written.files += 1;
      written.bytes += Buffer.byteLength(data);
    },
    async finish() {
      await archive.finalize();
      await closed;
    },
    written,
  };
}

function folderSink(root: string): OutputSink {
  const written = { files: 0, bytes: 0 };
  const ensured = new Set<string>();

  return {
    async add(name, data) {
      const full = path.join(root, ...name.split('/'));
      const dir = path.dirname(full);
      if (!ensured.has(dir)) {
        await mkdir(dir, { recursive: true });
        ensured.add(dir);
      }
      await writeFile(full, data);
      written.files += 1;
      written.bytes += Buffer.byteLength(data);
    },
    async finish() {},
    written,
  };
}

async function buildInto(
  destination: Destination,
  input: ArchiveInput,
): Promise<{ files: number; bytes: number; exportedIds: string[] }> {
  const options = input.options ?? {};
  const includeImages = options.includeImages ?? true;
  const embedCount = Math.max(
    0,
    Math.min(options.embedImagesInPdf ?? config.pdfEmbedImages, config.limits.maxImagesPerPlace),
  );
  const generatedAt = new Date();
  const notes: string[] = [];

  let withoutPhotos = 0;
  // What actually reached the folder, so the summary and the README describe
  // the same set of places the reader can see.
  const exported: Place[] = [];
  const places = input.places.slice(0, config.limits.maxPlacesPerArchive);
  if (input.places.length > places.length) {
    notes.push(
      `Only the first ${places.length} of ${input.places.length} places were included `
        + `(server limit MAX_PLACES_PER_ARCHIVE=${config.limits.maxPlacesPerArchive}).`,
    );
  }

  // A ZIP carries the Country/City folders inside it; a folder target already
  // has them in its path, so entries go straight in.
  const prefix = destination.kind === 'zip'
    ? `${sanitizePathSegment(input.country, 'Unknown Country')}/${sanitizePathSegment(input.city, 'Unknown City')}`
    : '';
  const at = (...parts: string[]) => [prefix, ...parts].filter(Boolean).join('/');

  const sink = destination.kind === 'zip'
    ? zipSink(destination.stream, notes)
    : folderSink(destination.root);

  // ---- Research ------------------------------------------------------------
  // Started now but not waited for: photo downloads begin straight away, and a
  // place only waits for the research when it is ready for its write-up. It
  // used to block the whole export -- about 30 seconds for 12 places, during
  // which nothing was downloaded.
  let contentByPlace = new Map<string, PlaceContent>();

  options.signal?.throwIfAborted();

  /** Resolves true once the material for write-ups is in, false if it is not coming. */
  const research: Promise<boolean> = options.detailedWriteups === false
    ? Promise.resolve(false)
    : (async () => {
      try {
        setStage(options.progress, 'researching', { total: places.length });
        contentByPlace = await fetchContentForPlaces(places);

        const extraDocs = options.extraDocs ?? [];
        for (const place of places) {
          let content = contentByPlace.get(place.id);

          if (extraDocs.length > 0) {
            const excerpts = excerptsForPlace(extraDocs, place.name);
            if (excerpts.length > 0) {
              if (!content) {
                content = { facts: [], sources: [] };
                contentByPlace.set(place.id, content);
              }
              content.extraExtracts = excerpts;
              content.sources.push(
                ...excerpts.map((excerpt) => ({ label: excerpt.label, url: excerpt.url })),
              );
            }
          }

          if (content) place.content = content;
        }

        if (!config.llm.enabled) {
          notes.push('No LLM configured — PDF write-ups were assembled from the sources directly.');
        }

        const researched = contentByPlace.size;
        notes.push(
          `Researched ${researched} of ${places.length} place(s) against Wikipedia/Wikidata/Wikivoyage.`,
        );
        return true;
      } catch (error) {
        notes.push(
          `Detailed write-ups unavailable (${error instanceof Error ? error.message : String(error)}); PDFs use the short summaries.`,
        );
        return false;
      }
    })();

  // The search takes a place's own photos without their author and licence;
  // fetched now, in the order the places are saved, alongside the downloads.
  const credited = new Map<Place, Promise<void>>();
  if (includeImages) {
    const lists = places.map((place) => place.images.slice(0, config.limits.maxImagesPerPlace));
    fillPhotoCredits(lists).forEach((done, index) => credited.set(places[index]!, done));
  }

  const dedupeFolder = createNameDeduper();

  let packaged = 0;

  /** One place's files, built off to the side and written when its turn comes. */
  interface PreparedPlace {
    place: Place;
    converted: ConvertedImage[];
    pdf?: Buffer;
    pdfError?: string;
  }

  // Fetch the photos, write the article and render the PDF for one place
  // without touching the sink, so several places can be in flight at once.
  const prepare = async (place: Place): Promise<PreparedPlace> => {
    options.signal?.throwIfAborted();

    let converted: ConvertedImage[] = [];
    if (includeImages) {
      try {
        converted = await downloadPlaceImages(place, notes);
      } catch (error) {
        notes.push(`${place.name}: image download failed (${error instanceof Error ? error.message : String(error)})`);
      }
      // Captions again, now that every photo has its author and licence.
      await credited.get(place);
      converted = converted.map((image) => ({ ...image, caption: captionFor(place, image.index) }));
    }

    // A place with no photo is dropped, so it gets neither a write-up nor a
    // PDF. Asking the model first used to spend half its time, in one measured
    // run, on places that were then thrown away.
    if (includeImages && config.requireImages && converted.length === 0) {
      return { place, converted };
    }

    let writeup: PlaceWriteup | undefined;
    if (await research) {
      const result = await generateWriteupFor(place, contentByPlace.get(place.id));
      writeup = result.writeup;
      if (result.note) notes.push(result.note);
    }

    const embedded: PdfImageAsset[] = converted
      .slice(0, embedCount)
      .map((image) => ({ buffer: image.buffer, caption: image.caption }));

    try {
      const pdf = await renderPlacePdf(
        place,
        {
          city: input.city,
          country: input.country,
          keyword: input.keyword,
          generatedAt,
          writeup,
        },
        embedded,
      );
      return { place, converted, pdf };
    } catch (error) {
      return {
        place,
        converted,
        pdfError: error instanceof Error ? error.message : String(error),
      };
    }
  };

  const lanes = Math.max(1, Math.min(config.archivePlaceConcurrency, places.length || 1));

  const writePrepared = async ({ place, converted, pdf, pdfError }: PreparedPlace): Promise<void> => {
    setStage(options.progress, 'packaging', {
      done: packaged,
      total: places.length,
      message: `Building ${place.name}`,
    });
    packaged += 1;

    if (includeImages && config.requireImages && converted.length === 0) {
      withoutPhotos += 1;
      notes.push(`${place.name}: left out of the folder — no photo could be downloaded.`);
      return;
    }

    const safeName = dedupeFolder(sanitizePathSegment(place.name, `place-${place.osmId}`));
    const placeDir = at(safeName);

    if (pdf) await sink.add(`${placeDir}/${safeName}_details.pdf`, pdf);
    else if (pdfError) notes.push(`${place.name}: PDF generation failed (${pdfError})`);

    for (const image of converted) {
      const filename = `${safeName}_${String(image.index + 1).padStart(2, '0')}.jpeg`;
      await sink.add(`${placeDir}/${filename}`, image.buffer);
    }

    // Only reachable when photos are not required; otherwise it was skipped.
    if (converted.length === 0 && includeImages) {
      notes.push(`${place.name}: no usable image was found.`);
    }

    exported.push(place);
  };

  // One place written at a time, so its files land together. Writing is quick
  // next to fetching and generating, so this queue never holds anything up.
  let commitChain: Promise<void> = Promise.resolve();
  const commit = (prepared: PreparedPlace): Promise<void> => {
    const run = commitChain.then(() => writePrepared(prepared));
    commitChain = run.catch(() => undefined);
    return run;
  };

  // Places are written as they finish, not in list order. In order, one slow
  // write-up held back every place behind it after they were ready, and while
  // it waited no new place could start -- the model sat idle behind its own
  // slowest answer.
  const queue = [...places];
  let stopped: unknown;
  const worker = async (): Promise<void> => {
    while (stopped === undefined) {
      const place = queue.shift();
      if (!place) return;
      try {
        options.signal?.throwIfAborted();
        await commit(await prepare(place));
      } catch (error) {
        // Stop every lane, but let each finish what it is writing first.
        stopped ??= error;
      }
    }
  };
  await Promise.all(Array.from({ length: lanes }, worker));
  if (stopped !== undefined) throw stopped;
  // Every place may have been dropped for want of photos before asking for it;
  // its notes still belong in this README, not after it is written.
  await research;

  // Finishing order is not ranking order; the summary should follow the search.
  const rank = new Map(places.map((place, index) => [place.id, index]));
  exported.sort((a, b) => (rank.get(a.id) ?? 0) - (rank.get(b.id) ?? 0));

  // Photos from an official tourism site are its own, unlike everything else
  // here; whoever opens the folder should not have to find that in a caption.
  const officialPhotos = includeImages
    ? exported.filter((place) => place.images.some((image) => image.source === 'tourism'))
    : [];
  if (officialPhotos.length > 0) {
    const credits = [...new Set(officialPhotos.flatMap((place) => place.images
      .filter((image) => image.source === 'tourism')
      .map((image) => image.credit ?? 'the official tourism site')))];
    notes.push(
      `${officialPhotos.length} place(s) include photos from the official tourism site (${credits.join(', ')}). `
        + 'Those photos are all rights reserved: ask the site for permission before publishing or sharing them. '
        + 'Each one is credited, with the page it came from, in its place\'s PDF.',
    );
  }

  if (options.includeSummary !== false && input.summarySource) {
    try {
      const summary = await renderSummaryPdf(
        { ...input.summarySource, places: exported },
        generatedAt,
      );
      await sink.add(at('_search-summary.pdf'), summary);
    } catch (error) {
      notes.push(`Summary PDF failed (${error instanceof Error ? error.message : String(error)})`);
    }
  }

  if (withoutPhotos > 0) {
    notes.push(
      `${withoutPhotos} place(s) were left out because none of their photos could be `
        + 'downloaded. Set REQUIRE_IMAGES=false to export those as write-ups without pictures.',
    );
  }

  const sharp = await loadSharp();
  if (!sharp) {
    notes.push(
      'sharp could not be loaded, so non-JPEG source images were skipped. '
        + (isPackaged
          ? 'The node_modules folder next to the exe is missing or incomplete.'
          : 'Run `npm install sharp` in the backend to enable format conversion.'),
    );
  }

  await sink.add('README.txt', buildReadme(input, exported.length, generatedAt, notes));

  await sink.finish();
  return { ...sink.written, exportedIds: exported.map((place) => place.id) };
}

function buildReadme(
  input: ArchiveInput,
  placeCount: number,
  generatedAt: Date,
  notes: string[],
): string {
  const lines: string[] = [
    'SMA Place Finder export',
    '===================',
    '',
    `Search      : ${input.keyword}`,
    `City        : ${input.city}`,
    `Country     : ${input.country}`,
    `Places      : ${placeCount}`,
    `Generated   : ${generatedAt.toISOString()}`,
    '',
    'Folder structure',
    '----------------',
    '[Country]/[City]/_search-summary.pdf   Index of every place in this export',
    '[Country]/[City]/[Place]/              One folder per place',
    '    [Place]_details.pdf                Description, contact details, coordinates',
    '    [Place]_01.jpeg ...                Photos, converted to JPEG',
    ...(config.images.exportPhotoWidth > 0
      ? [`                                       (Wikimedia photos wider than ${config.images.exportPhotoWidth} px as its ${standardThumbWidth(config.images.exportPhotoWidth)} px copy)`]
      : []),
    '',
    'Attribution',
    '-----------',
    'Place data (c) OpenStreetMap contributors, licensed under the ODbL.',
    '  https://www.openstreetmap.org/copyright',
    'Imagery comes from Wikimedia Commons / Wikipedia / Wikidata (see each',
    'PDF for the per-image licence and author) and, where configured, Unsplash',
    'under the Unsplash License. Check the licence before any commercial reuse.',
  ];

  if (notes.length > 0) {
    lines.push('', 'Notes', '-----', ...notes.map((note) => `- ${note}`));
  }

  lines.push('');
  return lines.join('\n');
}
