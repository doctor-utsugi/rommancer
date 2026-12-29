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
