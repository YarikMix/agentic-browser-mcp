import fs from 'node:fs/promises';
import path from 'node:path';

const entries = new Set([
  './build/src/bin/chrome-devtools-mcp.js',
  './out/Default/gen/src/bin/chrome-devtools-mcp.js',
]);
const inside = (parent, child) => child.startsWith(parent + path.sep);

/** Resolve only known, physically contained release entrypoints before launch. */
export async function resolveServerEntrypoint(pluginRoot) {
  const root = await fs.realpath(pluginRoot);
  const server = await fs.realpath(path.join(root, 'server'));
  if (!inside(root, server)) {throw new Error('Invalid plugin server directory');}
  const manifest = await fs.realpath(path.join(server, 'package.json'));
  if (!inside(server, manifest)) {throw new Error('Invalid server package');}
  const metadata = JSON.parse(await fs.readFile(manifest, 'utf8'));
  const entry = metadata?.bin?.['chrome-devtools-mcp'];
  if (!entries.has(entry)) {throw new Error('Unsupported server entrypoint');}
  const resolved = await fs.realpath(path.join(server, entry));
  if (!inside(server, resolved) || !(await fs.stat(resolved)).isFile())
    {throw new Error('Invalid server entrypoint');}
  return resolved;
}
