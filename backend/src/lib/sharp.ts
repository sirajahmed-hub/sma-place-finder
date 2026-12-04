import { createRequire } from 'node:module';
import path from 'node:path';
import { isPackaged } from '../config.js';

/**
 * sharp is a native module. If the install failed (common on locked-down
 * Windows/Alpine boxes) callers degrade -- JPEG bytes pass through untouched,
 * sizes go unread -- rather than the server crashing.
 *
 * Load it only through here. A plain `import sharp from 'sharp'` anywhere in
 * the server stops the packaged exe at startup with "Cannot find module
 * 'sharp'", because the exe carries sharp beside itself, not inside.
 */
export type SharpModule = typeof import('sharp');
let sharpModule: SharpModule | null | undefined;

export async function loadSharp(): Promise<SharpModule | null> {
  if (sharpModule !== undefined) return sharpModule;

  try {
    sharpModule = (await import('sharp')).default as unknown as SharpModule;
    return sharpModule;
  } catch {
    // Fall through to the packaged lookup below.
  }

  // Inside the exe the bundle has no node_modules of its own: sharp is a
  // native module, so it ships as a real folder beside the executable and has
  // to be required from there by absolute path.
  if (isPackaged) {
    try {
      const beside = path.join(path.dirname(process.execPath), 'node_modules', 'sharp');
      const requireBeside = createRequire(path.join(path.dirname(process.execPath), 'index.cjs'));
      sharpModule = requireBeside(beside) as SharpModule;
      return sharpModule;
    } catch {
      // Genuinely unavailable.
    }
  }

  sharpModule = null;
  return sharpModule;
}
