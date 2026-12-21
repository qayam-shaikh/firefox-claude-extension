// Screenshots.
import { tabId } from '../schemas.js';

export default function register({ tool, call }) {
  tool('screenshot', 'Screenshot the visible area of a tab as a PNG image (activates the tab first).', { tabId }, async (args) => {
    const data = await call('screenshot', args);
    const url = data?.dataUrl;
    const m = typeof url === 'string' && url.match(/^data:(image\/[\w+.-]+);base64,(.*)$/s);
    if (!m) throw new Error('Extension returned an invalid screenshot');
    return { content: [{ type: 'image', data: m[2], mimeType: 'image/png' }] };
  });
}
