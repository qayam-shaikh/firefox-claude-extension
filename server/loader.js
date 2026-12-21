// Loads tool modules from a directory and wires them into the MCP server.
// A module is: export default function register(api) { api.tool(...) }.
import { readdirSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';

export async function loadTools({ dir, mcp, call, log, realInput, onEvent = () => {} }) {
  const before = [];
  const after = [];
  const extras = [];

  // The reply Claude sees: the result, plus whatever addToResult functions have to say.
  async function toReply(name, result) {
    const extra = {};
    for (const fn of extras) {
      try { Object.assign(extra, await fn(name)); }
      catch (e) { log(`addToResult failed (${name}):`, e?.message ?? String(e)); }
    }
    const text = (value) => ({ type: 'text', text: JSON.stringify(value) });
    const any = Object.keys(extra).length > 0;
    if (Array.isArray(result?.content)) return any ? { ...result, content: [...result.content, text(extra)] } : result;
    if (Array.isArray(result)) return { content: any ? [text(result), text(extra)] : [text(result)] };
    return { content: [text({ ...result, ...extra })] };
  }

  function tool(name, description, shape, handler = (args) => call(name, args)) {
    mcp.registerTool(`firefox_${name}`, { description, inputSchema: shape }, async (args) => {
      let result;
      let error;
      let reply;
      try {
        for (const fn of before) await fn(name, args);
        result = await handler(args);
        reply = await toReply(name, result);
      } catch (e) {
        error = e;
        reply = { isError: true, content: [{ type: 'text', text: e?.message ?? String(e) }] };
      }
      for (const fn of after) {
        try { await fn({ name, args, result, error }); }
        catch (e) { log(`afterTool hook failed (${name}):`, e?.message ?? String(e)); }
      }
      return reply;
    });
  }

  const api = {
    tool, call, log, z, realInput, state: {},
    beforeTool: (fn) => { before.push(fn); },
    afterTool: (fn) => { after.push(fn); },
    addToResult: (fn) => { extras.push(fn); }, // fn(name) -> fields to add to that tool's result
    onEvent, // onEvent(event, fn): something the extension reports by itself
  };

  for (const file of readdirSync(dir).sort()) {
    if (!file.endsWith('.js')) continue;
    const { default: register } = await import(pathToFileURL(path.join(dir, file)).href);
    await register(api);
  }
}
