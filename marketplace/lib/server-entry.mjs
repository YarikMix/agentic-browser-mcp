import fs from 'node:fs/promises';
import path from 'node:path';

/** Принимает единственный физический GN-вход, объявленный manifest сервера. */
export async function resolveServerEntrypoint(pluginRoot) {
  const root = await fs.realpath(pluginRoot);
  const regular = async relative => {
    const file = path.join(root, relative);
    const info = await fs.lstat(file);
    if (
      !info.isFile() || info.isSymbolicLink() || info.nlink !== 1 ||
      (process.getuid && info.uid !== process.getuid()) ||
      await fs.realpath(file) !== file
    ) {throw new Error('Invalid server asset');}
    return file;
  };
  const server = path.join(root, 'server');
  const info = await fs.lstat(server);
  if (!info.isDirectory() || info.isSymbolicLink() || await fs.realpath(server) !== server) {
    throw new Error('Invalid plugin server directory');
  }
  const manifest = await regular('server/package.json');
  const metadata = JSON.parse(await fs.readFile(manifest, 'utf8'));
  const entry = './out/Default/gen/src/bin/chrome-devtools-mcp.js';
  if (metadata?.bin?.['chrome-devtools-mcp'] !== entry || Object.keys(metadata.bin).length !== 1) {
    throw new Error('Unsupported server entrypoint');
  }
  return regular(path.join('server', entry));
}
