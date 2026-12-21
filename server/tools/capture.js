// Screenshots. Coordinates: at scale 1 one image pixel is one CSS pixel, whatever the
// screen's pixel ratio or the page zoom, and the text next to the image says how to map back.
import { access, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { ref, selector, tabId } from '../schemas.js';

export const MAX_SIDE = 7900;
export const MAX_DATA = 4 * 1024 * 1024; // base64 characters

const num = (n) => String(Math.round(n * 1000) / 1000);
const px = (n) => String(Math.round(n));

/** The requested scale, lowered if a side would exceed MAX_SIDE. */
export function fitScale(width, height, scale) {
  return Math.min(scale, MAX_SIDE / Math.max(width, height));
}

/** Page rectangle for a full-page shot: the first part that fits at this scale. */
export function fullPageRect(info, scale) {
  const limit = Math.floor(MAX_SIDE / scale);
  const width = Math.min(info.docWidth, limit);
  const height = Math.min(info.docHeight, limit);
  return {
    rect: { x: info.docLeft || 0, y: 0, width, height },
    missingWidth: info.docWidth - width,
    missingHeight: info.docHeight - height,
  };
}

/** A viewport-relative box as a page rectangle, clipped to the page. */
export function pageRect(box, info) {
  const left = info.docLeft || 0;
  const x = Math.max(left, box.x + info.scrollX);
  const y = Math.max(0, box.y + info.scrollY);
  const right = Math.min(left + info.docWidth, box.x + info.scrollX + box.width);
  const bottom = Math.min(info.docHeight, box.y + info.scrollY + box.height);
  if (right - x < 1 || bottom - y < 1) throw new Error('That area is outside the page. Check the region against the viewport and page size.');
  return { x, y, width: right - x, height: bottom - y };
}

/** Width and height from a base64 PNG header. */
export function pngSize(data) {
  const head = Buffer.from(data.slice(0, 32), 'base64');
  return { width: head.readUInt32BE(16), height: head.readUInt32BE(20) };
}

/**
 * Take a shot that respects both limits: PNG if it fits, else JPEG, else JPEG at a
 * lower scale. `shoot({scale, format, quality})` returns base64 image data.
 */
export async function captureFit(shoot, scale) {
  let format = 'png';
  let quality;
  let css; // size of the captured area in CSS px, read from the PNG
  for (let attempt = 0; attempt < 6; attempt++) {
    const data = await shoot({ scale, format, quality });
    if (format === 'png') {
      const { width, height } = pngSize(data);
      css = { width: width / scale, height: height / scale };
      const long = Math.max(width, height);
      if (long > MAX_SIDE) { scale *= MAX_SIDE / long; continue; }
    }
    if (data.length <= MAX_DATA) return { data, scale, format, css };
    if (format === 'png') {
      format = 'jpeg';
      quality = 85;
    } else {
      scale *= Math.sqrt(MAX_DATA / data.length) * 0.9;
      quality = 75;
    }
  }
  throw new Error('The screenshot is too large to return. Use a smaller region or a lower scale.');
}

/** How to turn image coordinates into click coordinates. */
export function mapping(scale, dx = 0, dy = 0) {
  const divide = Math.abs(scale - 1) > 1e-6 ? `divide image coordinates by ${num(scale)}` : '';
  const add = Math.round(dx) || Math.round(dy) ? `add (${px(dx)}, ${px(dy)})` : '';
  if (!divide && !add) return '1 px = 1 CSS px';
  const steps = [divide || 'take image coordinates', add].filter(Boolean).join(' and ');
  return `${divide ? `zoom ${num(scale)}x` : '1 px = 1 CSS px'}: ${steps} to get click coordinates`;
}

/** Refuse a bad saveTo before taking the shot. */
export async function checkSavePath(file) {
  if (!path.isAbsolute(file)) throw new Error('saveTo must be an absolute path, e.g. /home/me/Pictures/page.png.');
  if (!/\.png$/i.test(file)) throw new Error('saveTo must end in .png.');
  const taken = await access(file).then(() => true, (e) => e.code !== 'ENOENT');
  if (taken) throw new Error(`${file} already exists. Choose another path.`);
}

/** Write the image to a new file (never overwrites). Returns the path used. */
export async function saveShot(file, { data, format }) {
  const target = format === 'jpeg' ? file.replace(/\.png$/i, '.jpg') : file;
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, Buffer.from(data, 'base64'), { flag: 'wx' });
  return target;
}

async function screenshot(call, args) {
  const { fullPage, region, ref: elRef, selector: sel, saveTo } = args;
  if (saveTo !== undefined) await checkSavePath(saveTo);
  const modes = [fullPage && 'fullPage', region && 'region', (elRef || sel) && 'ref/selector'].filter(Boolean);
  if (modes.length > 1) throw new Error(`Use only one of ${modes.join(', ')}.`);
  const wanted = args.scale ?? 1;

  const shoot = (rect) => async ({ scale, format, quality }) => {
    const reply = await call('screenshot', { tabId: target, rect, scale, format, quality });
    const m = typeof reply?.dataUrl === 'string' && reply.dataUrl.match(/^data:image\/(?:png|jpeg);base64,(.*)$/s);
    if (!m) throw new Error('Extension returned an invalid screenshot');
    return m[1];
  };

  let target = args.tabId;
  const notes = [];
  let shot;
  let subject;

  if (!modes.length) {
    shot = await captureFit(shoot(undefined), wanted);
    subject = `viewport ${px(shot.css.width)}x${px(shot.css.height)}, ${mapping(shot.scale)}`;
  } else {
    const info = await call('capture_info', { tabId: target, ref: elRef, selector: sel });
    let rect;
    let name;
    if (fullPage) {
      const full = fullPageRect(info, wanted);
      rect = full.rect;
      name = `full page ${px(info.docWidth)}x${px(info.docHeight)} CSS px`;
      if (full.missingHeight > 0) notes.push(`Only the top ${px(rect.height)} CSS px are shown; ${px(full.missingHeight)} px below are missing. Use region (y may go beyond the viewport) or a lower scale to see them.`);
      if (full.missingWidth > 0) notes.push(`Only the left ${px(rect.width)} CSS px are shown; ${px(full.missingWidth)} px to the right are missing.`);
    } else {
      rect = pageRect(region ?? info.element, info);
      name = region ? 'region' : `element ${elRef ?? sel}`;
      name += ` x=${px(rect.x - info.scrollX)} y=${px(rect.y - info.scrollY)} ${px(rect.width)}x${px(rect.height)} (viewport CSS px)`;
    }
    shot = await captureFit(shoot(rect), fitScale(rect.width, rect.height, wanted));
    const dx = rect.x - info.scrollX;
    const dy = rect.y - info.scrollY;
    subject = `${name}, ${mapping(shot.scale, dx, dy)}`;
    if (dx < 0 || dy < 0 || dx + rect.width > info.innerWidth || dy + rect.height > info.innerHeight) {
      notes.push(`Parts of this are outside the ${px(info.innerWidth)}x${px(info.innerHeight)} viewport: scroll them into view before clicking by x/y.`);
    }
    if (shot.format === 'png') {
      // Firefox returns a 1x1 placeholder for pages it will not let extensions see.
      const size = pngSize(shot.data);
      if (size.width <= 1 && size.height <= 1 && rect.width * shot.scale > 2) throw new Error('Firefox does not allow capturing this page. Navigate to a normal web page first.');
    }
  }

  if (shot.scale < wanted - 1e-6) notes.push(`Scale reduced from ${num(wanted)} to ${num(shot.scale)} to stay within the image limits (${MAX_SIDE} px, 4 MB).`);
  if (shot.format === 'jpeg') notes.push('Sent as JPEG because the PNG was over 4 MB.');
  if (saveTo !== undefined) notes.push(`Saved to ${await saveShot(saveTo, shot)}`);

  return {
    content: [
      { type: 'image', data: shot.data, mimeType: `image/${shot.format}` },
      { type: 'text', text: [subject, ...notes].join('\n') },
    ],
  };
}

export default function register({ tool, call, z }) {
  const length = z.number().finite();
  tool('screenshot', 'Screenshot a tab (without switching to it): the viewport by default, or fullPage, a region (zoom in with scale), or one element by ref/selector. The text with the image says how to map it to click coordinates.', {
    tabId,
    fullPage: z.boolean().optional().describe('The whole scrollable page.'),
    region: z.object({ x: length, y: length, width: length.positive(), height: length.positive() }).optional().describe('Area in viewport CSS px.'),
    ref,
    selector,
    scale: z.number().min(0.1).max(4).optional().describe('Image px per CSS px, default 1. Use 2-4 to read small details.'),
    saveTo: z.string().optional().describe('Also save it as this new file (absolute path ending in .png), e.g. to upload it with firefox_upload_file.'),
  }, (args) => screenshot(call, args));
}
