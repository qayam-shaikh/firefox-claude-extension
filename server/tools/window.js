// Window resize.
import { tabId } from '../schemas.js';

/** Plain-English note when the window did not end up as asked, else undefined. */
export function resizeNote({ width, height, state }, actual) {
  const wanted = width || height ? 'normal' : state;
  const off = [];
  if (width && actual.width !== width) off.push(`width ${width}`);
  if (height && actual.height !== height) off.push(`height ${height}`);
  if (wanted && actual.state !== wanted) off.push(`state ${wanted}`);
  if (!off.length) return undefined;
  return `Asked for ${off.join(' and ')}, but the window is ${actual.width}x${actual.height}, ${actual.state}. `
    + 'The window manager or Firefox refused or adjusted it (Wayland, tiling, screen size or minimum window size); work with the actual size.';
}

export default function register({ tool, call, z }) {
  const side = z.number().int().min(100).max(10000).optional();
  tool('resize_window', 'Resize, maximize, minimize or fullscreen the Firefox window, e.g. to test a responsive layout. Returns the size it actually got (window and viewport).', {
    tabId,
    width: side.describe('Outer window width in px.'),
    height: side.describe('Outer window height in px.'),
    state: z.enum(['normal', 'maximized', 'minimized', 'fullscreen']).optional(),
  }, async (args) => {
    if ((args.width || args.height) && args.state && args.state !== 'normal') {
      throw new Error(`width/height only work on a normal window. Pass either a size or state "${args.state}", not both.`);
    }
    if (!args.width && !args.height && !args.state) throw new Error('Pass width, height or state.');
    const actual = await call('resize_window', args);
    const note = resizeNote(args, actual);
    return note ? { ...actual, note } : actual;
  });
}
