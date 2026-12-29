import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { env } from '../config/env.js';
import { HttpError } from './http.js';

/** EmulatorJS systems for ours: the cartridge ones, whose saves and savestates its cores also take */
export const WEB_SAVE_SYSTEMS: Record<string, string> = {
  nes: 'nes', fds: 'nes', snes: 'snes', gb: 'gb', gbc: 'gb', gba: 'gba', md: 'segaMD', sms: 'segaMS', gg: 'segaGG', sega32x: 'sega32x',
  pcengine: 'pce', ngp: 'ngp', ngpc: 'ngp', wswan: 'ws', wswanc: 'ws', lynx: 'lynx', a7800: 'atari7800', atari2600: 'atari2600',
  virtualboy: 'vb', colecovision: 'coleco',
};

/** Every system a game can be tried on in the browser: a system or core of EmulatorJS, or "webmsx". None needs a BIOS */
export const WEB_SYSTEMS: Record<string, string> = {
  ...WEB_SAVE_SYSTEMS,
  psx: 'psx', psp: 'psp', saturn: 'segaSaturn', n64: 'n64', nds: 'desmume2015', fbneo: 'arcade', supergrafx: 'pce', sg1000: 'genesis_plus_gx',
  pico: 'picodrive', atari5200: 'atari5200', jaguar: 'jaguar', c64: 'c64', c20: 'vic20', cplus4: 'plus4', zxspectrum: 'fuse',
  msx1: 'webmsx', msx2: 'webmsx',
};

// WebMSX with its free BIOS. It names no licence, so Rommancer does not ship it: each server fetches this exact file
// from its author's repository the first time an MSX game is played
const WEBMSX = {
  url: 'https://raw.githubusercontent.com/ppeccin/WebMSX/4f4009e86d3e0bb9be7dcd7f0a582b0cd411d660/release/stable/6.0/cbios/embedded/wmsx.js',
  sha256: 'b620f8c812638bed93c5cfb88ddda010ff04d120b7e655e24468257cd4568a40',
};
export async function webMsxFile(): Promise<string> {
  const file = path.join(env.dataDir, 'emulators', `webmsx-${WEBMSX.sha256.slice(0, 12)}.js`);
  if (fs.existsSync(file)) return file;
  try {
    const r = await fetch(WEBMSX.url, { headers: { 'User-Agent': env.userAgent }, signal: AbortSignal.timeout(60_000) });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const body = Buffer.from(await r.arrayBuffer());
    if (crypto.createHash('sha256').update(body).digest('hex') !== WEBMSX.sha256) throw new Error('unexpected contents');
    await fs.promises.mkdir(path.dirname(file), { recursive: true });
    const tmp = `${file}.${crypto.randomBytes(4).toString('hex')}`;
    await fs.promises.writeFile(tmp, body);
    await fs.promises.rename(tmp, file);
  } catch (e) {
    throw new HttpError(502, `The server could not download the MSX emulator (WebMSX): ${(e as Error).message}`);
  }
  return file;
}
