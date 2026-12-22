// Tabs, navigation, reading the page and running code.
import { SNAP, tabId } from '../schemas.js';

export default function register({ tool, z }) {
  tool('list_tabs', 'List all open Firefox tabs (tabId, windowId, url, title, active).', {});
  tool('new_tab', 'Open a new tab, optionally at a URL. Returns its tabId.', { url: z.string().optional() });
  tool('close_tab', 'Close a tab.', { tabId: z.number().int() });
  tool('activate_tab', 'Switch to a tab.', { tabId: z.number().int() });
  tool('navigate', 'Navigate a tab to a URL and wait for load. Returns final url and title.', { tabId, url: z.string() });
  tool('go_back', 'Go back in tab history.', { tabId });
  tool('go_forward', 'Go forward in tab history.', { tabId });
  tool('reload', 'Reload a tab.', { tabId });
  tool('get_text', 'Get the visible text of a page, including text inside web components (shadow DOM). Text inside frames is not included. A note says when something was left out.', { tabId, maxChars: z.number().int().positive().optional().describe('Default 50000.') });
  tool('snapshot', 'List interactive elements on the page with refs (eN), role, name, value, href, including those inside web components (shadow DOM). Frames are listed (role iframe) but their content is not. truncated/total say when maxItems cut the list. Call this BEFORE firefox_click, firefox_type, firefox_select_option or firefox_scroll with a ref; refs go stale after page changes, so re-snapshot.', { tabId, maxItems: z.number().int().positive().optional().describe('Default 300.') });
  tool('eval_js', 'Run JavaScript in the page context; result is JSON-serialised.', { tabId, code: z.string() });
}
