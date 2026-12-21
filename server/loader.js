// Loads tool modules from a directory and wires them into the MCP server.
// A module is: export default function register(api) { api.tool(...) }.
import { readdirSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';

export async function loadTools({ dir, mcp, call, log, realInput }) {
  const before = [];
  const after = [];

  function tool(name, description, shape, handler = (args) => call(name, args)) {
    mcp.registerTool(`firefox_${name}`, { description, inputSchema: shape }, async (args) => {
      let result;
      let error;
      let reply;
      try {
        for (const fn of before) await fn(name, args);
        result = await handler(args);
        reply = Array.isArray(result?.content) ? result : { content: [{ type: 'text', text: JSON.stringify(result ?? {}) }] };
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
  };

  for (const file of readdirSync(dir).sort()) {
    if (!file.endsWith('.js')) continue;
    const { default: register } = await import(pathToFileURL(path.join(dir, file)).href);
    await register(api);
  }
}
