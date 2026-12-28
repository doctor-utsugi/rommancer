/**
 * API for the devices' event scripts (ES-DE game-start/game-end, Batocera/Knulli). The script knows no
 * formats: it asks for a rom's save paths, sends the files and downloads what the server says, already converted.
 */
import path from 'node:path';
import express, { Router, type Request } from 'express';
import type { Device, Emulator, Firmware } from '@prisma/client';
import { prisma } from '../../lib/prisma.js';
import { hasPermission, normalizePermissions } from '../../lib/permissions.js';
import { sha256 } from '../../lib/crypto.js';
import { HttpError, badRequest } from '../../lib/http.js';
import { copiesSystem, folderFor, layoutOf, systemFilterOf, type DeviceLayout } from '../devices/sink.js';
import { raDefaults } from '../../seed/data.js';
import { contentFor, coreVersionOf, decide, deviceFileName, deviceThumbPath, findLogicalSave, receiveFromDevice, saveDirs, saveHash, setBase, settleHeldConflict, sha1 } from './core.js';
import { THUMB_MAX, identifyRom, parseSaveFile, readThumb, saveHistory, storeThumb, looseRomFile, romForSave } from './service.js';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { env } from '../../config/env.js';
import { extractEntryStream } from '../../lib/tools.js';
import { resolveListFiles, unknownKey } from '../lists/service.js';
import { resolveConflict } from './core.js';
import { pipeline } from 'node:stream/promises';
import { normalizeTitle, parseRomName } from '../../lib/romname.js';
import { ingestUnknown, ingestUnverified, ingestVerified } from '../uploads/ingest.js';
import { acceptsUnknownFiles } from '../roms/destination.js';
import { serverKey } from '../devices/ssh.js';
import { devicePlan } from '../devices/plan.js';
import { metaLines } from '../devices/esmeta.js';
import { looseWanted, prunePlan, queuePrunePulls, wantedPlan, wantLoose } from '../devices/prune.js';
import { deviceUser, listsPreview, setDeviceLists, visibleLists } from '../devices/lists.js';
import { Prisma } from '@prisma/client';
import { storeWifiBands } from '../devconfig/service.js';
import { cardAction, cardHash, commitOffer, deviceCard, entryFolderState, findDeviceCard, gameForSerial, gcCardFile, gciFolder, hasWantedSaves, isCardEmulator, namedCard, observeCard, prepareCard, pspFolder, recordOffer, type EntryFolder } from './cards.js';
import { codecFor } from './cardcodec.js';
import { takeNudge } from './nudge.js';
import { CORE_NAMES } from './core-names.js';
import { romOfSystem, systemForFolder, systemForPlatform, systemIndex } from '../scanner/systems.js';
import { FAN_WORK, FIRST_ASK, normTitle, probeRound, probesOf, serialMatch, wantsProbe } from './probe.js';
import { isManaged } from '../journeys/service.js';

const PARTIAL_FILE = /\.(part|rommancer-tmp|rommancer-bak)$/i;

export const agentRouter = Router();

/** Requests still to be sent: "sending" ones whose transfer died with the server are sent again */
export const OPEN_PULL = ['pending', 'sending'];
/**
 * Roms a device is downloading from the server, for the web app's activity: what its last plan offered that it
 * lacked, what it has taken since, and the file going out now (its socket's bytes written since it started)
 */
export interface RomDownload {
  expected: number;
  bytesExpected: number;
  done: number;
  bytesDone: number;
  current: { name: string; size: number; sent: () => number } | null;
  at: number;
}
export const romDownloads = new Map<number, RomDownload>();

/** Transfers in progress, for the progress shown in the web app (bytes received so far) */
export const pullTransfers = new Map<number, { received: number; size: number; startedAt: number }>();

/** homeRoot: the device's own root while a computer syncs its card under another one for this request */
type AgentDevice = Device & { firmware: Firmware; homeRoot?: string };

const ROOT = /^(\/|[A-Za-z]:\/)/;
const trimRoot = (r: string) => r.replace(/\/+$/, '');
/** A path under one root moved under another (same relative part) */
const reroot = (p: string, from: string, to: string) => (p.startsWith(trimRoot(from) + '/') ? trimRoot(to) + p.slice(trimRoot(from).length) : p);

const b64 = (v: string | undefined) => (v ? Buffer.from(v, 'base64').toString('utf8') : '');

export async function deviceFromToken(req: Request): Promise<AgentDevice> {
  const token = req.header('x-device-token');
  if (!token) throw new HttpError(401, 'Missing device token');
  // The console's own key, or the key of one of its SD cards synced from a computer
  const device =
    (await prisma.device.findUnique({ where: { tokenHash: sha256(token) }, include: { firmware: true } })) ??
    (await prisma.deviceToken.findUnique({ where: { tokenHash: sha256(token) }, include: { device: { include: { firmware: true } } } }))?.device;
  if (!device) throw new HttpError(401, 'Invalid device token');
  // SD cards synced from a computer are mounted wherever the computer puts them: the client says where.
  // A card that only lives in a computer moves its root for good; the card of a console that syncs by itself
  // is only seen under the computer's mount for this request (its own paths stay the console's).
  const root = b64(req.header('x-device-root-b64'));
  const temp = b64(req.header('x-device-root-temp-b64'));
  const moved = ROOT.test(root) && root.length <= 512 && trimRoot(root) !== trimRoot(device.rootPath);
  if ((moved || ROOT.test(temp)) && await prisma.journeyBinding.count({ where: { deviceId: device.id } }))
    throw new HttpError(409, 'Journey-managed consoles require explicit path reconciliation before changing their storage mount');
  // "Seen" needs no write on every request (a rom download is one): the web app calls a device online for a minute
  const stale = !device.lastSeenAt || Date.now() - device.lastSeenAt.getTime() > SEEN_EVERY_MS;
  if (stale || moved) await prisma.device.update({ where: { id: device.id }, data: { lastSeenAt: new Date(), ...(moved ? { rootPath: root } : {}) } });
  if (ROOT.test(temp) && temp.length <= 512) return { ...device, rootPath: temp, homeRoot: device.rootPath };
  return moved ? { ...device, rootPath: root } : device;
}

/**
 * "X-Space: <free bytes> <total bytes>" of the device's storage, measured by the client just now: kept for the list
 * copy budget, and applied to DEVICE so the plan of this very request uses it
 */
export async function storeSpace<D extends Device>(device: D, req: Request): Promise<D> {
  const space = req.header('x-space')?.trim().split(/\s+/).map(Number);
  if (space?.length !== 2 || !space.every((n) => Number.isFinite(n) && n >= 0)) return device;
  const data = { spaceFree: BigInt(Math.round(space[0])), spaceTotal: BigInt(Math.round(space[1])), spaceAt: new Date() };
  await prisma.device.update({ where: { id: device.id }, data });
  return { ...device, ...data };
}

const SEEN_EVERY_MS = 15_000;
const INVENTORY_REFRESH_MS = 30 * 60_000;

/** Emulators by slug, kept a minute (every rom of a sync asks for one) */
const emulatorCache = new Map<string, { at: number; emu: Emulator }>();
async function emulatorBySlug(slug: string) {
  const hit = emulatorCache.get(slug);
  if (hit && Date.now() - hit.at < 60_000) return hit.emu;
  const emu = await prisma.emulator.findUniqueOrThrow({ where: { slug } });
  emulatorCache.set(slug, { at: Date.now(), emu });
  return emu;
}

/** The emulator of a RetroArch core by the name it gives its save folder, made on first sight like registerUnknownCores */
async function emulatorForCore(core: string) {
  const slug = 'ra-' + core.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  // A folder named after a standalone emulator ("melonDS (standalone)") is that emulator's, not a core's
  const known = (await prisma.emulator.findFirst({ where: { OR: [{ core }, { core: null, name: core }] } })) ?? (await emulatorBySlug(slug).catch(() => null));
  if (known) return known;
  const ps1 = /psx|pcsx|swanstation|duckstation/i.test(core);
  return prisma.emulator.upsert({ where: { slug }, create: { slug, name: `RetroArch ${core}`, core, saveFormat: ps1 ? 'ps1card' : 'raw', saveExt: '.srm', stateExt: '.state' }, update: {} });
}

/**
 * Where saves really live on a device with a folder per core, learnt from where its emulators write (saves and states
 * no other device and not the web sent): each game's core is the folder of its newest such file, so games saved with
 * another core (a per-game core choice) keep theirs; a system's is the core of its newest such file, for its games
 * the emulator never saved here. Any core, no list of them.
 */
async function learnCores(device: AgentDevice, present: Map<string, string>, mtimes: Map<string, number>, roms: string[]) {
  const layout = layoutOf(device);
  if (!coreLayout(layout) || !present.size) return;
  const delivered = new Set(
    (
      await prisma.saveVersion.findMany({
        where: { sha1: { in: [...new Set(present.values())] }, save: { userId: device.userId }, OR: [{ sourceDeviceId: null }, { sourceDeviceId: { not: device.id } }] },
        select: { sha1: true },
      })
    ).map((v) => v.sha1),
  );
  const romByBase = new Map(roms.map((r) => [path.posix.basename(r).replace(/\.[^.]+$/, ''), r]));
  const perRom = new Map<string, { slug: string; core: string; at: number }>();
  for (const [file, sha] of present) {
    if (delivered.has(sha)) continue;
    const name = path.posix.basename(file);
    const stem = name.replace(/\.state\d*(\.auto)?$/i, '');
    const rom = romByBase.get(stem !== name ? stem : name.replace(/\.[^.]+$/, ''));
    const ctx = rom ? await romContext(device, rom).catch(() => null) : null;
    const core = path.posix.basename(path.posix.dirname(file));
    const emu = ctx ? await prisma.emulator.findFirst({ where: { core } }) : null;
    if (!ctx || !emu || !candidatePaths(ctx, emu).some((f) => f.path === file)) continue;
    const at = mtimes.get(file) ?? 0;
    if (!perRom.has(ctx.baseName) || at > perRom.get(ctx.baseName)!.at) perRom.set(ctx.baseName, { slug: ctx.slug, core, at });
  }
  const defaultCore = async (slug: string) => (await emulatorBySlug(layout.systemMap[slug]?.emulator ?? raDefaults[slug] ?? '').catch(() => null))?.core ?? null;
  const sysBefore = (device.systemCores ?? {}) as Record<string, string>;
  const romBefore = (device.romCores ?? {}) as Record<string, string>;
  const systems = { ...sysBefore };
  const newest = new Map<string, { core: string; at: number }>();
  for (const { slug, core, at } of perRom.values()) if (!newest.has(slug) || at > newest.get(slug)!.at) newest.set(slug, { core, at });
  for (const [slug, { core }] of newest) systems[slug] = core;
  const romCores = { ...romBefore };
  // Kept once seen: a game's newest file may later be one another device sent, in the folder chosen for it
  for (const [base, { core }] of perRom) romCores[base] = core;
  // A game whose core changed: what this device had synced was in the old folder, so the new folder's files have no
  // known base (a different one there is a conflict, never an upload over the synced save)
  for (const [base, { slug }] of perRom) {
    const was = romBefore[base] ?? sysBefore[slug] ?? (await defaultCore(slug));
    if (was !== (romCores[base] ?? systems[slug])) await prisma.saveDeviceState.deleteMany({ where: { deviceId: device.id, save: { baseName: base } } });
  }
  if (JSON.stringify([systems, romCores]) === JSON.stringify([sysBefore, romBefore])) return;
  device.systemCores = systems;
  device.romCores = romCores;
  await prisma.device.update({ where: { id: device.id }, data: { systemCores: systems, romCores } });
}

/** A RetroArch core as a frontend names it (a file, "mgba_libretro_android.so", or "mgba"): the name of its save folder */
function coreNameOf(core: string) {
  const stem = path.posix.basename(core.replace(/\\/g, '/')).replace(/\.(so|dll|dylib)$/i, '').replace(/_android$/i, '').replace(/_libretro$/i, '');
  return CORE_NAMES[stem] ?? null;
}

/**
 * The cores a frontend on the device runs games with (Daijishō's players, ES-DE's emulators): "fsys<TAB>folder<TAB>
 * core<TAB>platform" for a system's games, "fgame<TAB>rom<TAB>core" for a game with one of its own. Taken only for
 * systems and games whose saves were never seen here (learnCores tells those), so a save arriving for a game not
 * played here yet goes to the folder of the core that will open it. A standalone emulator ("emu:melonds") counts
 * by its name, as a folder of a standalone emulator does (emulatorForCore); one of memory cards or save folders
 * (DuckStation, PCSX2, PPSSPP, Dolphin) is left out: its saves are found in its own folders, whatever runs the game
 */
async function learnFrontendCores(device: AgentDevice, systems: string[][], games: string[][]) {
  if ((!systems.length && !games.length) || !coreLayout(layoutOf(device))) return;
  const idx = await systemIndex();
  const standalone = new Map<string, string | null>();
  const coreName = async (core: string) => {
    if (!core.startsWith('emu:')) return coreNameOf(core);
    const slug = core.slice(4);
    if (!standalone.has(slug)) {
      const emu = await prisma.emulator.findUnique({ where: { slug } });
      standalone.set(slug, emu && !emu.core && !isCardEmulator(emu) ? emu.name : null);
    }
    return standalone.get(slug)!;
  };
  const sysBefore = (device.systemCores ?? {}) as Record<string, string>;
  const romBefore = (device.romCores ?? {}) as Record<string, string>;
  const sys = { ...sysBefore };
  const roms = { ...romBefore };
  const found: { slug: string; name: string; exact: boolean }[] = [];
  for (const [folder, core, platform] of systems) {
    const name = await coreName(core ?? '');
    const base = path.posix.basename(folder ?? '');
    const slug = systemForFolder(idx, base)?.slug ?? (platform ? await systemForPlatform(platform) : null);
    if (name && slug) found.push({ slug, name, exact: base.toLowerCase() === slug });
  }
  // Several folders of one system (ES-DE's "arcade" and "fbneo"): the one named as it first
  found.sort((a, b) => Number(b.exact) - Number(a.exact));
  for (const { slug, name } of found) if (!(slug in sys)) sys[slug] = name;
  for (const [rom, core] of games) {
    const name = await coreName(core ?? '');
    const base = path.posix.basename(rom ?? '').replace(/\.[^.]+$/, '');
    if (name && base && !(base in roms)) roms[base] = name;
  }
  if (JSON.stringify([sys, roms]) === JSON.stringify([sysBefore, romBefore])) return;
  device.systemCores = sys;
  device.romCores = roms;
  await prisma.device.update({ where: { id: device.id }, data: { systemCores: sys, romCores: roms } });
}

/** Extensions that belong to one system only (".gb", ".sfc"...), to tell a rom's system without its folder */
let extSystems: { at: number; map: Map<string, string>; exts: Map<string, string[]> } | null = null;
async function systemsByExtension() {
  if (!extSystems || Date.now() - extSystems.at > 10 * 60_000) {
    const rows = await prisma.system.findMany({ select: { slug: true, extensions: true } });
    const owners = new Map<string, string[]>();
    const exts = new Map<string, string[]>();
    for (const r of rows) {
      const list = (Array.isArray(r.extensions) ? (r.extensions as string[]) : []).map((e) => e.toLowerCase());
      exts.set(r.slug, list);
      for (const e of list) owners.set(e, [...(owners.get(e) ?? []), r.slug]);
    }
    extSystems = { at: Date.now(), map: new Map([...owners].filter(([, s]) => s.length === 1).map(([e, s]) => [e, s[0]])), exts };
  }
  return extSystems;
}

/**
 * The system folder a path under the roms folder is in: the first folder, or a deeper one the firmware names
 * (the Analogue Pocket's "snes/common")
 */
function systemFolder(layout: DeviceLayout, afterRoms: string) {
  const deep = Object.values(layout.systemMap)
    .map((v) => v.folder)
    .filter((f) => f.includes('/') && afterRoms.startsWith(`${f}/`))
    .sort((a, b) => b.length - a.length)[0];
  return deep ?? afterRoms.split('/')[0];
}

/** A rom's system on a device: its folder, the card's only system when the extension fits, or the extension */
async function systemOf(layout: DeviceLayout, folder: string, romPath: string): Promise<string | null> {
  const byFolder = Object.entries(layout.systemMap).find(([, v]) => v.folder === folder && v.folder !== '')?.[0];
  if (byFolder) return byFolder;
  // A folder named as other firmwares name it ("megadrive" where ES-DE says "genesis")
  if (folder) {
    const known = systemForFolder(await systemIndex(), folder);
    if (known) return known.slug;
  }
  const ext = path.posix.extname(romPath).toLowerCase();
  const { map, exts } = await systemsByExtension();
  const only = Object.keys(layout.systemMap);
  if (only.length === 1 && (exts.get(only[0]) ?? []).includes(ext)) return only[0];
  return map.get(ext) ?? (only.length === 1 && !map.has(ext) && !ext ? only[0] : null);
}

/**
 * What a frontend on the device (LaunchBox) says about the games it launches, sent with each sync: every emulator
 * setup (an emulator, or "core:<name>" for a RetroArch core, with its save and state folders; null keeps them next
 * to the rom) and, by rom path, the game's system and setup
 */
export interface LauncherInfo {
  setups: Record<string, { emulator: string; saves: string | null; states: string | null; savesLayout: string; statesLayout: string }>;
  roms: Record<string, { system: string; setup: string }>;
}

const launcherOf = (device: Device) => (device.launcher ?? null) as LauncherInfo | null;

/** "setup<TAB>key<TAB>emulator<TAB>saves|-<TAB>states|-<TAB>saves layout<TAB>states layout" lines and the platform
 * and setup at the end of rom lines; the platform names a system the way the frontend does */
async function readLauncher(setups: string[][], roms: { path: string; platform: string; setup: string }[]): Promise<LauncherInfo | null> {
  if (!setups.length) return null;
  const info: LauncherInfo = { setups: {}, roms: {} };
  const dir = (v: string | undefined) => (v && v !== '-' ? v.replace(/\/+$/, '') : null);
  for (const [key, emulator, saves, states, savesLayout, statesLayout] of setups) {
    if (key && emulator) info.setups[key] = { emulator, saves: dir(saves), states: dir(states), savesLayout: savesLayout || 'flat', statesLayout: statesLayout || savesLayout || 'flat' };
  }
  const systems = new Map<string, string | null>();
  for (const r of roms) {
    if (!info.setups[r.setup]) continue;
    if (!systems.has(r.platform)) systems.set(r.platform, await systemForPlatform(r.platform));
    const system = systems.get(r.platform);
    if (system) info.roms[r.path] = { system, setup: r.setup };
  }
  return info;
}

/** A rom's system and emulator as its frontend has them, the setup's folders as the layout (absolute ones) */
async function launcherContext(device: AgentDevice, romPath: string) {
  const info = launcherOf(device);
  const game = info?.roms[device.homeRoot ? reroot(romPath, device.rootPath, device.homeRoot) : romPath];
  const setup = game && info!.setups[game.setup];
  if (!game || !setup) return null;
  const emu = setup.emulator.startsWith('core:') ? await emulatorForCore(setup.emulator.slice(5)) : await emulatorBySlug(setup.emulator).catch(() => null);
  if (!emu) return null;
  const layout: DeviceLayout = {
    ...layoutOf(device),
    savesRoot: setup.saves ?? '',
    statesRoot: setup.states ?? '',
    savesLayout: setup.saves ? setup.savesLayout : 'beside',
    statesLayout: setup.states ? setup.statesLayout : 'beside',
  };
  const baseName = path.posix.basename(romPath).replace(/\.[^.]+$/, '');
  return { layout, slug: game.system, emu, baseName, root: '', rel: romPath, reported: true, launched: true };
}

/**
 * The standalone PPSSPP's memory stick under the device root, where its firmware puts it: Batocera and Knulli start
 * it with XDG_CONFIG_HOME=/userdata/system/configs, ROCKNIX with its home at /storage (PPSSPP keeps it in its config),
 * BananaOS with XDG_CONFIG_HOME=/data/saves
 */
const PPSSPP_STICKS: Record<string, string> = { knulli: 'system/configs/ppsspp', batocera: 'system/configs/ppsspp', rocknix: '.config/ppsspp', bananaos: 'saves/ppsspp' };

/** A PSP save folder in a memory stick's SAVEDATA (PPSSPP, its RetroArch core), sent as one file: "<path>/" */
const PSP_SAVE = /(^|\/)PSP\/SAVEDATA\/[^/]+\/$/i;

/** Azahar's (and Citra's) folder of 3DS games' saves in its emulated SD card, one "<title id low>/data/" each */
const CTR_TITLES = /\/Nintendo 3DS\/[0-9a-f]{32}\/[0-9a-f]{32}\/title\/00040000$/i;
const CTR_SAVE = /\/Nintendo 3DS\/[0-9a-f]{32}\/[0-9a-f]{32}\/title\/00040000\/[0-9a-f]{8}\/data\/$/i;

/**
 * 3DS saves are folders whatever runs the game (Azahar, Citra, its RetroArch core, which keeps the same SD card
 * layout): a 3DS rom's save is always Azahar's kind, in the folder CTR_SAVE names when it is known
 */
async function withCtr(ctx: RomCtx, ctrSave?: string) {
  if (ctx.slug !== '3ds') return ctx;
  const emu = ctx.emu.saveFormat === 'ctrdir' ? ctx.emu : await prisma.emulator.findUnique({ where: { slug: 'azahar' } });
  return emu ? { ...ctx, emu, ctrSave } : ctx;
}

/** A 3DS game's save folder ("<path>/", sent as one file) from its rom's title id ("00040000000E5C00") */
function ctrSavePath(titles: string | undefined, titleId: string | undefined) {
  if (!titles || !titleId || !/^00040000[0-9a-f]{8}$/i.test(titleId)) return undefined;
  return `${titles}/${titleId.slice(8).toLowerCase()}/data/`;
}

/**
 * A memory card in the save folder of a frontend's emulator setup (DuckStation's per-game cards are named after the
 * game's title, PCSX2's after what the user chose), or a save folder of PPSSPP's: its emulator, and whether every
 * game shares it; the game of a card of one game comes from the saves inside it (see observeCard)
 */
async function launcherCard(device: AgentDevice, file: string) {
  if (PSP_SAVE.test(file)) {
    const emu = await prisma.emulator.findUnique({ where: { slug: 'ppsspp' } });
    if (emu) return { emu, shared: false };
  }
  for (const setup of Object.values(launcherOf(device)?.setups ?? {})) {
    if (!setup.saves || setup.emulator.startsWith('core:') || !file.startsWith(setup.saves + '/')) continue;
    const emu = await emulatorBySlug(setup.emulator).catch(() => null);
    const codec = emu && codecFor(emu);
    if (!emu || !codec) continue;
    const fits =
      codec.family === 'psp'
        ? file.endsWith('/') && path.posix.dirname(file) === setup.saves
        : codec.family === 'ps1'
          ? /\.(mcd|mcr)$/i.test(file)
          : file.toLowerCase().endsWith(emu.saveExt.toLowerCase());
    if (!fits) continue;
    const shared = setup.savesLayout === 'card-shared' && codec.family !== 'psp';
    return { emu, shared, gameId: setup.savesLayout === 'card-title' && codec.family === 'ps1' ? await titleCardGame(file) : null };
  }
  return null;
}

/** The game of a PS1 card named after its title ("Tony Hawk's Pro Skater (USA)_1.mcd"), before it holds any save */
async function titleCardGame(file: string) {
  const title = path.posix.basename(file).replace(/_\d+\.(mcd|mcr)$/i, '');
  if (title === path.posix.basename(file)) return null;
  const psx = await prisma.system.findUnique({ where: { slug: 'psx' }, select: { id: true } });
  return (await identifyRom(title, psx?.id))?.gameId ?? null;
}

/** Kept only when it changed (a library of thousands of games is sent with every sync) */
async function storeLauncher(device: AgentDevice, info: LauncherInfo | null): Promise<AgentDevice> {
  const home = info && device.homeRoot ? { ...info, roms: Object.fromEntries(Object.entries(info.roms).map(([p, v]) => [reroot(p, device.rootPath, device.homeRoot!), v])) } : info;
  if (JSON.stringify(home) === JSON.stringify(device.launcher ?? null)) return device;
  await prisma.device.update({ where: { id: device.id }, data: { launcher: home ? (home as unknown as Prisma.InputJsonValue) : Prisma.DbNull } });
  return { ...device, launcher: home as Prisma.JsonValue };
}

/** System and emulator of a device rom, from its folder. */
async function romContext(device: AgentDevice, romPath: string) {
  const launched = await launcherContext(device, romPath);
  if (launched) return launched;
  const layout = layoutOf(device);
  const root = device.rootPath.replace(/\/+$/, '');
  const rel = romPath.startsWith(root + '/') ? romPath.slice(root.length + 1) : romPath;
  const romsRoot = layout.romsRoot.replace(/\/+$/, '');
  const afterRoms = rel.startsWith(romsRoot + '/') ? rel.slice(romsRoot.length + 1) : rel;
  const folder = systemFolder(layout, afterRoms);
  let slug = await systemOf(layout, folder, romPath);
  const baseName = path.posix.basename(romPath).replace(/\.[^.]+$/, '');
  if (!slug) {
    const ident = await identifyRom(baseName);
    if (ident) slug = (await prisma.system.findUnique({ where: { id: ident.systemId } }))?.slug ?? null;
  }
  if (!slug) throw badRequest(`Unknown system for ${romPath}`);
  // The core the device was seen saving this game or system with wins; else the firmware's, else RetroArch's usual core for the system
  const reported = ((device.romCores ?? {}) as Record<string, string>)[baseName] ?? ((device.systemCores ?? {}) as Record<string, string>)[slug];
  // 3DS saves are Azahar's kind whatever runs the game (see withCtr)
  const emuSlug = layout.systemMap[slug]?.emulator ?? raDefaults[slug] ?? (slug === '3ds' ? 'azahar' : undefined);
  if (!emuSlug && !reported) throw badRequest(`No emulator known for ${slug}`);
  const emu = reported ? await emulatorForCore(reported) : await emulatorBySlug(emuSlug!);
  return { layout, slug, emu, baseName, root, rel, reported: !!reported, launched: false };
}

type RomCtx = Awaited<ReturnType<typeof romContext>>;

export async function journeyLayout(device: AgentDevice, rom: string) {
  if (/[\t\r\n]/.test(rom) || !rom.startsWith('/') || /\.(m3u|cue)$/i.test(rom)) throw badRequest('Unsupported journey ROM path');
  const ctx = await romContext(device, rom);
  if (device.firmware.slug === 'onion' || ctx.emu.saveFormat !== 'raw' || !ctx.emu.core || ctx.layout.savesLayout === 'minui' || ctx.layout.savesLayout.startsWith('card-'))
    throw badRequest('Journeys currently require a RetroArch raw-save adapter; shared cards and launcher resume stores need an adapter');
  const files = candidatePaths(ctx);
  const save = files.find((f) => f.kind === 'SAVE');
  const state = files.find((f) => f.kind === 'STATE' && f.slot === 0);
  if (!save || !state || ctx.emu.stateExt !== '.state') throw badRequest('Unsupported journey save layout');
  const version = coreVersionOf(device, ctx.emu);
  return { platform: ctx.slug, emulator: ctx.emu.slug, saveAdapter: 'raw',
    stateAdapter: `${ctx.emu.slug}-v${sha1(Buffer.from(version ?? `unknown-device-${device.id}`)).slice(0, 12)}`,
    savePath: save.path, statePath: state.path, coreVersion: version ?? 'unknown' };
}

/**
 * RESUME: the state an emulator writes by itself when a game is closed or the console switched off (RetroArch's
 * .state.auto, MinUI's slot 9), loaded again by itself at the next start (Onion resumes the last game at boot).
 * It holds the game's whole memory, its save included: loaded on another console, or after a newer save arrived,
 * it brings back old progress that the game then writes over the save. So it stays on its console.
 */
const isResume = (f: { kind: string; slot: number }) => f.kind === 'STATE' && f.slot === -1;

/**
 * A newer save is about to replace this console's: its resume state for that game is put aside first
 * ("aside<TAB>path", kept with the client's copies), so the next start boots the game with the save that arrived.
 */
function asideLines(f: { kind: string; path: string; emu?: Emulator }, files: { kind: string; slot: number; path: string; emu?: Emulator }[], present: Map<string, string>) {
  if (f.kind !== 'SAVE') return [];
  return files.filter((x) => isResume(x) && x.emu === f.emu && present.has(x.path)).map((x) => `aside\t${x.path}`);
}

function candidatePaths(ctx: RomCtx & { ctrSave?: string }, emu: Emulator = ctx.emu) {
  ctx = { ...ctx, emu };
  // A 3DS game's whole save folder, known only when the client read the rom's title id
  if (emu.saveFormat === 'ctrdir') return ctx.ctrSave ? [{ kind: 'SAVE' as const, slot: 0, path: ctx.ctrSave }] : [];
  // "beside": flashcarts keep each save and state next to its rom; emulators a frontend launches, either kind
  const dirs = saveDirs(ctx.layout, ctx.slug, ctx.emu, ctx.rel);
  const beside = (kind: string) => kind === 'beside' || (!ctx.launched && ctx.layout.savesLayout === 'beside');
  if (beside(ctx.layout.savesLayout)) dirs.saves = path.posix.dirname(ctx.rel);
  if (beside(ctx.layout.statesLayout)) dirs.states = path.posix.dirname(ctx.rel);
  // A root of "/" (a computer's saves and roms in folders of their own) trims to ""; a frontend's folders are absolute
  const abs = (p: string) => (ROOT.test(p) ? p : path.posix.join(ctx.root || '/', p));
  const minui = ctx.layout.savesLayout === 'minui';
  const base = minui ? path.posix.basename(ctx.rel) : ctx.baseName;
  const files: { kind: 'SAVE' | 'STATE'; slot: number; path: string }[] = [{ kind: 'SAVE', slot: 0, path: abs(path.posix.join(dirs.saves, deviceFileName(base, ctx.emu, 'SAVE', 0))) }];
  // Memory cards of a frontend's emulator, named by it: after the rom's file ("<name>_1.mcd", DuckStation's "file
  // title"); cards named after a title, a serial or shared by all are found in their folder (launcherCard, namedCard).
  // PS2 cards and PSP save folders are never named after a rom
  const family = codecFor(ctx.emu)?.family;
  if (ctx.layout.savesLayout.startsWith('card-') || family === 'ps2' || family === 'psp') {
    files.length = 0;
    if (ctx.layout.savesLayout === 'card-filetitle') files.push({ kind: 'SAVE', slot: 0, path: abs(path.posix.join(dirs.saves, `${base}_1${ctx.emu.saveExt}`)) });
  }
  const slots = minui ? [-1, 0, 1, 2, 3, 4, 5, 6, 7] : [-1, 0, 1, 2, 3, 4, 5, 6, 7, 8, 9];
  if (ctx.emu.stateExt && ctx.layout.statesLayout !== 'none') for (const slot of slots) files.push({ kind: 'STATE', slot, path: abs(path.posix.join(dirs.states, deviceFileName(base, ctx.emu, 'STATE', slot, minui))) });
  return files;
}

const SHA1 = /^[0-9a-f]{40}$/;

/** Game of a rom by its content (full or headerless sha1), whatever the file is called. */
async function gameByHash(hashes: string[], systemId: number | undefined): Promise<{ gameId: number; romId: number | null } | null> {
  const list = hashes.filter((h) => SHA1.test(h));
  if (!list.length) return null;
  const byContent = { OR: [{ sha1: { in: list } }, { headerlessSha1: { in: list } }] };
  const select = { rom: { select: { id: true, gameId: true } } };
  // The folder's system first; the same content is that game in any folder (see gameByHashIn)
  const part =
    (systemId ? await prisma.romPart.findFirst({ where: { ...byContent, rom: { game: { systemId } } }, select }) : null) ??
    (await prisma.romPart.findFirst({ where: byContent, select }));
  if (part) return { gameId: part.rom.gameId, romId: part.rom.id };
  const hack = await prisma.romHack.findFirst({ where: { OR: [{ sha1: { in: list } }, { headerlessSha1: { in: list } }] }, select: { gameId: true } });
  return hack ? { gameId: hack.gameId, romId: null } : null;
}

type HashHit = { id: number; gameId: number; romId: number | null; systemId: number | null };

/**
 * Every rom part and hack matching these hashes, looked up once for a whole sync; gameByHashIn then answers as
 * gameByHash would (the first match by id, of the system when one is given; hacks of any system after parts)
 */
async function hashIndex(hashes: string[]) {
  const list = [...new Set(hashes.filter((h) => SHA1.test(h)))];
  const parts = new Map<string, HashHit[]>();
  const hacks = new Map<string, HashHit[]>();
  const add = (map: Map<string, HashHit[]>, h: string | null, hit: HashHit) => h && map.set(h, [...(map.get(h) ?? []), hit]);
  for (let i = 0; i < list.length; i += 500) {
    const chunk = list.slice(i, i + 500);
    const found = await prisma.romPart.findMany({
      where: { OR: [{ sha1: { in: chunk } }, { headerlessSha1: { in: chunk } }] },
      select: { id: true, sha1: true, headerlessSha1: true, rom: { select: { id: true, gameId: true, game: { select: { systemId: true } } } } },
    });
    for (const p of found) {
      const hit = { id: p.id, gameId: p.rom.gameId, romId: p.rom.id, systemId: p.rom.game.systemId };
      add(parts, p.sha1, hit);
      if (p.headerlessSha1 !== p.sha1) add(parts, p.headerlessSha1, hit);
    }
    const fan = await prisma.romHack.findMany({ where: { OR: [{ sha1: { in: chunk } }, { headerlessSha1: { in: chunk } }] }, select: { id: true, sha1: true, headerlessSha1: true, gameId: true } });
    for (const h of fan) {
      const hit = { id: h.id, gameId: h.gameId, romId: null, systemId: null };
      add(hacks, h.sha1, hit);
      if (h.headerlessSha1 !== h.sha1) add(hacks, h.headerlessSha1, hit);
    }
  }
  return { parts, hacks };
}

function gameByHashIn(index: Awaited<ReturnType<typeof hashIndex>>, hashes: string[], systemId: number | undefined) {
  const first = (hits: HashHit[]) => hits.reduce<HashHit | null>((a, b) => (!a || b.id < a.id ? b : a), null);
  const list = hashes.filter((h) => SHA1.test(h));
  const parts = list.flatMap((h) => index.parts.get(h) ?? []);
  // The folder's system first; the same content is that game in any folder (a Game Boy rom named .gbc in "GB GBC")
  const part = first(parts.filter((p) => !systemId || p.systemId === systemId)) ?? first(parts);
  if (part) return { gameId: part.gameId, romId: part.romId };
  const hack = first(list.flatMap((h) => index.hacks.get(h) ?? []));
  return hack ? { gameId: hack.gameId, romId: null } : null;
}

/** Games of roms by their exact name, looked up once for a whole sync: name -> [{gameId, systemId}] by rom id */
async function nameIndex(names: string[]) {
  const list = [...new Set(names)];
  const index = new Map<string, { id: number; gameId: number; systemId: number }[]>();
  for (let i = 0; i < list.length; i += 500) {
    const found = await prisma.rom.findMany({ where: { name: { in: list.slice(i, i + 500) } }, select: { id: true, name: true, gameId: true, game: { select: { systemId: true } } } });
    for (const r of found) index.set(r.name, [...(index.get(r.name) ?? []), { id: r.id, gameId: r.gameId, systemId: r.game.systemId }]);
  }
  for (const rows of index.values()) rows.sort((a, b) => a.id - b.id);
  return index;
}

/**
 * RetroArch names each per-core save folder after the core and always uses .srm/.state, so a folder
 * for a core we do not list yet (Mesen, Gearsystem, Beetle PSX...) becomes an emulator on first sight.
 */
async function registerUnknownCores(layout: DeviceLayout, root: string, files: Iterable<string>) {
  if (!coreLayout(layout)) return;
  // Cores already known, and standalone emulators' names (a folder named after one is not a core)
  const known = new Set((await prisma.emulator.findMany({ select: { core: true, name: true } })).map((e) => e.core ?? e.name));
  const systemFolders = new Map(Object.entries(layout.systemMap).map(([slug, v]) => [v.folder, slug]));
  // rom-core: <roms>/<system>/<core>/<file>; content-core: <saves>/<rom folder>/<core>/<file>; core: <saves>/<core>/<file>
  const bases = [
    { kind: layout.savesLayout, dir: layout.savesRoot },
    { kind: layout.statesLayout, dir: layout.statesRoot },
  ]
    .filter((b) => coreKind(b.kind))
    .map((b) => ({ deep: b.kind !== 'core', base: path.posix.join(root || '/', b.kind === 'rom-core' ? layout.romsRoot : b.dir) }));
  const found = new Map<string, string | undefined>();
  for (const f of files) {
    const at = bases.find((b) => f.startsWith(b.base + '/'));
    if (!at) continue;
    const parts = f.slice(at.base.length + 1).split('/');
    const [system, core] = at.deep ? [parts[0], parts[1]] : [undefined, parts[0]];
    if (parts.length !== (at.deep ? 3 : 2) || !core || core.startsWith('.') || known.has(core) || systemFolders.has(core)) continue;
    found.set(core, system ? systemFolders.get(system) : undefined);
  }
  for (const [core, systemSlug] of found) {
    const ps1 = systemSlug === 'psx' || /psx|pcsx|swanstation|duckstation/i.test(core);
    const slug = 'ra-' + core.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
    await prisma.emulator.upsert({ where: { slug }, create: { slug, name: `RetroArch ${core}`, core, saveFormat: ps1 ? 'ps1card' : 'raw', saveExt: '.srm', stateExt: '.state' }, update: {} });
  }
}

/**
 * "X-Ssh: user@host:port" when the console runs an SSH server and accepts the server's key ("0" when the
 * user turned that off); "X-Client-Path" is the script the server runs over SSH when the console is quiet.
 */
async function storeSshOffer(device: AgentDevice, req: Request) {
  const offer = req.header('x-ssh');
  const clientPath = b64(req.header('x-client-path-b64'));
  if (offer === undefined && !clientPath) return;
  const data: Prisma.DeviceUpdateInput = {};
  if (clientPath.startsWith('/') && clientPath.length <= 512) data.clientPath = clientPath;
  const m = offer?.match(/^([A-Za-z0-9._-]{1,64})@([A-Za-z0-9.:-]{1,255}):(\d{1,5})$/);
  // Addresses typed in the web app win: behind NAT or a VPN the console does not know how it is reached
  if (m && !device.sshManual) Object.assign(data, { sshUser: m[1], sshHost: m[2], sshPort: Number(m[3]) });
  else if (offer === '0' && !device.sshManual) Object.assign(data, { sshHost: null });
  if (Object.keys(data).length) await prisma.device.update({ where: { id: device.id }, data });
}

/** Keeps the device's rom list (only names and hashes) and identifies each game by its content. */
/** A rom file's name as databases write it: the file name without its extension */
const romName = (p: string) => path.posix.basename(p).replace(/\.[^.]+$/, '');

/** Every game of a system by its loose title and by its roms' loose names; kept ten minutes */
const titleCache = new Map<string, { at: number; index: Map<string, Set<number>> }>();
async function titleIndex(slug: string) {
  const hit = titleCache.get(slug);
  if (hit && Date.now() - hit.at < 10 * 60_000) return hit.index;
  const games = await prisma.game.findMany({ where: { system: { slug } }, select: { id: true, title: true, roms: { select: { name: true } } } });
  const index = new Map<string, Set<number>>();
  const add = (key: string, id: number) => key && index.set(key, (index.get(key) ?? new Set()).add(id));
  for (const g of games) {
    add(normTitle(g.title), g.id);
    for (const r of g.roms) add(normTitle(r.name), g.id);
  }
  titleCache.set(slug, { at: Date.now(), index });
  return index;
}

/** Stores the inventory; returns the files to read by their header (paths as the device sent them) */
async function storeInventory(device: AgentDevice, scanned: { path: string; hashes: string[]; size: number }[], allowPull: string | undefined, hash: string | null = null) {
  const sent = new Map(scanned.map((r) => [device.homeRoot ? reroot(r.path, device.rootPath, device.homeRoot) : r.path, r.path]));
  // Kept under the device's own root, so requests made later reach the console with its paths
  const roms = device.homeRoot ? scanned.map((r) => ({ ...r, path: reroot(r.path, device.rootPath, device.homeRoot!) })) : scanned;
  device = device.homeRoot ? { ...device, rootPath: device.homeRoot } : device;
  const layout = layoutOf(device);
  const base = path.posix.join(device.rootPath, layout.romsRoot) + '/';
  const byFolder = new Map(Object.entries(layout.systemMap).map(([slug, v]) => [v.folder, slug]));
  const hashes = [...new Set(roms.flatMap((r) => r.hashes).filter((h) => SHA1.test(h)))];
  const known = new Map<string, { romId: number; gameId: number }>();
  for (let i = 0; i < hashes.length; i += 500) {
    const chunk = hashes.slice(i, i + 500);
    const parts = await prisma.romPart.findMany({ where: { OR: [{ sha1: { in: chunk } }, { headerlessSha1: { in: chunk } }] }, select: { sha1: true, headerlessSha1: true, rom: { select: { id: true, gameId: true } } } });
    for (const p of parts) for (const h of [p.sha1, p.headerlessSha1]) if (h) known.set(h, { romId: p.rom.id, gameId: p.rom.gameId });
  }
  const systemsOf = new Map<string, string | null>();
  const launched = launcherOf(device)?.roms ?? {};
  for (const r of roms) {
    const folder = r.path.startsWith(base) ? systemFolder(layout, r.path.slice(base.length)) : '';
    systemsOf.set(r.path, launched[r.path]?.system ?? (await systemOf(layout, folder, r.path)));
  }
  // No hash or no match (big files go unhashed; .chd, .cso and .rvz never hash like the dump in a database):
  // the file name, exactly as a database names the rom, within the system of its folder. A file in no system's
  // folder counts only when the name means one game
  const unmatched = roms.filter((r) => !r.hashes.some((h) => known.has(h)));
  const byName = new Map<string, { romId: number; gameId: number; system: string }[]>();
  const names = [...new Set(unmatched.map((r) => romName(r.path)))];
  for (let i = 0; i < names.length; i += 500) {
    const found = await prisma.rom.findMany({ where: { name: { in: names.slice(i, i + 500) } }, select: { id: true, name: true, gameId: true, game: { select: { system: { select: { slug: true } } } } } });
    for (const f of found) byName.set(f.name, [...(byName.get(f.name) ?? []), { romId: f.id, gameId: f.gameId, system: f.game.system.slug }]);
  }
  const nameHit = (r: (typeof roms)[number], folder: string) => {
    const all = byName.get(romName(r.path)) ?? [];
    const sys = systemsOf.get(r.path) ?? byFolder.get(folder);
    if (sys) return all.find((c) => c.system === sys);
    return new Set(all.map((c) => c.gameId)).size === 1 ? all[0] : undefined;
  };
  // Names from other sets ("The Legend of Zelda - ...", "Kirby - Mass Attack", "Sonic CD (USA)" for Redump's
  // "Sonic CD (USA) (RE125)"): the title without regions or tags, within the folder's system, when it means one game.
  // Translations and hacks are other games and stay unidentified
  const folderOf = (p: string) => (p.startsWith(base) ? systemFolder(layout, p.slice(base.length)) : '');
  const titleSystems = [...new Set(roms.filter((r) => !r.hashes.some((h) => known.has(h))).map((r) => systemsOf.get(r.path) ?? byFolder.get(folderOf(r.path))).filter((x): x is string => !!x))];
  const titles = new Map<string, Map<string, Set<number>>>();
  for (const slug of titleSystems) titles.set(slug, await titleIndex(slug));
  const titleHit = (r: (typeof roms)[number], folder: string) => {
    const sys = systemsOf.get(r.path) ?? byFolder.get(folder);
    const name = romName(r.path);
    if (!sys || FAN_WORK.test(name)) return undefined;
    const games = titles.get(sys)?.get(normTitle(name));
    return games?.size === 1 ? { romId: null, gameId: [...games][0] } : undefined;
  };
  // Codes read earlier from the files' own headers (see probe.ts): the game whatever the file's name, or the game a
  // hack or translation was made from
  const probed = await probesOf(device.id);
  const pathHashOf = (p: string) => crypto.createHash('sha1').update(p).digest('hex');
  const headerHit = async (r: (typeof roms)[number]) => {
    const p = probed.get(pathHashOf(r.path));
    if (!p?.serial || !p.platform || Number(p.size) !== r.size) return null;
    return { serial: p.serial, hit: await serialMatch(p.platform, p.serial, r.path, r.hashes.length > 0) };
  };
  // A name only says the game for a file that can be one: not a savestate or a manual named after it
  const extsOf = new Map((await prisma.system.findMany({ select: { slug: true, extensions: true } })).map((x) => [x.slug, x.extensions]));
  const romFile = (r: (typeof roms)[number], folder: string) => {
    const sys = systemsOf.get(r.path) ?? byFolder.get(folder);
    return !sys || romOfSystem(extsOf.get(sys), r.path);
  };
  const rows = [];
  const probe: string[] = [];
  for (const r of roms) {
    const folder = r.path.startsWith(base) ? systemFolder(layout, r.path.slice(base.length)) : '';
    const named = romFile(r, folder);
    const exact = r.hashes.map((h) => known.get(h)).find(Boolean) ?? (named ? nameHit(r, folder) : undefined);
    const header = exact ? null : await headerHit(r);
    const hit = exact ?? (header?.hit && !header.hit.fan ? header.hit : undefined) ?? (header?.hit?.fan || !named ? undefined : titleHit(r, folder));
    const ph = pathHashOf(r.path);
    if (!hit && !header && wantsProbe(r, probed, ph)) probe.push(r.path);
    rows.push({
      deviceId: device.id,
      pathHash: ph,
      path: r.path.slice(0, 1024),
      systemSlug: systemsOf.get(r.path) ?? byFolder.get(folder) ?? null,
      sha1: SHA1.test(r.hashes[0] ?? '') ? r.hashes[0] : null,
      headerlessSha1: SHA1.test(r.hashes[1] ?? '') ? r.hashes[1] : null,
      romId: hit?.romId ?? null,
      gameId: hit?.gameId ?? null,
      serial: header?.serial ?? null,
      baseGameId: !hit && header?.hit?.fan ? header.hit.gameId : null,
      size: BigInt(r.size ?? 0),
    });
  }
  await prisma.$transaction([
    prisma.deviceRom.deleteMany({ where: { deviceId: device.id } }),
    prisma.deviceRom.createMany({ data: rows, skipDuplicates: true }),
    prisma.device.update({ where: { id: device.id }, data: { inventoryAt: new Date(), inventoryHash: hash, ...(allowPull === '0' || allowPull === '1' ? { allowPull: allowPull === '1' } : {}) } }),
  ]);
  return probe.map((p) => sent.get(p) ?? p);
}

/**
 * Savestate screenshots travel beside their state: "tget<TAB>path<TAB>version" sends the server's with a state it
 * sends, "tput<TAB>path<TAB>version" asks for the device's when the server has none for the state the device holds.
 */
async function thumbLine(statePath: string, emu: Emulator, savesLayout: string, versionId: number | null, deviceSha1: string | null) {
  const thumb = versionId ? deviceThumbPath(statePath, emu, savesLayout) : null;
  if (!thumb) return null;
  const v = await prisma.saveVersion.findUnique({ where: { id: versionId! }, select: { sha1: true, thumbPath: true } });
  if (!v) return null;
  if (deviceSha1 === null) return v.thumbPath ? `tget\t${thumb}\t${versionId}` : null;
  return !v.thumbPath && deviceSha1 === v.sha1 ? `tput\t${thumb}\t${versionId}` : null;
}

/** "core<TAB>name<TAB>version" lines: the RetroArch cores installed on the device, kept to date its savestates */
async function storeCoreVersions(device: AgentDevice, cores: Map<string, string>) {
  if (!cores.size) return;
  const data = Object.fromEntries([...cores].slice(0, 500).map(([k, v]) => [k.slice(0, 64), v.slice(0, 64)]));
  await prisma.device.update({ where: { id: device.id }, data: { coreVersions: data } });
}

/** Layouts whose folder names the core: a file's folder tells which emulator wrote it */
const coreKind = (kind: string) => kind === 'core' || kind === 'rom-core' || kind === 'content-core';
const coreLayout = (layout: { savesLayout: string; statesLayout: string }) => coreKind(layout.savesLayout) || coreKind(layout.statesLayout);

/** In per-core layouts the save's folder names the core, which may differ from the firmware default. */
async function emulatorForPath(ctx: RomCtx, filePath: string): Promise<Emulator> {
  if (!coreLayout(ctx.layout)) return ctx.emu;
  const core = path.posix.basename(path.posix.dirname(filePath));
  if (core === ctx.emu.core) return ctx.emu;
  return (await prisma.emulator.findFirst({ where: { core } })) ?? ctx.emu;
}

/** A path on the device relative to its root, as card files are kept */
const relToRoot = (device: AgentDevice, abs: string) => {
  const root = trimRoot(device.rootPath);
  return abs.startsWith(root + '/') ? abs.slice(root.length + 1) : abs;
};
const absOf = (device: AgentDevice, rel: string) => (ROOT.test(rel) ? rel : path.posix.join(device.rootPath, rel));

/**
 * Lines for the folders of one-save files (Dolphin's GCI folders, PPSSPP's SAVEDATA of a frontend's setup): each file
 * is a card holding one save ("put" when it changed, "cget" when the server has a newer one), plus a "cget" for every
 * save that belongs in the folder and has no file there.
 */
async function entryFolderLines(device: AgentDevice, present: Map<string, string>, savedata: string[]) {
  const out: string[] = [];
  const folders = new Map<string, { emu: Emulator; kind: EntryFolder }>();
  const gci = await prisma.emulator.findUnique({ where: { slug: 'dolphin-gci' } });
  if (gci) {
    for (const [p, h] of present) {
      const gc = gcCardFile(p);
      if (gc?.kind !== 'gci') continue;
      folders.set(gc.folder, { emu: gci, kind: gciFolder(gc.folder) });
      const line = await cardLine(device, p, gci, { shared: false, gameId: null }, h, '-');
      if (line) out.push(line);
    }
    // Folders known from earlier syncs count even when found empty
    for (const c of await prisma.deviceCard.findMany({ where: { deviceId: device.id, emulatorId: gci.id }, select: { path: true } })) {
      const folder = path.posix.dirname(absOf(device, c.path));
      if (!folders.has(folder)) folders.set(folder, { emu: gci, kind: gciFolder(folder) });
    }
  }
  // PSP memory sticks: those the device listed ("dir" lines), its frontend's PPSSPP setups and those it had saves in.
  // Their folders were read with the other card files (launcherCard)
  const ppsspp = await prisma.emulator.findUnique({ where: { slug: 'ppsspp' } });
  if (ppsspp) {
    const sticks = new Set(savedata);
    for (const setup of Object.values(launcherOf(device)?.setups ?? {})) if (setup.saves && setup.emulator === 'ppsspp') sticks.add(setup.saves);
    for (const p of present.keys()) if (PSP_SAVE.test(p)) sticks.add(path.posix.dirname(p));
    for (const c of await prisma.deviceCard.findMany({ where: { deviceId: device.id, emulatorId: ppsspp.id }, select: { path: true } })) sticks.add(path.posix.dirname(absOf(device, c.path)));
    for (const d of sticks) folders.set(d, { emu: ppsspp, kind: pspFolder });
  }
  for (const [folder, { emu, kind }] of folders) {
    const { absent, made } = await entryFolderState(device, emu, folder, kind, (p) => relToRoot(device, p), present);
    for (const c of [...absent, ...made]) {
      const dc = await findDeviceCard(device.id, c.path);
      if (dc && (await prepareCard(device, dc, emu, null))) out.push(`cget\t${absOf(device, dc.path)}\t-\t-`);
    }
  }
  return out;
}

/** Emulator of a card file found by its name (pcsx-card2.mcd), or any PS1 one */
async function namedCardEmulator(slug: string) {
  return (await prisma.emulator.findUnique({ where: { slug } })) ?? (await prisma.emulator.findFirstOrThrow({ where: { saveFormat: 'ps1card' }, orderBy: { id: 'asc' } }));
}

/** Shared cards in the first slot: an emulator using one has no per-game cards (second slots sit beside them) */
const FIRST_SLOT_SHARED = /^(pcsx-card1\.mcd|duckstation_shared_card_1\.mcd|shared_card_1\.mcd|mednafen_psx_libretro_shared\.0\.mcr)$/i;

/** Per-game cards are made for a device unless the only cards it has shown are shared first-slot ones */
async function usesGameCards(deviceId: number) {
  const seen = { snapshots: { some: { kind: 'seen' } } };
  const shared = await prisma.deviceCard.findMany({ where: { deviceId, shared: true, ...seen }, select: { path: true } });
  if (!shared.some((c) => FIRST_SLOT_SHARED.test(c.path.split('/').pop() ?? ''))) return true;
  return (await prisma.deviceCard.count({ where: { deviceId, shared: false, ...seen } })) > 0;
}

/**
 * The line for a memory card file: "put<TAB>path<TAB>rom" to read it, "cget<TAB>path<TAB>sha1|-<TAB>rom" when the
 * server has entries for it (the client swaps the file only while it is still that sha1 and no emulator runs).
 * Per-game cards the device lacks are made when the user has saves of that game.
 */
async function cardLine(device: AgentDevice, absPath: string, emu: Emulator, scope: { shared: boolean; gameId: number | null }, deviceSha1: string | null, rom: string, start = false) {
  const rel = relToRoot(device, absPath);
  if (!(await findDeviceCard(device.id, rel)) && !deviceSha1 && !(scope.gameId && !scope.shared && (await hasWantedSaves(device.userId, scope.gameId)) && (await usesGameCards(device.id)))) return null;
  const dc = await deviceCard(device, rel, emu, scope);
  const action = await cardAction(device, dc, emu, deviceSha1);
  // Game start only takes: a changed card goes up when the game ends
  if (action === 'put') return start ? null : `put\t${absPath}\t${rom}`;
  if (action === 'cget') return `cget\t${absPath}\t${deviceSha1 ?? '-'}${start ? '' : `\t${rom}`}`;
  return null;
}

/**
 * Whole-device sync for the standalone clients. Body lines: "rom<TAB>path" for every rom on the
 * device and "file<TAB>path<TAB>sha1" for every save file found. Reply: "get<TAB>save<TAB>version<TAB>rom"
 * and "put<TAB>save<TAB>rom"; the client then uses /file and /upload with that rom.
 */
agentRouter.post('/sync', express.text({ limit: '16mb', type: '*/*' }), async (req, res) => {
  let device = await deviceFromToken(req);
  // "rom<TAB>path[<TAB>sha1[<TAB>headerless sha1[<TAB>size]]]": the hashes identify roms with non-DAT names
  const roms: { path: string; hashes: string[]; size: number }[] = [];
  // "srom<TAB>path": a rom in a folder of its own under its system that has saves here; its saves sync, but it is not
  // part of the inventory (so never deleted for being in no list)
  const nested: { path: string; hashes: string[]; size: number }[] = [];
  const present = new Map<string, string>();
  const cores = new Map<string, string>();
  const mtimes = new Map<string, number>();
  // A frontend's games: "rom" lines end in the platform and emulator setup, after "setup" lines (see readLauncher)
  const setups: string[][] = [];
  const launched: { path: string; platform: string; setup: string }[] = [];
  // "dir<TAB>path": a PSP memory stick's SAVEDATA folder, listed even when empty so saves can be written there; or
  // Azahar's folder of 3DS saves
  const savedata: string[] = [];
  let ctrTitles: string | undefined;
  // "tid<TAB>rom<TAB>title id": a 3DS rom's title id, read from its header by the client
  const titleIds = new Map<string, string>();
  // The cores a frontend runs systems and games with (see learnFrontendCores)
  const frontendSystems: string[][] = [];
  const frontendGames: string[][] = [];
  for (const line of String(req.body ?? '').split('\n')) {
    const [kind, p, h, h2, size, platform, setup] = line.replace(/\r$/, '').split('\t');
    // A download under way or a file a client keeps aside is never a game (older clients listed them)
    if (kind === 'rom' && p && PARTIAL_FILE.test(p)) continue;
    if (kind === 'rom' && p) roms.push({ path: p, hashes: [h ?? '', h2 ?? ''].filter(Boolean), size: Number(size) || 0 });
    if (kind === 'rom' && p && platform && setup) launched.push({ path: p, platform, setup });
    else if (kind === 'setup' && p) setups.push(line.replace(/\r$/, '').split('\t').slice(1));
    else if (kind === 'srom' && p) nested.push({ path: p, hashes: [], size: 0 });
    else if (kind === 'dir' && p && /(^|\/)PSP\/SAVEDATA$/i.test(p)) savedata.push(p);
    else if (kind === 'dir' && p && CTR_TITLES.test(p)) ctrTitles ??= p;
    else if (kind === 'tid' && p && h) titleIds.set(p, h);
    else if (kind === 'file' && p && SHA1.test(h ?? '')) {
      present.set(p, h);
      if (Number(h2) > 0) mtimes.set(p, Number(h2));
    }
    else if (kind === 'core' && p && h) cores.set(p, h);
    else if (kind === 'fsys' && p && h) frontendSystems.push([p, h, h2 ?? '']);
    else if (kind === 'fgame' && p && h) frontendGames.push([p, h]);
  }
  listedMtimes.set(device.id, mtimes);
  await storeCoreVersions(device, cores);
  if (typeof req.body === 'string' && req.body.length) device = await storeLauncher(device, await readLauncher(setups, launched));
  // An unreadable body (a client that sent no content type) must not wipe the device's list. The same list as last
  // time is not stored again (devices sync every few seconds while files change), but at least every half hour, so
  // roms the catalogue learnt since get identified
  const invHash = crypto.createHash('sha1').update(JSON.stringify([device.rootPath, device.homeRoot ?? '', req.header('x-allow-pull') ?? '', roms])).digest('hex');
  const fresh = device.inventoryHash === invHash && !!device.inventoryAt && Date.now() - device.inventoryAt.getTime() < INVENTORY_REFRESH_MS;
  const probe = typeof req.body === 'string' && req.body.length && !fresh ? await storeInventory(device, roms, req.header('x-allow-pull'), invHash) : [];
  await storeSshOffer(device, req);
  // "X-Wifi-Bands: 2.4 | dual | none": what its WiFi chip can do, so it is only given networks it can see
  await storeWifiBands(device, req.header('x-wifi-bands'));
  await storeSpace(device, req);
  const userSaves = await prisma.save.findMany({ where: { userId: device.userId }, select: { baseName: true, gameId: true } });
  const savedNames = new Set(userSaves.map((s) => s.baseName));
  const savedGames = new Set(userSaves.map((s) => s.gameId).filter((g): g is number => g !== null));
  const systemIds = new Map<string, number | undefined>();
  await registerUnknownCores(layoutOf(device), device.rootPath, present.keys());
  await learnCores(device, present, mtimes, [...roms, ...nested].map((r) => r.path));
  await learnFrontendCores(device, frontendSystems, frontendGames);
  const coreEmus = (await prisma.emulator.findMany({ where: { core: { not: null } } })) as Emulator[];
  const out: string[] = [];
  const cardFiles = new Set<string>();
  // Games by name and by content for every rom at once (a query per rom took most of a sync)
  const lookups = savedGames.size > 0 || present.size > 0;
  const withSaves = [...roms, ...nested];
  const byName = lookups ? await nameIndex(withSaves.map((r) => romName(r.path))) : new Map<string, { id: number; gameId: number; systemId: number }[]>();
  const byHash = lookups ? await hashIndex(roms.flatMap((r) => r.hashes)) : { parts: new Map(), hacks: new Map() };
  // Resume states another console made, copied here before they stopped travelling: put aside, so this console
  // opens its games with their synced save instead of another console's memory
  const foreignResume = new Set(
    (
      await prisma.saveVersion.findMany({
        where: { sourceDeviceId: { not: device.id }, save: { userId: device.userId, kind: 'STATE', slot: -1 } },
        select: { sha1: true },
      })
    ).map((v) => v.sha1),
  );
  const romsOfSaves: { path: string; baseName: string; gameId: number | null; slug: string }[] = [];
  const managedBindings = await prisma.journeyBinding.findMany({ where: { deviceId: device.id } });
  const managedRoms = new Set(managedBindings.map((b) => b.romPath));
  for (const { path: rom, hashes } of withSaves) {
    if (managedRoms.has(rom)) continue;
    const found = await romContext(device, rom).catch(() => null);
    if (!found) continue;
    const ctx = await withCtr(found, ctrSavePath(ctrTitles, titleIds.get(rom)));
    // Emulators whose save folder already holds files for this rom; the firmware default otherwise
    let emus: Emulator[] = [ctx.emu];
    // A core the device was seen saving with is the only one reading saves there: others' folders are leftovers
    if (coreLayout(ctx.layout) && !ctx.reported) {
      // Only files in per-core folders tell the core (saves may be flat while states are sorted by core)
      const perCore = (k: string) => coreKind(k === 'SAVE' ? ctx.layout.savesLayout : ctx.layout.statesLayout);
      const found = coreEmus.filter((e) => candidatePaths(ctx, e).some((f) => perCore(f.kind) && present.has(f.path)));
      if (found.length) emus = found;
    }
    const candidates = emus.flatMap((e) => candidatePaths(ctx, e).map((f) => ({ ...f, emu: e })));
    const hasLocal = candidates.some((f) => present.has(f.path));
    if (!systemIds.has(ctx.slug)) systemIds.set(ctx.slug, (await prisma.system.findUnique({ where: { slug: ctx.slug } }))?.id);
    const systemId = systemIds.get(ctx.slug);
    // Cheap exact lookups (name, then content hash); the scanned-file fallback of identifyRom is too slow for thousands of roms
    const needGame = hasLocal || savedGames.size > 0;
    const named = needGame ? (byName.get(ctx.baseName) ?? []).find((r) => !systemId || r.systemId === systemId) : undefined;
    const known = needGame ? (named ? { gameId: named.gameId } : gameByHashIn(byHash, hashes, systemId)) : null;
    if (!hasLocal && !savedNames.has(ctx.baseName) && !(known && savedGames.has(known.gameId))) continue;
    const gameId = known?.gameId ?? (hasLocal ? ((await identifyRom(ctx.baseName, systemId))?.gameId ?? null) : null);
    // Saves uploaded before the rom could be identified get their game now
    if (gameId && hasLocal) await prisma.save.updateMany({ where: { userId: device.userId, baseName: ctx.baseName, gameId: null }, data: { gameId } });
    if (hasLocal) romsOfSaves.push({ path: rom, baseName: ctx.baseName, gameId, slug: ctx.slug });
    // Several cores with their own file for this game on this device: each keeps its own save
    const exactOnly = emus.length > 1;
    for (const f of candidates) {
      // The resume state is where this console left the game: it never travels (see RESUME)
      if (isResume(f)) {
        const sha = present.get(f.path);
        if (sha && foreignResume.has(sha) && !out.includes(`aside\t${f.path}`)) out.push(`aside\t${f.path}`);
        continue;
      }
      if (f.kind === 'SAVE' && isCardEmulator(f.emu)) {
        cardFiles.add(f.path);
        const line = await cardLine(device, f.path, f.emu, { shared: false, gameId }, present.get(f.path) ?? null, rom);
        if (line) out.push(line);
        continue;
      }
      const save = await findLogicalSave(device.userId, f.emu, f.kind, f.slot, ctx.baseName, gameId, exactOnly, device.id);
      const deviceSha1 = present.get(f.path);
      const d = await decide(save, device, f.emu, deviceSha1 ? { sha1: deviceSha1 } : null);
      if (d.action === 'download') out.push(...asideLines(f, candidates, present), `get\t${f.path}\t${d.versionId}\t${rom}`);
      else if (d.action === 'upload' || d.action === 'conflict') out.push(`put\t${f.path}\t${rom}${exactOnly ? '\t1' : ''}`);
      else if (d.action === 'adopt' && save) await setBase(save.id, device.id, save.currentVersionId, deviceSha1!);
      if (f.kind !== 'STATE') continue;
      const thumb =
        d.action === 'download'
          ? await thumbLine(f.path, f.emu, ctx.layout.savesLayout, d.versionId, null)
          : deviceSha1 && save && d.action !== 'upload' && d.action !== 'conflict'
            ? await thumbLine(f.path, f.emu, ctx.layout.savesLayout, save.currentVersionId, deviceSha1)
            : null;
      if (thumb) out.push(thumb);
    }
  }
  await pullRomsOfSaves(device, romsOfSaves);
  // Card files named for no rom: shared by every game (pcsx-card2.mcd) or kept under a disc's serial
  for (const [p, h] of present) {
    const named = cardFiles.has(p) ? null : namedCard(path.posix.basename(p));
    if (!named) {
      const found = cardFiles.has(p) ? null : await launcherCard(device, p);
      const line = found && (await cardLine(device, p, found.emu, { shared: found.shared, gameId: found.gameId ?? null }, h, '-'));
      if (line) out.push(line);
      continue;
    }
    const emu = await namedCardEmulator(named.emulator);
    const line = await cardLine(device, p, emu, { shared: named.shared, gameId: named.serial ? await gameForSerial(named.serial) : null }, h, '-');
    if (line) out.push(line);
  }
  out.push(...(await entryFolderLines(device, present, savedata)));
  // Files to read by their header, last: clients that can ("X-Probe: 1") post their blocks to /probe
  if (req.header('x-probe') === '1') {
    for (const p of probe.slice(0, 400)) out.push(`probe\t${p}\t${FIRST_ASK}`);
    // How many copies of the saves a sync overwrote the console keeps
    out.unshift(`backups\t${await saveHistory()}`);
  }
  const prune = await pruneLine(device, req);
  if (prune) out.unshift(prune);
  // "X-Loose: 1": the client deletes the roms its user chose, also with the setting off ("loose\t1": there are some)
  if (req.header('x-loose') === '1') {
    if (!device.looseClean) await prisma.device.update({ where: { id: device.id }, data: { looseClean: true } });
    if (!device.pruneRoms && looseWanted(device).size) out.unshift('loose\t1');
  }
  // "X-Clock-Sync: 0|1": whether the device sets its clock from the internet; turned on when the user asked for it
  const clock = req.header('x-clock-sync');
  if (clock === '0' || clock === '1') {
    const on = clock === '1';
    if (device.clockSyncWant && !on) out.unshift('clocksync\t1');
    if (device.clockSync !== on || (on && device.clockSyncWant)) await prisma.device.update({ where: { id: device.id }, data: { clockSync: on, ...(on ? { clockSyncWant: false } : {}) } });
  }
  await prisma.device.update({ where: { id: device.id }, data: { lastSyncAt: new Date() } });
  const safe = out.filter((line) => {
    const [action, p] = line.split('\t');
    if (!['get', 'put', 'aside', 'tget', 'tput', 'cget'].includes(action)) return true;
    return !managedBindings.some((b) => {
      const l = b.layout as Record<string, string>;
      return p === l.savePath || p?.startsWith(l.statePath);
    });
  });
  res.type('text/plain').send(safe.join('\n') + (safe.length ? '\n' : ''));
});

/**
 * Roms with saves on this device that the server does not have (a translation kept in a folder of its own): asked
 * from the device once, so their saves get a game and can be played in the browser. Only where the device lets the
 * server fetch roms and its owner may upload them
 */
async function pullRomsOfSaves(device: AgentDevice, roms: { path: string; baseName: string; gameId: number | null; slug: string }[]) {
  if (!roms.length || !device.allowPull) return;
  const user = await prisma.user.findUnique({ where: { id: device.userId }, select: { role: true, permissions: true } });
  if (!user || !hasPermission({ role: user.role, permissions: normalizePermissions(user.permissions) }, 'roms.upload')) return;
  const home = (p: string) => (device.homeRoot ? reroot(p, device.rootPath, device.homeRoot) : p);
  const asked = new Set((await prisma.devicePull.findMany({ where: { deviceId: device.id, path: { in: roms.map((r) => home(r.path)) } }, select: { path: true } })).map((p) => p.path));
  const { exts } = await systemsByExtension();
  const missing: string[] = [];
  for (const r of roms) {
    // A cheat list or a config named as the game is no rom to fetch
    if (asked.has(home(r.path)) || !romOfSystem(exts.get(r.slug), r.path)) continue;
    if (!(await romForSave({ romId: null, gameId: r.gameId, baseName: r.baseName })) && !(await looseRomFile(r.baseName))) missing.push(home(r.path));
  }
  if (missing.length) await prisma.devicePull.createMany({ data: missing.map((p) => ({ deviceId: device.id, path: p })) });
}

/**
 * Deleting roms that are in no list: the console owns the setting. "X-Prune: 0|1" is its value, "X-Prune-Set: 1"
 * when its user changed it (or answered) since it last told. A change made in the web app waits for the
 * console's answer: "prune<TAB>value<TAB>files<TAB>bytes" (what turning it on would delete, fetching first what
 * the server lacks); the console asks its user before turning it on and tells the answer at its next sync.
 */
async function pruneLine(device: AgentDevice, req: Request) {
  const sent = req.header('x-prune');
  if (sent !== '0' && sent !== '1') return null;
  const value = sent === '1';
  if (req.header('x-prune-set') === '1' || !device.pruneRemote || device.pruneRoms === value) {
    if (device.pruneRoms !== value || device.pruneRemote) await prisma.device.update({ where: { id: device.id }, data: { pruneRoms: value, pruneRemote: false, ...(value ? {} : { pruneHeld: null, pruneAllow: null }) } });
    return null;
  }
  if (!device.pruneRoms) return 'prune\t0\t0\t0';
  const plan = await prunePlan(device, device.homeRoot ?? device.rootPath);
  const files = [...plan.del, ...plan.upload];
  return `prune\t1\t${files.length}\t${files.reduce((n, f) => n + f.size, 0)}`;
}

/**
 * The roms to delete from a device that asked for it: "del<TAB>path<TAB>size" per file. Files the server lacks
 * are fetched first (and deleted at a later pass). A deletion of more than half of the device's roms waits:
 * "hold<TAB>files<TAB>roms on the device" until the user confirms it (POST /prune/confirm or the web app).
 */
agentRouter.get('/prune', async (req, res) => {
  const device = await deviceFromToken(req);
  // "X-Prune: 0": turned off on the device and not heard yet, so only what its user chose goes
  const all = device.pruneRoms && !device.pruneRemote && req.header('x-prune') !== '0';
  if (!all && !looseWanted(device).size) {
    res.type('text/plain').send('');
    return;
  }
  const home = device.homeRoot ?? device.rootPath;
  const whole = await prunePlan(device, home);
  const plan = all ? whole : { ...whole, ...(await wantedPlan(device, whole)) };
  await queuePrunePulls(device.id, plan.upload);
  const here = (p: string) => (device.homeRoot ? reroot(p, device.homeRoot, device.rootPath) : p);
  let out: string[];
  if (plan.held !== null) out = [`hold\t${plan.held}\t${plan.total}`];
  else out = plan.del.map((f) => `del\t${here(f.path)}\t${f.size}`);
  await prisma.device.update({ where: { id: device.id }, data: { pruneHeld: plan.held, ...(plan.held === null && plan.del.length ? { pruneAllow: null } : {}) } });
  res.type('text/plain').send(out.join('\n') + (out.length ? '\n' : ''));
});

// What the device's storage holds, for its screens: the bytes of its lists' roms and, unless it deletes them by itself,
// each rom in no list with its state (docs/sync.md)
agentRouter.get('/space', async (req, res) => {
  const device = await deviceFromToken(req);
  const home = device.homeRoot ?? device.rootPath;
  const plan = await prunePlan(device, home);
  const out = [`games\t${plan.listBytes}`, `auto\t${device.pruneRoms ? 1 : 0}`];
  if (!device.pruneRoms) {
    const wanted = looseWanted(device);
    const here = (p: string) => (device.homeRoot ? reroot(p, device.homeRoot, device.rootPath) : p);
    const files = [...plan.del.map((f) => ({ ...f, state: 'here' })), ...plan.upload.map((f) => ({ ...f, state: 'send' })), ...plan.stuckFiles.map((f) => ({ ...f, state: 'stuck' }))].filter((f) => !wanted.has(f.path));
    const systems = await prisma.system.findMany({ where: { slug: { in: [...new Set(files.map((f) => f.system))] } }, select: { slug: true, name: true } });
    out.push(...systems.map((s) => `system\t${s.slug}\t${s.name}`), ...files.map((f) => `file\t${f.system}\t${f.size}\t${f.state}\t${here(f.path)}`));
  }
  res.type('text/plain').send(out.join('\n') + '\n');
});

// Roms in no list the user chose to delete (body: their paths, one per line): "wanted<TAB>now<TAB>sent first"
agentRouter.post('/space/clean', express.text({ limit: '4mb', type: '*/*' }), async (req, res) => {
  const device = await deviceFromToken(req);
  const home = device.homeRoot ?? device.rootPath;
  const paths = new Set(String(req.body ?? '').split('\n').map((l) => l.replace(/\r$/, '')).filter(Boolean).map((p) => (device.homeRoot ? reroot(p, device.rootPath, home) : p)));
  const n = await wantLoose(device, home, (f) => paths.has(f.path));
  res.type('text/plain').send(`wanted\t${n.del}\t${n.upload}\n`);
});

// The user confirmed on the console a held deletion of "X-Count" roms
agentRouter.post('/prune/confirm', async (req, res) => {
  const device = await deviceFromToken(req);
  const count = Number(req.header('x-count'));
  if (!Number.isInteger(count) || count < 0) throw badRequest('X-Count required');
  await prisma.device.update({ where: { id: device.id }, data: { pruneAllow: count } });
  res.type('text/plain').send('ok\n');
});

/**
 * Save and state files of roms the device deleted (body: their paths, one per line), for the console's "clean up"
 * action. Files of a rom whose name another rom in the same folder still has are left alone (they share them).
 */
agentRouter.post('/prune/saves', express.text({ limit: '4mb', type: '*/*' }), async (req, res) => {
  const device = await deviceFromToken(req);
  const gone = String(req.body ?? '').split('\n').map((l) => l.replace(/\r$/, '')).filter(Boolean).slice(0, 20000);
  const home = device.homeRoot ?? device.rootPath;
  const left = await prisma.deviceRom.findMany({ where: { deviceId: device.id }, select: { path: true } });
  const stems = new Set(left.map((r) => (device.homeRoot ? reroot(r.path, home, device.rootPath) : r.path).replace(/\.[^./]+$/, '')));
  const coreEmus = (await prisma.emulator.findMany({ where: { core: { not: null } } })) as Emulator[];
  const out = new Set<string>();
  for (const rom of gone) {
    if (await isManaged(device.id, rom)) continue;
    if (stems.has(rom.replace(/\.[^./]+$/, ''))) continue;
    const ctx = await romContext(device, rom).catch(() => null);
    if (!ctx) continue;
    const emus = coreLayout(ctx.layout) ? [ctx.emu, ...coreEmus] : [ctx.emu];
    for (const e of emus) for (const f of candidatePaths(ctx, e)) out.add(`file\t${f.path}`);
  }
  res.type('text/plain').send([...out].join('\n') + (out.size ? '\n' : ''));
});

/**
 * One round of a header probe. Headers: "X-Path-B64" (the file), "X-Size" (its size), "X-Ranges" (the blocks of
 * BLOCK bytes in the body, "start:count,..."). Reply: "need<TAB>blocks", "id<TAB>platform<TAB>serial" or "none".
 */
agentRouter.post('/probe', express.raw({ limit: '64mb', type: '*/*' }), async (req, res) => {
  const device = await deviceFromToken(req);
  const sent = b64(req.header('x-path-b64'));
  const size = Number(req.header('x-size'));
  if (!sent || !Number.isSafeInteger(size) || size <= 0) throw badRequest('Path and size needed');
  const file = device.homeRoot ? reroot(sent, device.rootPath, device.homeRoot) : sent;
  const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
  const answer = await probeRound(device, file, size, req.header('x-ranges') ?? '', body);
  // What the header told identifies the rom at the next sync: its inventory is stored again then
  await prisma.device.update({ where: { id: device.id }, data: { inventoryHash: null } });
  res.type('text/plain').send(answer + '\n');
});

// Last lines of the client's log, kept for troubleshooting from the web app
agentRouter.post('/log', express.text({ limit: '64kb', type: '*/*' }), async (req, res) => {
  const device = await deviceFromToken(req);
  const text = String(req.body ?? '').slice(-16_000);
  const version = (req.header('x-client-version') ?? '').slice(0, 32) || null;
  // A new version: the client was just installed or updated itself
  const changed = version !== null && version !== device.clientVersion;
  await prisma.device.update({ where: { id: device.id }, data: { lastLog: text, clientVersion: version, ...(changed ? { clientUpdatedAt: new Date() } : {}) } });
  res.status(204).end();
});

// ---------- roms from the lists assigned to the device ----------

/** Opaque, signed reference to a server file, so a device can only fetch what its plan offered. */
function fileRef(deviceId: number, absPath: string, entry: string | null) {
  const body = Buffer.from(JSON.stringify({ d: deviceId, p: absPath, e: entry })).toString('base64url');
  const sig = crypto.createHmac('sha256', env.jwtSecret).update(body).digest('base64url').slice(0, 32);
  return `${body}.${sig}`;
}

function readRef(ref: string, deviceId: number): { p: string; e: string | null } {
  const [body, sig] = ref.split('.');
  const expected = crypto.createHmac('sha256', env.jwtSecret).update(body ?? '').digest('base64url').slice(0, 32);
  if (!body || !sig || sig.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) throw new HttpError(403, 'Bad file reference');
  const v = JSON.parse(Buffer.from(body, 'base64url').toString()) as { d: number; p: string; e: string | null };
  if (v.d !== deviceId) throw new HttpError(403, 'Bad file reference');
  return v;
}

/**
 * Roms the device should have: "rom<TAB>destination<TAB>size<TAB>ref" per file (size 0 = unknown,
 * for files inside archives). The client downloads the ones it lacks with GET /agent/rom?f=ref.
 * Files its last inventory already lists are left out: the client no longer checks them one by one.
 * With ?meta=1, also "meta<TAB>destination<TAB>name<TAB>sortname<TAB>description" for every file of the lists.
 */
agentRouter.get('/roms', async (req, res) => {
  const device = await storeSpace(await deviceFromToken(req), req);
  // The lists' files minus what the user left out; missing ones only while the device keeps its reserve
  const plan = await devicePlan(device, device.rootPath, device.homeRoot ?? device.rootPath);
  let budget = plan.budget;
  const skipped = { files: 0, bytes: 0 };
  const out: string[] = [];
  for (const f of plan.files) {
    if (f.excluded || f.onDevice) continue;
    if (!f.present && budget !== null) {
      if (f.size > budget) {
        skipped.files++;
        skipped.bytes += f.size;
        continue;
      }
      budget -= f.size;
    }
    const size = f.archiveEntry ? 0 : f.size;
    out.push(`rom\t${f.dest}\t${size}\t${fileRef(device.id, f.absPath, f.archiveEntry)}`);
  }
  if (req.query.meta === '1') out.push(...(await metaLines(plan.files.filter((f) => !f.excluded))));
  await prisma.device.update({ where: { id: device.id }, data: { spaceShortfall: skipped.files ? { at: new Date().toISOString(), ...skipped } : Prisma.DbNull } });
  // What a download right after this would take (the files the device does not have yet)
  const missing = plan.files.filter((f) => !f.excluded && !f.onDevice && !f.present);
  const prev = romDownloads.get(device.id);
  if (!prev || Date.now() - prev.at > 120_000 || !prev.current)
    romDownloads.set(device.id, { expected: missing.length, bytesExpected: missing.reduce((n, f) => n + f.size, 0), done: 0, bytesDone: 0, current: null, at: 0 });
  res.type('text/plain').send(out.join('\n') + (out.length ? '\n' : ''));
});

/** The "meta" lines of /roms alone, for the frontends' names on every sync (a plan would count as a download) */
agentRouter.get('/names', async (req, res) => {
  const device = await deviceFromToken(req);
  const plan = await devicePlan(device, device.rootPath, device.homeRoot ?? device.rootPath);
  const lines = await metaLines(plan.files.filter((f) => !f.excluded));
  res.type('text/plain').send(lines.join('\n') + (lines.length ? '\n' : ''));
});

agentRouter.get('/rom', async (req, res) => {
  const device = await deviceFromToken(req);
  const ref = readRef(String(req.query.f ?? ''), device.id);
  res.type('application/octet-stream');
  // Followed for the web app: the file going out, and the tally once it has gone
  const dl = romDownloads.get(device.id) ?? { expected: 0, bytesExpected: 0, done: 0, bytesDone: 0, current: null, at: 0 };
  romDownloads.set(device.id, dl);
  const size = ref.e ? 0 : await fs.promises.stat(ref.p).then((st) => st.size, () => 0);
  const sock = res.socket;
  const start = sock?.bytesWritten ?? 0;
  const current = { name: path.posix.basename(ref.e ?? ref.p), size, sent: () => Math.max(0, (sock?.bytesWritten ?? start) - start) };
  dl.current = current;
  dl.at = Date.now();
  res.on('finish', () => {
    dl.done++;
    dl.bytesDone += size || current.sent();
    dl.at = Date.now();
    if (dl.current === current) dl.current = null;
  });
  res.on('close', () => {
    if (dl.current === current) dl.current = null;
  });
  if (ref.e) {
    // A device that hangs up stops the extraction too
    const s = extractEntryStream(ref.p, ref.e).on('error', () => res.destroy());
    res.on('close', () => s.destroy());
    s.pipe(res);
  }
  else res.sendFile(ref.p);
});

/**
 * The device's roms whose save or savestate is synced with the server on this device ("saves<TAB>path"), for the
 * collection the clients write for EmulationStation. A rom counts by its game, or by its name when no database
 * knows it (how saves are shared).
 */
agentRouter.get('/collections', async (req, res) => {
  const device = await deviceFromToken(req);
  const synced = await prisma.saveDeviceState.findMany({
    where: { deviceId: device.id, versionId: { not: null }, save: { supersededAt: null, cardId: null } },
    select: { save: { select: { gameId: true, baseName: true } } },
  });
  const games = new Set(synced.flatMap((s) => (s.save.gameId ? [s.save.gameId] : [])));
  const names = new Set(synced.map((s) => s.save.baseName));
  const roms = await prisma.deviceRom.findMany({ where: { deviceId: device.id }, select: { path: true, gameId: true } });
  const out = roms.filter((r) => (r.gameId && games.has(r.gameId)) || names.has(path.posix.basename(r.path).replace(/\.[^.]+$/, ''))).map((r) => `saves\t${r.path}`);
  // The lists given to the device, for frontends to show as collections: "list<TAB>name<TAB>path" for each of their
  // roms on it, in the list's order (none when the user turned that off)
  const lists = !device.listCollections ? [] : await prisma.deviceList.findMany({
    where: { deviceId: device.id },
    select: { list: { select: { name: true, items: { orderBy: { position: 'asc' }, select: { romId: true, gameId: true } } } } },
  });
  const byRom = new Map<number, string[]>();
  const byGame = new Map<number, string[]>();
  for (const r of await prisma.deviceRom.findMany({ where: { deviceId: device.id }, select: { path: true, romId: true, gameId: true } })) {
    if (r.romId) byRom.set(r.romId, [...(byRom.get(r.romId) ?? []), r.path]);
    if (r.gameId) byGame.set(r.gameId, [...(byGame.get(r.gameId) ?? []), r.path]);
  }
  for (const { list } of lists) {
    const seen = new Set<string>();
    for (const it of list.items) {
      const paths = (it.romId ? byRom.get(it.romId) : undefined) ?? (it.gameId ? byGame.get(it.gameId) : undefined) ?? [];
      for (const p of paths) if (!seen.has(p) && seen.add(p)) out.push(`list\t${field(list.name)}\t${p}`);
    }
  }
  res.type('text/plain').send(out.join('\n') + (out.length ? '\n' : ''));
});

// ---------- the device's lists, chosen on the console ----------

const listIdsOf = (body: unknown) =>
  [...new Set(String(body ?? '').split(/[\s,]+/).filter((x) => /^\d+$/.test(x)).map(Number))].slice(0, 100);
const field = (s: string) => s.replace(/[\t\r\n]+/g, ' ').trim();

/**
 * The lists the device's owner may give it, for the console's screens: "prune<TAB>0|1", then one
 * "list<TAB>id<TAB>on<TAB>items<TAB>name<TAB>owner" each (owner empty for the user's own, last: shells merge empty
 * tab-separated fields), the device's first
 */
agentRouter.get('/lists', async (req, res) => {
  const device = await deviceFromToken(req);
  const u = await deviceUser(device);
  const lists = await visibleLists(u);
  const on = new Set((await prisma.deviceList.findMany({ where: { deviceId: device.id }, select: { listId: true } })).map((r) => r.listId));
  const rows = [...lists.filter((l) => on.has(l.id)), ...lists.filter((l) => !on.has(l.id))];
  const out = [`prune\t${device.pruneRoms ? 1 : 0}`, ...rows.map((l) => ['list', l.id, on.has(l.id) ? 1 : 0, l._count.items, field(l.name), l.ownerId === u.id ? '' : field(l.owner.username)].join('\t'))];
  res.type('text/plain').send(out.join('\n') + '\n');
});

// What giving the device these lists (ids in the body) would delete from it: "delete<TAB>files<TAB>bytes",
// "upload<TAB>files<TAB>bytes" (sent to the server first) and "stuck<TAB>files" (the server cannot get them: they stay)
agentRouter.post('/lists/preview', express.text({ limit: '16kb', type: '*/*' }), async (req, res) => {
  const device = await deviceFromToken(req);
  const p = await listsPreview(device, await deviceUser(device), listIdsOf(req.body));
  const n = (x: number | undefined) => x ?? 0;
  res.type('text/plain').send(`delete\t${n(p.del)}\t${n(p.delBytes)}\nupload\t${n(p.upload)}\t${n(p.uploadBytes)}\nstuck\t${n(p.stuck)}\n`);
});

// Gives the device the lists whose ids are in the body (and only those)
agentRouter.post('/lists', express.text({ limit: '16kb', type: '*/*' }), async (req, res) => {
  const device = await deviceFromToken(req);
  const ids = await setDeviceLists(device, await deviceUser(device), listIdsOf(req.body));
  res.type('text/plain').send(`lists\t${ids.length}\n`);
});

// ---------- conflicts this device is part of ----------

agentRouter.get('/conflicts', async (req, res) => {
  const device = await deviceFromToken(req);
  const rows = await prisma.saveConflict.findMany({ where: { deviceId: device.id, resolvedAt: null }, orderBy: { createdAt: 'desc' } });
  const lines = await Promise.all(rows.map((c) => conflictLine(c)));
  res.type('text/plain').send(lines.join('\n') + (lines.length ? '\n' : ''));
});

agentRouter.post('/conflicts/:id', express.urlencoded({ extended: false }), async (req, res) => {
  const device = await deviceFromToken(req);
  const keep = String(req.body?.keep ?? req.query.keep ?? '');
  if (keep !== 'device' && keep !== 'server') throw badRequest('keep must be device or server');
  const c = await prisma.saveConflict.findUnique({ where: { id: Number(req.params.id) } });
  if (!c || c.deviceId !== device.id) throw new HttpError(404, 'Conflict not found');
  await resolveConflict(c.id, keep, device.userId);
  res.type('text/plain').send('resolved\n');
});

// ---------- requests from the web app ----------

// Polled every few seconds by the client: "sync" when asked to sync now, "pull" when roms are requested
/** Clients from 1.95.0 on (the Android app from 0.32) fetch the lists' games when told; an older one is told once updated */
const fetchesRoms = (version: string | null, firmware: string) => {
  if (firmware === 'android-esde') return Number(/^0\.(\d{1,4})\.\d+$/.exec(version ?? '')?.[1] ?? 0) >= 32;
  const m = /^1\.(\d{1,4})\.\d+$/.exec(version ?? '');
  return !!m && Number(m[1]) >= 95;
};

agentRouter.get('/poll', async (req, res) => {
  const device = await deviceFromToken(req);
  const out: string[] = [];
  if (device.wantSyncAt) {
    out.push('sync');
    await prisma.device.update({ where: { id: device.id }, data: { wantSyncAt: null } });
  }
  if (device.wantRomsAt && fetchesRoms(device.clientVersion, device.firmware.slug)) {
    out.push('roms');
    await prisma.device.update({ where: { id: device.id }, data: { wantRomsAt: null } });
  }
  if (await prisma.devicePull.count({ where: { deviceId: device.id, status: { in: OPEN_PULL } } })) out.push('pull');
  // A save from another device is waiting: sync saves only (no settings, no roms)
  if (takeNudge(device.id)) out.push('saves');
  // Saves waiting for the user's choice on this device: the consoles say so on screen
  const conflicts = await prisma.saveConflict.count({ where: { deviceId: device.id, resolvedAt: null } });
  if (conflicts) out.push(`conflicts\t${conflicts}`);
  res.type('text/plain').send(out.join('\n') + (out.length ? '\n' : ''));
});

agentRouter.get('/pulls', async (req, res) => {
  const device = await deviceFromToken(req);
  const rows = await prisma.devicePull.findMany({ where: { deviceId: device.id, status: { in: OPEN_PULL } }, orderBy: { id: 'asc' }, take: 200 });
  const here = (p: string) => (device.homeRoot ? reroot(p, device.homeRoot, device.rootPath) : p);
  res.type('text/plain').send(rows.map((r) => `pull\t${r.id}\t${here(r.path)}`).join('\n') + (rows.length ? '\n' : ''));
});

/**
 * A requested rom sent by the device (body = the file). Stored like a verified upload; roms no
 * database knows come in as unverified, in the system of their folder, under a game with their title.
 * A transfer cut halfway (console switched off, network gone, client hung) leaves the request pending,
 * so the next contact sends it again; a partial file is never stored.
 */
agentRouter.post('/pull/:id', async (req, res) => {
  const device = await deviceFromToken(req);
  const pull = await prisma.devicePull.findUnique({ where: { id: Number(req.params.id) } });
  if (!pull || pull.deviceId !== device.id || !OPEN_PULL.includes(pull.status)) throw new HttpError(404, 'Pull not found');
  // The client tells when the file is gone from the device: nothing to retry
  if (req.header('x-missing') === '1') {
    await prisma.devicePull.update({ where: { id: pull.id }, data: { status: 'failed', result: 'not on the device any more', doneAt: new Date() } });
    res.type('text/plain').send('noted\n');
    return;
  }
  const owner = await prisma.user.findUniqueOrThrow({ where: { id: device.userId }, select: { id: true, username: true } });
  const name = path.posix.basename(pull.path);
  // Container readers need the right extension on the temporary file
  // On the data disk, next to the library (the container's own disk is small and slow)
  const tmp = path.join(env.tmpDir, `pull-${pull.id}-${Date.now()}${path.extname(name).toLowerCase()}`);
  const expected = Number(req.header('content-length') ?? NaN);
  await prisma.devicePull.update({ where: { id: pull.id }, data: { status: 'sending' } });
  const live = { received: 0, size: Number.isFinite(expected) ? expected : 0, startedAt: Date.now() };
  pullTransfers.set(pull.id, live);
  req.on('data', (c: Buffer) => (live.received += c.length));
  let result: string;
  try {
    try {
      await pipeline(req, fs.createWriteStream(tmp));
      const got = (await fs.promises.stat(tmp)).size;
      if (Number.isFinite(expected) && got !== expected) throw new Error(`incomplete: ${got} of ${expected} bytes`);
    } catch (e) {
      // Cut halfway: back to the queue for the next contact
      await prisma.devicePull.update({ where: { id: pull.id }, data: { status: 'pending', result: `interrupted (${e instanceof Error ? e.message : e})`.slice(0, 500) } });
      if (!res.headersSent && !req.destroyed) res.status(409).type('text/plain').send('interrupted, will retry\n');
      return;
    }
    let fileId: number | undefined;
    try {
      try {
        const r = await ingestVerified(tmp, name, owner);
        if ('file' in r) fileId = r.file?.id;
        result = r.status === 'already-owned' ? 'already owned' : 'stored';
      } catch (e) {
        if (!(e instanceof HttpError) || e.status !== 422) throw e;
        const inv = await prisma.deviceRom.findFirst({ where: { deviceId: device.id, path: pull.path } });
        // Its folder's system, else the one of its game or of the game it is a hack of; a rom outside the inventory
        // (asked for its saves, in a folder of its own) by the system folder it is under
        const known = inv?.gameId ?? inv?.baseGameId;
        const outside = inv ? null : await romContext(device, pull.path).catch(() => null);
        const system = inv?.systemSlug
          ? await prisma.system.findUnique({ where: { slug: inv.systemSlug } })
          : known
            ? (await prisma.game.findUnique({ where: { id: known }, select: { system: true } }))?.system
            : outside
              ? await prisma.system.findUnique({ where: { slug: outside.slug } })
              : null;
        if (!system) {
          // Of no system (an app shortcut, a launcher file): kept as a file nobody identified, if the server takes them
          if (!inv || !(await acceptsUnknownFiles())) throw badRequest('Unknown system for an unverified rom');
          const r = await ingestUnknown(tmp, name, path.posix.basename(path.posix.dirname(pull.path)), owner);
          fileId = r.file.id;
          result = r.status === 'stored' ? 'stored as unknown' : 'already owned';
        } else {
          const title = parseRomName(name.replace(/\.[^.]+$/, '')).title || name;
          const game = await prisma.game.findFirst({ where: { systemId: system.id, titleNormalized: normalizeTitle(title).slice(0, 255) } });
          // A hack or translation whose header named its game: stored as that game's, never as a new game
          const base = inv?.baseGameId ? await prisma.game.findFirst({ where: { id: inv.baseGameId, systemId: system.id } }) : null;
          const lang = /\[T[+-]([A-Za-z]{2,3})/.exec(name)?.[1] ?? /\((english|spanish|french|german|italian|portuguese) v[\d.]+\)/i.exec(name)?.[1];
          const fan = base ? { gameId: base.id, kind: /\[T[+-]|\((english|spanish|french|german|italian|portuguese) v[\d.]+\)/i.test(name) ? 'translation' : 'hack', ...(lang ? { hackLanguage: lang.slice(0, 32) } : {}) } : null;
          if (!romOfSystem(system.extensions, name)) throw badRequest(`Not a ${system.name} game: ${path.extname(name) || name}`);
          try {
            fileId = (await ingestUnverified(tmp, name, owner, { systemId: system.id, ...(fan ?? (game ? { gameId: game.id } : { newGameTitle: title })) })).file?.id;
            result = 'stored as unverified';
          } catch (dup) {
            // The same file came in before: nothing missing, not a failure
            if (!(dup instanceof HttpError) || dup.status !== 409) throw dup;
            result = 'already owned';
          }
        }
      }
      await prisma.devicePull.update({ where: { id: pull.id }, data: { status: 'done', result, doneAt: new Date() } });
      await noteUnknownContent(device.id, pull.path, fileId);
    } catch (e) {
      result = e instanceof Error ? e.message : String(e);
      await prisma.devicePull.update({ where: { id: pull.id }, data: { status: 'failed', result: result.slice(0, 500), doneAt: new Date() } });
    }
    res.type('text/plain').send(result + '\n');
  } finally {
    pullTransfers.delete(pull.id);
    await fs.promises.rm(tmp, { force: true });
  }
});

/** A file no database identified that the device never hashed, now on the server: kept by its content from here on */
async function noteUnknownContent(deviceId: number, devicePath: string, fileId: number | undefined) {
  const inv = fileId ? await prisma.deviceRom.findFirst({ where: { deviceId, path: devicePath, sha1: null } }) : null;
  const file = inv ? await prisma.romFile.findUnique({ where: { id: fileId }, select: { sha1: true, headerlessSha1: true } }) : null;
  if (!inv || !file?.sha1) return;
  await prisma.unknownFile.updateMany({ where: { fileKey: unknownKey(inv), sha1: null }, data: { sha1: file.sha1, headerlessSha1: file.headerlessSha1 } });
}

// Which device a token belongs to (the desktop companion keeps only the token on the card)
agentRouter.get('/whoami', async (req, res) => {
  const device = await deviceFromToken(req);
  res.type('text/plain').send(`id\t${device.id}\nname\t${device.name}\nfirmware\t${device.firmware.slug}\n`);
});

// The server's public key, which the client adds to the console's authorized_keys (when allowed there)
agentRouter.get('/ssh-key', async (req, res) => {
  await deviceFromToken(req);
  res.type('text/plain').send((await serverKey()).publicKey + '\n');
});

// Folders the client must list: roms (to know what is installed) and save locations
/**
 * A device's roms folder as its client found it (its frontend's setting, or a ROMs folder on its SD card): kept
 * relative to its root, so every path built from root and roms folder lands there
 */
async function romsWhereTold<D extends AgentDevice>(device: D, told: string): Promise<D> {
  if (!ROOT.test(told) || told.length > 512 || device.homeRoot) return device;
  const layout = layoutOf(device);
  if (trimRoot(told) === trimRoot(path.posix.join(device.rootPath, layout.romsRoot))) return device;
  const overrides = { ...((device.overrides ?? {}) as Record<string, unknown>), romsRoot: path.posix.relative(device.rootPath, trimRoot(told)) };
  // Another roms folder makes another inventory: roms in no list are not deleted until the user turns it on again
  await prisma.device.update({ where: { id: device.id }, data: { overrides, ...(device.pruneRoms ? { pruneRoms: false, pruneRemote: true, pruneHeld: null } : {}) } });
  return { ...device, overrides };
}

/**
 * Where a device keeps its roms, from what its client sees: "told<TAB>path" when its frontend names the folder (ES-DE),
 * else "dir<TAB>path<TAB>sub/sub/..." per folder of its storage, each subfolder as "name|files|ext=n,ext=n" (its file
 * count and its most common extensions). A subfolder is a system's when it is named as one (by any firmware's names)
 * and half its files at least have that system's extensions or are archives; the folder with the most such
 * subfolders is the roms folder, with two at least. Answers "roms<TAB>path" when one was found; nothing changes otherwise
 */
agentRouter.post('/roms-folder', express.text({ limit: '1mb', type: '*/*' }), async (req, res) => {
  const device = await deviceFromToken(req);
  const lines = String(req.body ?? '').split('\n');
  let chosen = lines.find((l) => l.startsWith('told\t'))?.slice(5).trim();
  if (!chosen) {
    const idx = await systemIndex();
    const isSystem = (sub: string) => {
      const [name, files, counts = ''] = sub.split('|');
      const system = systemForFolder(idx, name);
      const exts = new Set([...((system?.extensions as string[] | undefined) ?? []), '.zip', '.7z']);
      const fit = counts.split(',').reduce((n, c) => {
        const [ext, k] = c.split('=');
        return n + (exts.has(`.${ext.toLowerCase()}`) ? Number(k) || 0 : 0);
      }, 0);
      return !!system && fit > 0 && fit * 2 >= (Number(files) || 0);
    };
    let best = { path: '', score: 1 };
    for (const l of lines) {
      const [kind, dir, subs = ''] = l.split('\t');
      if (kind !== 'dir' || !dir) continue;
      const score = subs.split('/').filter(isSystem).length;
      if (score > best.score || (score === best.score && dir.length < best.path.length)) best = { path: dir, score };
    }
    chosen = best.path;
  }
  if (chosen) await romsWhereTold(device, chosen);
  res.type('text/plain').send(chosen ? `roms\t${chosen}\n` : '');
});

/**
 * The Android app finds RetroArch keeping its saves or states in a folder per core (header "X-RetroArch-Sorted:
 * saves,states"): a flat layout becomes "core". What the device was synced against is forgotten, so a save that
 * differs from the server's is a conflict to settle, never an upload over it
 */
async function followRetroArch<D extends Awaited<ReturnType<typeof deviceFromToken>>>(device: D, sorted: string): Promise<D> {
  const kinds = new Set(sorted.split(',').map((k) => k.trim()));
  const layout = layoutOf(device);
  const change: Record<string, string> = {};
  if (kinds.has('saves') && layout.savesLayout === 'flat') change.savesLayout = 'core';
  if (kinds.has('states') && layout.statesLayout === 'flat') change.statesLayout = 'core';
  if (!Object.keys(change).length) return device;
  const overrides = { ...((device.overrides ?? {}) as Record<string, unknown>), ...change };
  await prisma.$transaction([
    prisma.device.update({ where: { id: device.id }, data: { overrides: overrides as Prisma.InputJsonValue } }),
    prisma.saveDeviceState.deleteMany({ where: { deviceId: device.id } }),
  ]);
  return { ...device, overrides };
}

agentRouter.get('/roots', async (req, res) => {
  let device = await deviceFromToken(req);
  // Clients that send no log say their version here
  const version = (req.header('x-client-version') ?? '').slice(0, 32);
  if (version && version !== device.clientVersion) await prisma.device.update({ where: { id: device.id }, data: { clientVersion: version, clientUpdatedAt: new Date() } });
  const sorted = req.header('x-retroarch-sorted');
  if (sorted) device = await followRetroArch(device, sorted);
  const layout = layoutOf(device);
  const abs = (p: string) => path.posix.join(device.rootPath, p);
  // Saves and states each next to the roms or in their own folder
  const dirOf = (kind: string, dir: string) => (kind.startsWith('rom') || kind === 'beside' ? layout.romsRoot : dir);
  const saves = dirOf(layout.savesLayout, layout.savesRoot);
  const states = dirOf(layout.statesLayout, layout.statesRoot);
  const lines = [`roms\t${abs(layout.romsRoot)}`, `saves\t${abs(saves)}`];
  if (states !== saves) lines.push(`saves\t${abs(states)}`);
  // Roms anywhere under the roms folder, not only <system>/<file> (clients that know it look deeper)
  if (layout.savesLayout === 'beside') lines.push('scan\tdeep');
  const exts = new Set<string>();
  for (const [slug, v] of Object.entries(layout.systemMap)) {
    // Layouts the user defined may leave the emulator out: RetroArch's usual core for the system
    const emuSlug = v.emulator ?? raDefaults[slug];
    if (!emuSlug) continue;
    const emu = await prisma.emulator.findUnique({ where: { slug: emuSlug } });
    if (emu) [emu.saveExt, emu.stateExt].forEach((e) => e && exts.add(e.toLowerCase()));
    // A standalone emulator in a layout sorted by core keeps its saves next to its roms (see saveDirs)
    const romSaves = abs(path.posix.join(layout.romsRoot, v.folder));
    if (emu && !emu.core && !isCardEmulator(emu) && ['core', 'content-core'].includes(layout.savesLayout) && !lines.includes(`saves\t${romSaves}`)) lines.push(`saves\t${romSaves}`);
    // Memory cards every game shares (pcsx-card2.mcd) or kept under a serial sit in the same folders
    if (emu && isCardEmulator(emu)) ['.mcd', '.mcr'].forEach((e) => exts.add(e));
    // Dolphin's GameCube cards: a .gci per save, or a card image (MemoryCardA.USA.raw)
    if (slug === 'gc') ['.gci', '.raw'].forEach((e) => exts.add(e));
  }
  // A frontend's emulator setups: their own folders, with their emulators' files
  for (const setup of Object.values(launcherOf(device)?.setups ?? {})) {
    for (const d of [setup.saves, setup.states]) if (d && !lines.includes(`saves\t${d}`)) lines.push(`saves\t${d}`);
    const emu = setup.emulator.startsWith('core:') ? null : await prisma.emulator.findUnique({ where: { slug: setup.emulator } });
    [emu?.saveExt ?? '.srm', emu?.stateExt ?? '.state'].forEach((e) => e && exts.add(e.toLowerCase()));
    if (emu && isCardEmulator(emu)) ['.mcd', '.mcr', '.gci', '.raw'].forEach((e) => exts.add(e));
  }
  // PS2 cards wherever an emulator keeps them; PSP save folders are found by clients that know them, in the save
  // folders and in the standalone PPSSPP's memory stick ("psp" lines)
  exts.add('.ps2');
  const stick = PPSSPP_STICKS[device.firmware.slug];
  if (stick) lines.push(`psp\t${abs(stick)}`);
  lines.push(`exts\t${[...exts].join(' ')}`);
  res.type('text/plain').send(lines.join('\n') + '\n');
});

// Save and savestate paths of a rom on this device (one per line)
agentRouter.get('/manifest', async (req, res) => {
  const device = await deviceFromToken(req);
  const ctx = await romContext(device, b64(req.header('x-rom-b64')));
  res.type('text/plain').send(candidatePaths(ctx).map((f) => f.path).join('\n') + '\n');
});

/** A date as people read it on the console, in the server's time zone: "Today 21:58", "Yesterday 09:12", "Mon 12 Oct 21:04" */
function readableDate(d: Date | undefined) {
  if (!d) return '-';
  const day = (x: Date) => x.toLocaleDateString('sv-SE');
  const now = new Date();
  const hm = d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
  if (day(d) === day(now)) return `Today ${hm}`;
  if (day(d) === day(new Date(now.getTime() - 86_400_000))) return `Yesterday ${hm}`;
  const date = d.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', ...(d.getFullYear() === now.getFullYear() ? {} : { year: 'numeric' }) });
  return `${date.replace(/,/g, '')} ${hm}`;
}

/** The server's time zone as "CEST (UTC+2)": the dates of conflicts are in it */
function zoneLabel() {
  const name = new Intl.DateTimeFormat('en-GB', { timeZoneName: 'short' }).formatToParts(new Date()).find((p) => p.type === 'timeZoneName')?.value ?? '';
  const off = -new Date().getTimezoneOffset();
  const utc = `UTC${off >= 0 ? '+' : '-'}${Math.floor(Math.abs(off) / 60)}${Math.abs(off) % 60 ? `:${String(Math.abs(off) % 60).padStart(2, '0')}` : ''}`;
  return name && name !== utc && !name.startsWith('GMT') ? `${name} (${utc})` : utc;
}

/**
 * When a save was written on the device, as its client listed it (seconds) or sends it with the upload: a version is
 * dated by it, not by when it arrived. Dates ahead of the server's clock are not believed
 */
const listedMtimes = new Map<number, Map<string, number>>();
function uploadMtime(deviceId: number, filePath: string, header?: string) {
  const s = Number(header) || listedMtimes.get(deviceId)?.get(filePath) || 0;
  return s > 0 && s * 1000 <= Date.now() + 60_000 ? new Date(s * 1000) : undefined;
}

/**
 * "conflict<TAB>id<TAB>game<TAB>kind<TAB>this device's date<TAB>server's date<TAB>server's device" (ISO dates), then for
 * the conflict screens: this device's name, both dates as read on screen, the time zone they are in, when both last
 * had the same save ("-": never) and which is newer ("device" or "server")
 */
async function conflictLine(c: { id: number; deviceVersionId: number; serverVersionId: number; saveId: number; deviceId: number }) {
  const [mine, theirs, save, here, base] = await Promise.all([
    prisma.saveVersion.findUnique({ where: { id: c.deviceVersionId } }),
    prisma.saveVersion.findUnique({ where: { id: c.serverVersionId }, include: { sourceDevice: { select: { name: true } } } }),
    prisma.save.findUnique({ where: { id: c.saveId } }),
    prisma.device.findUnique({ where: { id: c.deviceId }, select: { name: true } }),
    prisma.saveDeviceState.findUnique({ where: { saveId_deviceId: { saveId: c.saveId, deviceId: c.deviceId } } }),
  ]);
  const common = base?.versionId && base.versionId !== c.deviceVersionId ? await prisma.saveVersion.findUnique({ where: { id: base.versionId } }) : null;
  // Each side dated by when its save was written, not uploaded
  const at = (v: { fileMtime: Date } | null) => v?.fileMtime;
  const newer = (at(mine)?.getTime() ?? 0) >= (at(theirs)?.getTime() ?? 0) ? 'device' : 'server';
  return [
    'conflict', c.id, save?.baseName ?? '-', save?.kind ?? 'SAVE', at(mine)?.toISOString() ?? '-', at(theirs)?.toISOString() ?? '-', theirs?.sourceDevice?.name ?? 'web',
    here?.name ?? '-', readableDate(at(mine)), readableDate(at(theirs)), zoneLabel(), common ? readableDate(at(common)) : '-', newer,
  ].map((f) => String(f).replace(/[\t\n]/g, ' ')).join('\t');
}

/**
 * Game start. Body: "path<TAB>sha1" lines for the files that exist.
 * Response: "get<TAB>path<TAB>version" to download or "put<TAB>path" to upload; "conflict<TAB>..." (conflictLine) for
 * a save of the game in conflict on this device, to settle before it starts.
 */
agentRouter.post('/start', express.text({ limit: '1mb', type: '*/*' }), async (req, res) => {
  const device = await deviceFromToken(req);
  if (await isManaged(device.id, b64(req.header('x-rom-b64')))) return res.type('text/plain').send('journey\t1\n');
  const ctx = await romContext(device, b64(req.header('x-rom-b64')));
  const present = new Map<string, string>();
  for (const line of String(req.body ?? '').split('\n')) {
    const [p, h] = line.trim().split('\t');
    if (p && /^[0-9a-f]{40}$/.test(h ?? '')) present.set(p, h);
  }
  const ident = await identifyRom(ctx.baseName, (await prisma.system.findUnique({ where: { slug: ctx.slug } }))?.id);
  const out: string[] = [];
  const files = candidatePaths(ctx);
  for (const f of files) {
    if (isResume(f)) continue;
    if (f.kind === 'SAVE' && isCardEmulator(ctx.emu)) {
      const line = await cardLine(device, f.path, ctx.emu, { shared: false, gameId: ident?.gameId ?? null }, present.get(f.path) ?? null, '', true);
      if (line) out.push(line);
      continue;
    }
    const save = await findLogicalSave(device.userId, ctx.emu, f.kind, f.slot, ctx.baseName, ident?.gameId ?? null, false, device.id);
    const deviceSha1 = present.get(f.path);
    const open = save && deviceSha1 ? await prisma.saveConflict.findFirst({ where: { saveId: save.id, deviceId: device.id, resolvedAt: null } }) : null;
    if (open && !(await settleHeldConflict(save!, device, ctx.emu, { sha1: deviceSha1! }))) {
      out.push(await conflictLine(open));
      continue;
    }
    const d = await decide(save, device, ctx.emu, deviceSha1 ? { sha1: deviceSha1 } : null);
    if (d.action === 'download') out.push(...asideLines(f, files, present), `get\t${f.path}\t${d.versionId}`);
    // A conflict also uploads: the server keeps both versions and warns
    else if (d.action === 'upload' || d.action === 'conflict') out.push(`put\t${f.path}`);
    else if (d.action === 'adopt' && save) await setBase(save.id, device.id, save.currentVersionId, deviceSha1!);
    const thumb = d.action === 'download' && f.kind === 'STATE' ? await thumbLine(f.path, ctx.emu, ctx.layout.savesLayout, d.versionId, null) : null;
    if (thumb) out.push(thumb);
  }
  res.type('text/plain').send(out.join('\n') + (out.length ? '\n' : ''));
});

// Download of a version converted for the device's emulator; records the base
agentRouter.get('/file', async (req, res) => {
  const device = await deviceFromToken(req);
  if (await isManaged(device.id, b64(req.header('x-rom-b64')), b64(req.header('x-path-b64')))) throw new HttpError(409, 'Use the Journey client for this ROM');
  const ctx = await withCtr(await romContext(device, b64(req.header('x-rom-b64'))));
  const target = b64(req.header('x-path-b64'));
  const versionId = Number(req.query.v);
  const v = await prisma.saveVersion.findUnique({ where: { id: versionId }, include: { save: { include: { emulator: true } } } });
  if (!v || v.save.userId !== device.userId) throw new HttpError(404, 'Version not found');
  const emu = target ? await emulatorForPath(ctx, target) : ctx.emu;
  const content = await contentFor(v.save, v.id, emu);
  if (target) await setBase(v.saveId, device.id, v.id, saveHash(content, emu.saveFormat));
  res.type('application/octet-stream').send(content);
});

// Game end: upload of a save or savestate file as it is on the device
agentRouter.post('/upload', express.raw({ limit: '128mb', type: '*/*' }), async (req, res) => {
  const device = await deviceFromToken(req);
  if (await isManaged(device.id, b64(req.header('x-rom-b64')), b64(req.header('x-path-b64')))) throw new HttpError(409, 'Use the Journey client for this ROM');
  const filePath = b64(req.header('x-path-b64'));
  const buf = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
  if (!buf.length) throw badRequest('Empty file');
  const romPath = b64(req.header('x-rom-b64'));
  // One GameCube save of a GCI folder
  if (gcCardFile(filePath)?.kind === 'gci') {
    const emu = await prisma.emulator.findUniqueOrThrow({ where: { slug: 'dolphin-gci' } });
    const dc = await deviceCard(device, relToRoot(device, filePath), emu, { shared: false, gameId: null });
    res.type('text/plain').send(await cardUpload(device, dc, emu, filePath, buf, '-'));
    return;
  }
  // A card file named for no rom (shared, or kept under a serial)
  const named = namedCard(path.posix.basename(filePath));
  if (named && (!romPath || romPath === '-')) {
    const emu = await namedCardEmulator(named.emulator);
    const dc = await deviceCard(device, relToRoot(device, filePath), emu, { shared: named.shared, gameId: named.serial ? await gameForSerial(named.serial) : null });
    res.type('text/plain').send(await cardUpload(device, dc, emu, filePath, buf, '-'));
    return;
  }
  const found = !romPath || romPath === '-' ? await launcherCard(device, filePath) : null;
  if (found) {
    const dc = await deviceCard(device, relToRoot(device, filePath), found.emu, { shared: found.shared, gameId: found.gameId ?? null });
    res.type('text/plain').send(await cardUpload(device, dc, found.emu, filePath, buf, '-'));
    return;
  }
  const ctx = await withCtr(await romContext(device, romPath));
  const emu = await emulatorForPath(ctx, filePath);
  const parsed =
    emu.saveFormat === 'ctrdir'
      ? CTR_SAVE.test(filePath)
        ? { kind: 'SAVE' as const, slot: 0 }
        : null
      : (candidatePaths(ctx, emu).find((f) => f.path === filePath) ?? parseSaveFile(path.posix.basename(filePath), emu));
  if (!parsed) throw badRequest('Not a save file for this emulator');
  // Clients before 20261022 still send resume states: kept off the server, they never reach another console
  if (isResume(parsed)) {
    res.type('text/plain').send('unchanged\n');
    return;
  }
  const systemId = (await prisma.system.findUnique({ where: { slug: ctx.slug } }))?.id;
  const byHash = await gameByHash((req.header('x-rom-sha1') ?? '').split(',').map((h) => h.trim()), systemId);
  if (parsed.kind === 'SAVE' && isCardEmulator(emu)) {
    const gameId = byHash?.gameId ?? (await identifyRom(ctx.baseName, systemId))?.gameId ?? null;
    const dc = await deviceCard(device, relToRoot(device, filePath), emu, { shared: false, gameId });
    res.type('text/plain').send(await cardUpload(device, dc, emu, filePath, buf, romPath));
    return;
  }
  const r = await receiveFromDevice(device, ctx.slug, emu, parsed.kind, parsed.slot, ctx.baseName, buf, byHash, req.header('x-save-exact') === '1', uploadMtime(device.id, filePath, req.header('x-mtime')));
  await prisma.device.update({ where: { id: device.id }, data: { lastSyncAt: new Date() } });
  // A new savestate: the client sends the emulator's screenshot of it next
  const thumb = parsed.kind === 'STATE' && r.versionId ? deviceThumbPath(filePath, emu, ctx.layout.savesLayout) : null;
  res.type('text/plain').send(`${r.action}\n${thumb ? `tput\t${thumb}\t${r.versionId}\n` : ''}`);
});

/** Reads a card file the device sent; the reply asks for the card back at once when the server has entries for it */
async function cardUpload(device: AgentDevice, dc: Awaited<ReturnType<typeof deviceCard>>, emu: Emulator, filePath: string, buf: Buffer, rom: string) {
  const r = await observeCard(device, dc, emu, buf);
  await prisma.device.update({ where: { id: device.id }, data: { lastSyncAt: new Date() } });
  const fresh = (await findDeviceCard(device.id, dc.path))!;
  const hash = cardHash(emu, buf);
  const back = await prepareCard(device, fresh, emu, hash);
  return `${r.conflicts ? 'conflict' : r.uploaded ? 'uploaded' : 'unchanged'}\n${back ? `cget\t${filePath}\t${hash}\t${rom}\n` : ''}`;
}

/**
 * A card file with the server's newer entries put in, built from the file the server last read from the device
 * ("expect": its sha1, "-" when the device has none). 409 when the device's file is no longer that one,
 * 204 when nothing has to change. The entries count as synced once the device is seen with this card.
 */
agentRouter.get('/card', async (req, res) => {
  const device = await deviceFromToken(req);
  const dc = await findDeviceCard(device.id, relToRoot(device, b64(req.header('x-path-b64'))));
  if (!dc) throw new HttpError(404, 'Unknown card');
  const expect = String(req.query.expect ?? '-');
  const deviceSha1 = SHA1.test(expect) ? expect : null;
  if (deviceSha1 !== dc.lastSha1) throw new HttpError(409, 'The card changed since it was read');
  const emu = await prisma.emulator.findUniqueOrThrow({ where: { id: dc.emulatorId } });
  const prepared = await prepareCard(device, dc, emu, deviceSha1);
  if (!prepared) {
    res.status(204).end();
    return;
  }
  await recordOffer(device, dc, prepared);
  res.setHeader('X-Card-Sha1', prepared.sha1);
  res.type('application/octet-stream').send(prepared.file);
});

/**
 * The device swapped in the card it was sent (its sha1): the entries in it are synced from now on, so a game
 * saved on it before the next sync is the device's newer save, not a conflict.
 */
agentRouter.post('/card/ack', async (req, res) => {
  const device = await deviceFromToken(req);
  const dc = await findDeviceCard(device.id, relToRoot(device, b64(req.header('x-path-b64'))));
  if (!dc) throw new HttpError(404, 'Unknown card');
  const sent = dc.offerSha1 !== null && String(req.query.sha ?? '') === dc.offerSha1;
  if (sent) await commitOffer(dc, device.id);
  res.type('text/plain').send(sent ? 'synced\n' : 'unknown\n');
});

async function stateVersion(device: AgentDevice, id: number) {
  const v = await prisma.saveVersion.findUnique({ where: { id }, include: { save: true } });
  if (!v || v.save.userId !== device.userId || v.save.kind !== 'STATE') throw new HttpError(404, 'Version not found');
  return v;
}

// The emulator's screenshot of a savestate version ("tput" lines)
agentRouter.post('/thumb', express.raw({ limit: THUMB_MAX, type: '*/*' }), async (req, res) => {
  const device = await deviceFromToken(req);
  const v = await stateVersion(device, Number(req.query.v));
  if (!(await storeThumb(v.id, Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0)))) throw badRequest('Not an image');
  res.type('text/plain').send('stored\n');
});

// The screenshot of a savestate the device just received ("tget" lines)
agentRouter.get('/thumb', async (req, res) => {
  const device = await deviceFromToken(req);
  const v = await stateVersion(device, Number(req.query.v));
  if (!v.thumbPath) throw new HttpError(404, 'No screenshot');
  res.type('application/octet-stream').send((await readThumb(v.thumbPath)).buf);
});
