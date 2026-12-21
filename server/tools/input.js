// Synthetic (in-page) input.
import { ref, selector, SNAP, tabId } from '../schemas.js';

export default function register({ tool, z }) {
  tool('click', 'Click an element by ref (from firefox_snapshot), CSS selector, or x/y coordinates.' + SNAP, { tabId, ref, selector, x: z.number().optional(), y: z.number().optional() });
  tool('type', 'Type text into an input/textarea/contenteditable by ref or selector.' + SNAP, { tabId, ref, selector, text: z.string(), clear: z.boolean().optional().describe('Clear existing value first.'), submit: z.boolean().optional().describe('Press Enter / submit the form afterwards.') });
  tool('press_key', 'Press a key on the focused element, e.g. "Enter", "Escape", "Tab", "ArrowDown".', { tabId, key: z.string() });
  tool('scroll', 'Scroll an element into view (ref/selector) or scroll the page by dy pixels (default 600).', { tabId, ref, selector, dy: z.number().optional() });
  tool('select_option', 'Choose an option in a <select> by value.' + SNAP, { tabId, ref, selector, value: z.string() });
  tool('wait_for', 'Wait until a CSS selector or text appears. Returns {found}.', { tabId, selector, text: z.string().optional(), timeoutMs: z.number().int().positive().optional().describe('Default 10000.') });
}
