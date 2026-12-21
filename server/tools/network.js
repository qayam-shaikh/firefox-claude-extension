import { tabId } from '../schemas.js';

export default function register({ tool, z }) {
  tool(
    'network_requests',
    'List a tab\'s recent network requests (URL, method, type, status, timing, errors; no headers or bodies), newest last. Use it to debug failed loads or API calls. The list resets when the tab navigates; reload the page if it is empty.',
    {
      tabId,
      urlPattern: z.string().optional().describe('Only URLs containing this substring.'),
      type: z.enum(['document', 'script', 'xhr', 'image', 'stylesheet', 'font', 'media', 'websocket', 'other']).optional().describe('xhr includes fetch.'),
      failedOnly: z.boolean().optional().describe('Only network errors and status 400 or higher.'),
      limit: z.number().int().positive().max(500).optional().describe('Newest N matches, default 100.'),
      clear: z.boolean().optional().describe('Empty the tab\'s list after reading it.'),
    },
  );
}
