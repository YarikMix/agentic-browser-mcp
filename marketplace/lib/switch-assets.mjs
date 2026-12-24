import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

/** @returns {Promise<void>} */
export async function inspectSwitchAssets(directory, expectedId) {
  const info = await fs.lstat(directory);
  assert.ok(info.isDirectory() && !info.isSymbolicLink(), 'Tab switch extension missing or unsafe');
  const files = ['control.html', 'control.js', 'manifest.json', 'marker.html'];
  assert.deepEqual((await fs.readdir(directory)).sort(), files, 'Unexpected tab-switch assets');
  for (const file of files) {
    const stat = await fs.lstat(path.join(directory, file));
    assert.ok(stat.isFile() && !stat.isSymbolicLink() && stat.size > 0, 'Unsafe tab-switch asset');
  }
  const manifest = JSON.parse(await fs.readFile(path.join(directory, 'manifest.json'), 'utf8'));
  assert.deepEqual(Object.keys(manifest).sort(), ['key', 'manifest_version', 'name', 'version']);
  assert.equal(manifest.manifest_version, 3);
  assert.equal(manifest.name, 'Agentic Browser Tab Switch');
  assert.equal(manifest.version, '1.1');
  assert.equal(typeof manifest.key, 'string');
  const digest = createHash('sha256').update(Buffer.from(manifest.key, 'base64')).digest();
  const id = [...digest.subarray(0, 16)].map(byte =>
    String.fromCharCode(97 + (byte >> 4), 97 + (byte & 15))).join('');
  assert.equal(id, expectedId, 'Tab switch identity mismatch');
}
