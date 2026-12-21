// Real OS mouse and keyboard (see PROTOCOL.md, "Real input (v2)").
import { ref, selector, tabId } from '../schemas.js';

export default function register({ tool, z, realInput }) {
  const x = z.number().optional().describe('Viewport x in CSS pixels (use with y).');
  const y = z.number().optional().describe('Viewport y in CSS pixels (use with x).');
  const target = { tabId, ref, selector, x, y };
  const endpoint = z.object({ ref, selector, x, y });
  const REAL = ' This moves the user\'s REAL cursor/keyboard. The Firefox window must be visible on screen (not covered or minimised). Prefer the non-"real" firefox_* tools unless the site ignores synthetic events or you need browser UI or keyboard shortcuts.';

  const real = (name, description, shape) => tool(`real_${name}`, description + REAL, shape, (args) => realInput[name](args));

  real('click', 'Click with the real mouse, by ref, CSS selector or x/y.', { ...target, button: z.enum(['left', 'right', 'middle']).optional().describe('Default left.'), double: z.boolean().optional().describe('Double-click.') });
  real('hover', 'Move the real mouse over an element or point.', target);
  real('drag', 'Drag with the real mouse (left button) from one element/point to another. Both must fit in the viewport together.', { tabId, from: endpoint, to: endpoint });
  real('scroll', 'Scroll with the real mouse wheel over an element or point (default: middle of the page).', { ...target, notches: z.number().int().min(-50).max(50).optional().describe('Wheel notches, default 3 (down). Negative scrolls up.') });
  real('type', 'Type with the real keyboard (US layout: ASCII, newline, tab). With ref/selector the element is clicked first; without, text goes wherever focus is inside Firefox (e.g. the address bar after ctrl+l).', { tabId, ref, selector, text: z.string(), clear: z.boolean().optional().describe('Select all and delete first.'), submit: z.boolean().optional().describe('Press Enter afterwards.') });
  real('key', 'Press a real key combination, e.g. "ctrl+l", "ctrl+t", "Escape", "alt+Left". Works on browser UI.', { tabId, combo: z.string() });
}
