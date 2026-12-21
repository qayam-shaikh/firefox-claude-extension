// Argument schemas shared by several tool modules.
import { z } from 'zod';

export const tabId = z.number().int().optional().describe('Tab id from firefox_list_tabs. Defaults to the active tab of the last-focused window.');
export const ref = z.string().optional().describe('Element ref (e.g. "e12") from firefox_snapshot.');
export const selector = z.string().optional().describe('CSS selector (use if no ref).');
export const SNAP = ' Call firefox_snapshot first to get element refs.';
