/**
 * Worker thread for the scanner's heavy work: hashing files and archive entries, and rebuilding compressed disc
 * images (CSO/ZSO, WBFS, CISO, RVZ/WIA) to hash them. Imports nothing that reads the server's configuration.
 */
import { parentPort } from 'node:worker_threads';
import { spawn } from 'node:child_process';
import { hashFile, hashStream } from './hash.js';
import { openDiscImage } from './discimage.js';
import { RvzReader } from './rvz.js';
import type { HashTask } from './hashpool.js';

async function run(t: HashTask) {
  if (t.kind === 'file') return hashFile(t.file, t.headerType);
  if (t.kind === 'entry') {
    const p = spawn(t.sevenZip, ['e', '-so', t.file, t.entry], { stdio: ['ignore', 'pipe', 'ignore'] });
    return hashStream(p.stdout, t.headerType, t.size);
  }
  const r = t.kind === 'rvz' ? await RvzReader.open(t.file) : await openDiscImage(t.file);
  if (!r) throw new Error(`Not a disc image: ${t.file}`);
  try {
    return await r.hashIso();
  } finally {
    await r.close();
  }
}

parentPort!.on('message', async (msg: { id: number; task: HashTask }) => {
  try {
    parentPort!.postMessage({ id: msg.id, result: await run(msg.task) });
  } catch (e) {
    parentPort!.postMessage({ id: msg.id, error: e instanceof Error ? e.message : String(e) });
  }
});
