import { Router } from 'express';
import { z } from 'zod';
import type { Prisma } from '@prisma/client';
import { prisma } from '../../lib/prisma.js';
import { badRequest, intParam, notFound } from '../../lib/http.js';
import fs from 'node:fs';
import path from 'node:path';
import multer from 'multer';
import { env } from '../../config/env.js';
import { hackLabel } from '../../lib/romname.js';
import { extractEntryStream } from '../../lib/tools.js';
import { me, requireAdmin, requirePerm } from '../auth/middleware.js';
import { matchHashes } from '../scanner/service.js';
import { addRomRule, mergeGameInto, resolveRomGroups } from '../grouping/service.js';
import { applyMeta } from '../scrape/meta.js';
import { addPatch, makePatch, materializeHack } from '../patches/service.js';
import { ownedGameIds, ownedRomIds, systemStats } from './service.js';
import { progressFor } from '../ra/progress.js';
import { WEB_SYSTEMS, webMsxFile } from '../../lib/websystems.js';
import { favoritesList, listGrew } from '../lists/service.js';
import { refreshChildren } from '../lists/routes.js';

export const collectionRouter = Router();
collectionRouter.use(requirePerm('collection.view'));

const patchUpload = multer({ dest: path.join(env.uploadsDir, 'incoming'), limits: { fileSize: 64 * 1024 * 1024 } });

const page = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(500).default(50),
});

collectionRouter.get('/systems', async (_req, res) => {
  res.json(await systemStats());
});

collectionRouter.get('/regions', async (_req, res) => {
  const rows = await prisma.$queryRaw<{ r: string }[]>`SELECT DISTINCT jt.r FROM Rom, JSON_TABLE(regions, '$[*]' COLUMNS (r VARCHAR(64) PATH '$')) jt ORDER BY jt.r`;
  res.json(rows.map((x) => x.r));
});

collectionRouter.get('/games', async (req, res) => {
  const q = z
    .object({
      systemId: z.coerce.number().int().optional(),
      q: z.string().optional(),
      status: z.enum(['all', 'owned', 'missing', 'hacks']).default('all'),
      region: z.string().optional(),
      ra: z.enum(['1', '0']).optional(),
      favorites: z.enum(['1']).optional(),
      workId: z.coerce.number().int().optional(),
      franchiseId: z.coerce.number().int().optional(),
      lowConfidence: z.enum(['1']).optional(),
      sort: z.enum(['title', 'id']).default('title'),
    })
    .extend(page.shape)
    .parse(req.query);
  const where: Prisma.GameWhereInput = {};
  if (q.systemId) where.systemId = q.systemId;
  // Every word, in any order: "pokemon card" finds "Pokemon Trading Card Game"
  const words = (q.q ?? '').trim().split(/\s+/).filter(Boolean).slice(0, 8);
  const titleWords: Prisma.GameWhereInput[] = words.map((w) => ({ title: { contains: w } }));
  if (q.workId) where.workId = q.workId;
  if (q.franchiseId) where.work = { franchiseId: q.franchiseId };
  if (q.lowConfidence) where.groupConfidence = 'low';
  const romWhere: Prisma.RomWhereInput = { isBios: false };
  if (q.region) romWhere.regions = { array_contains: q.region };
  if (q.ra === '1') romWhere.raGameId = { not: null };
  where.OR = [{ roms: { some: romWhere } }, ...(q.region || q.ra ? [] : [{ hacks: { some: {} } }])];
  if (q.status === 'owned' || q.status === 'missing') {
    const owned = [...(await ownedGameIds(q.systemId))];
    where.id = q.status === 'owned' ? { in: owned } : { notIn: owned };
  }
  if (q.status === 'hacks') where.hacks = { some: {} };
  const userId = me(req).id;
  where.AND = [...titleWords, ...(q.favorites ? [{ roms: { some: { favorites: { some: { userId } } } } }] : [])];
  const [total, games] = await Promise.all([
    prisma.game.count({ where }),
    prisma.game.findMany({
      where,
      orderBy: q.sort === 'title' ? { title: 'asc' } : { id: 'asc' },
      skip: (q.page - 1) * q.pageSize,
      take: q.pageSize,
      include: {
        system: { select: { slug: true, name: true } },
        roms: { select: { id: true, name: true, regions: true, flags: true, raGameId: true, favorites: { where: { userId }, select: { romId: true } } } },
        media: { where: { type: 'COVER' }, take: 1, select: { id: true, path: true } },
        work: { select: { id: true, title: true, franchise: { select: { id: true, name: true } } } },
        _count: { select: { hacks: true } },
      },
    }),
  ]);
  const allRomIds = games.flatMap((g) => g.roms.map((r) => r.id));
  const owned = await ownedRomIds({ romIds: allRomIds });
  const ownedAny = await ownedRomIds({ romIds: allRomIds, include: 'any' });
  const raIds = [...new Set(games.flatMap((g) => g.roms.flatMap((r) => (r.raGameId ? [r.raGameId] : []))))];
  const raGames = new Map((await prisma.raGame.findMany({ where: { id: { in: raIds } }, select: { id: true, numAchievements: true } })).map((r) => [r.id, r.numAchievements]));
  const progress = await progressFor(userId, raIds);
  res.json({
    total,
    page: q.page,
    pageSize: q.pageSize,
    items: games.map((g) => ({
      id: g.id,
      title: g.title,
      system: g.system,
      releaseYear: g.releaseYear,
      genre: g.genre,
      cover: g.media[0] ? `/api/v1/media/${g.media[0].id}` : null,
      romCount: g.roms.length,
      ownedCount: g.roms.filter((r) => owned.has(r.id)).length,
      unverifiedCount: g.roms.filter((r) => ownedAny.has(r.id) && !owned.has(r.id)).length,
      work: g.work,
      groupConfidence: g.groupConfidence,
      regions: [...new Set(g.roms.flatMap((r) => r.regions as string[]))],
      ra: g.roms.some((r) => r.raGameId),
      raGameId: g.roms.find((r) => r.raGameId)?.raGameId ?? null,
      raAchievements: Math.max(0, ...g.roms.map((r) => (r.raGameId ? (raGames.get(r.raGameId) ?? 0) : 0))),
      // The user's best progress among the game's roms
      raProgress: g.roms.map((r) => (r.raGameId ? progress.get(r.raGameId) : undefined)).filter((p) => !!p).sort((a, b) => b!.awarded - a!.awarded)[0] ?? null,
      favorite: g.roms.some((r) => r.favorites.length > 0),
      hackCount: g._count.hacks,
    })),
  });
});

// What the web shows while the mouse rests on a game: a picture of it being played, or the best there is
collectionRouter.get('/games/:id/preview', async (req, res) => {
  const g = await prisma.game.findUnique({
    where: { id: intParam(req) },
    select: {
      title: true, releaseYear: true, developer: true, publisher: true, genre: true,
      system: { select: { name: true } },
      media: { where: { type: { in: ['SCREENSHOT', 'TITLE', 'COVER'] } }, orderBy: { id: 'asc' }, select: { id: true, type: true } },
    },
  });
  if (!g) throw notFound();
  const pic = (['SCREENSHOT', 'TITLE', 'COVER'] as const).map((type) => g.media.find((m) => m.type === type)).find(Boolean);
  res.json({ title: g.title, system: g.system.name, year: g.releaseYear, company: g.developer ?? g.publisher, genre: g.genre, image: pic ? `/api/v1/media/${pic.id}` : null });
});

collectionRouter.get('/games/:id', async (req, res) => {
  const g = await prisma.game.findUnique({
    where: { id: intParam(req) },
    include: {
      system: true,
      roms: {
        orderBy: { name: 'asc' },
        include: {
          favorites: { where: { userId: me(req).id }, select: { romId: true } },
          datSource: { select: { type: true, name: true } },
          parts: { include: { files: { include: { romPath: { select: { id: true, label: true, path: true } } } } } },
        },
      },
      hacks: {
        include: {
          files: { include: { romPath: { select: { id: true, label: true } } } },
          baseRom: { select: { id: true, name: true, regions: true, revision: true } },
          patches: { select: { id: true, format: true, baseRomId: true, sourceUrl: true } },
        },
      },
      media: true,
      work: { include: { franchise: true, games: { select: { id: true, title: true, system: { select: { slug: true, name: true } } } } } },
    },
  });
  if (!g) throw notFound('Game');
  const romIds = g.roms.map((r) => r.id);
  const owned = await ownedRomIds({ romIds });
  const ownedAny = await ownedRomIds({ romIds, include: 'any' });
  const raGames = await prisma.raGame.findMany({ where: { id: { in: g.roms.map((r) => r.raGameId).filter((x): x is number => !!x) } } });
  const progress = await progressFor(me(req).id, raGames.map((x) => x.id));
  // The version is shown only if the game has several
  const revisions = new Set(g.roms.map((r) => r.revision ?? ''));
  const uploaders = new Map((await prisma.user.findMany({ where: { id: { in: g.roms.map((r) => r.createdById).filter((x): x is number => !!x) } }, select: { id: true, username: true } })).map((u) => [u.id, u.username]));
  res.json({
    ...g,
    showRevision: revisions.size > 1,
    favorite: g.roms.some((r) => r.favorites.length > 0),
    media: g.media.map((m) => ({ ...m, url: `/api/v1/media/${m.id}` })),
    work: g.work ? { ...g.work, games: g.work.games.filter((x) => x.id !== g.id) } : null,
    roms: g.roms.map((r) => ({
      ...r,
      owned: owned.has(r.id),
      unverified: r.datSource.type === 'USER' || (ownedAny.has(r.id) && !owned.has(r.id)),
      uploadedBy: r.createdById ? uploaders.get(r.createdById) ?? null : null,
      raGame: raGames.find((x) => x.id === r.raGameId) ?? null,
      raProgress: r.raGameId ? (progress.get(r.raGameId) ?? null) : null,
      favorite: r.favorites.length > 0,
      favorites: undefined,
    })),
    hacks: g.hacks.map((h) => ({
      ...h,
      label: hackLabel(h.baseRom, h),
      canGenerate: !h.files.length && h.patches.some((p) => p.baseRomId),
      canMakePatch: h.files.length > 0 && !!h.baseRomId && !h.patches.length && ownedAny.has(h.baseRomId),
    })),
  });
});

collectionRouter.get('/works/:id', async (req, res) => {
  const w = await prisma.work.findUnique({
    where: { id: intParam(req) },
    include: { franchise: true, games: { include: { system: { select: { slug: true, name: true } }, roms: { select: { id: true } }, media: { where: { type: 'COVER' }, take: 1, select: { id: true } } } } },
  });
  if (!w) throw notFound('Work');
  const owned = await ownedRomIds({ romIds: w.games.flatMap((g) => g.roms.map((r) => r.id)) });
  res.json({
    ...w,
    games: w.games.map((g) => ({ id: g.id, title: g.title, system: g.system, cover: g.media[0] ? `/api/v1/media/${g.media[0].id}` : null, owned: g.roms.some((r) => owned.has(r.id)) })),
  });
});

collectionRouter.get('/franchises', async (req, res) => {
  const q = z.object({ q: z.string().optional() }).parse(req.query);
  res.json(
    await prisma.franchise.findMany({
      where: q.q ? { name: { contains: q.q } } : {},
      orderBy: { name: 'asc' },
      take: 500,
      include: { _count: { select: { works: true } } },
    }),
  );
});

collectionRouter.get('/franchises/:id', async (req, res) => {
  const f = await prisma.franchise.findUnique({
    where: { id: intParam(req) },
    include: { works: { orderBy: { releaseYear: 'asc' }, include: { games: { select: { id: true, title: true, system: { select: { slug: true } }, roms: { select: { id: true } } } } } } },
  });
  if (!f) throw notFound('Franchise');
  const owned = await ownedRomIds({ romIds: f.works.flatMap((w) => w.games.flatMap((g) => g.roms.map((r) => r.id))) });
  res.json({
    ...f,
    works: f.works.map((w) => ({
      ...w,
      games: w.games.map((g) => ({ id: g.id, title: g.title, system: g.system, owned: g.roms.some((r) => owned.has(r.id)) })),
      // "Missing on some platform"
      missingPlatforms: w.games.filter((g) => !g.roms.some((r) => owned.has(r.id))).map((g) => g.system.slug),
    })),
  });
});

collectionRouter.patch('/games/:id', requireAdmin, async (req, res) => {
  const body = z
    .object({
      title: z.string().min(1).max(255).optional(),
      releaseYear: z.number().int().nullable().optional(),
      developer: z.string().max(128).nullable().optional(),
      publisher: z.string().max(128).nullable().optional(),
      genre: z.string().max(128).nullable().optional(),
      players: z.string().max(32).nullable().optional(),
      description: z.string().nullable().optional(),
    })
    .parse(req.body);
  const id = intParam(req);
  const { title, ...meta } = body;
  // Manual edit: maximum priority over any external source
  await applyMeta(id, 'manual', { ...meta, ...(title ? { title } : {}) } as Parameters<typeof applyMeta>[2]);
  // Clearing a field by hand is also a manual decision
  const cleared = Object.fromEntries(Object.entries(meta).filter(([, v]) => v === null));
  if (Object.keys(cleared).length) await prisma.game.update({ where: { id }, data: cleared });
  if (title) await prisma.game.update({ where: { id }, data: { title } });
  res.json(await prisma.game.findUniqueOrThrow({ where: { id } }));
});

// Merges a game into another (e.g. "Rockman" into "Mega Man")
/**
 * Removes a game (or one rom of it) from the collection: its files on the server, its list entries
 * and, for hand-uploaded roms, their records. Catalogue (DAT) records stay, now as not owned, since the
 * next DAT import would recreate them anyway. Saves are kept. Consoles keep what they already downloaded.
 */
collectionRouter.delete('/games/:id/collection', requireAdmin, async (req, res) => {
  const gameId = intParam(req);
  const romId = req.query.romId ? Number(req.query.romId) : null;
  const game = await prisma.game.findUnique({ where: { id: gameId }, include: { roms: { include: { datSource: true } }, hacks: { include: { datSource: true } } } });
  if (!game) throw notFound('Game');
  const roms = game.roms.filter((r) => !romId || r.id === romId);
  if (romId && !roms.length) throw notFound('Rom');
  const hackIds = romId ? [] : game.hacks.map((h) => h.id);
  const files = await prisma.romFile.findMany({
    where: { OR: [{ romPart: { romId: { in: roms.map((r) => r.id) } } }, ...(hackIds.length ? [{ romHackId: { in: hackIds } }] : [])] },
    include: { romPath: true },
  });
  let deletedFiles = 0;
  for (const f of files) {
    // An archive that also holds other roms stays on disk; only this record goes
    const shared = await prisma.romFile.count({ where: { romPathId: f.romPathId, relativePath: f.relativePath, id: { notIn: files.map((x) => x.id) } } });
    if (!shared && !f.romPath.readOnly) {
      await fs.promises.rm(path.join(f.romPath.path, f.relativePath), { force: true });
      deletedFiles++;
    }
  }
  await prisma.romFile.deleteMany({ where: { id: { in: files.map((f) => f.id) } } });
  await prisma.listItem.deleteMany({
    where: { OR: [...(romId ? [] : [{ gameId }]), { romId: { in: roms.map((r) => r.id) } }, ...(hackIds.length ? [{ hackId: { in: hackIds } }] : [])] },
  });
  const userRoms = roms.filter((r) => r.datSource.type === 'USER').map((r) => r.id);
  if (userRoms.length) await prisma.rom.deleteMany({ where: { id: { in: userRoms } } });
  // Romhacks that came from no hacks DAT were uploaded or identified from files: their records go too
  const localHacks = romId ? [] : game.hacks.filter((h) => !h.datSource || h.datSource.type === 'USER').map((h) => h.id);
  if (localHacks.length) await prisma.romHack.deleteMany({ where: { id: { in: localHacks } } });
  const gameGone = (await prisma.rom.count({ where: { gameId } })) === 0 && (await prisma.romHack.count({ where: { gameId } })) === 0;
  if (gameGone) await prisma.game.delete({ where: { id: gameId } });
  res.json({ deletedFiles, records: files.length, removedRoms: userRoms.length, removedHacks: localHacks.length, gameDeleted: gameGone });
});

collectionRouter.post('/games/:id/merge', requireAdmin, async (req, res) => {
  const { intoGameId } = z.object({ intoGameId: z.number().int() }).parse(req.body);
  const id = intParam(req);
  if (id === intoGameId) throw badRequest('Same game');
  const [from, into] = await Promise.all([prisma.game.findUniqueOrThrow({ where: { id } }), prisma.game.findUniqueOrThrow({ where: { id: intoGameId } })]);
  if (from.systemId !== into.systemId) throw badRequest('Different systems');
  // Permanent manual rule so the resolver does not split them again
  const a = await prisma.rom.findFirst({ where: { gameId: id }, orderBy: { id: 'asc' } });
  const b = await prisma.rom.findFirst({ where: { gameId: intoGameId }, orderBy: { id: 'asc' } });
  if (a && b) await addRomRule('same', [b.id, a.id], me(req).id);
  await mergeGameInto(id, intoGameId);
  res.status(204).end();
});

// Splits roms from a game: they are marked as a different game from the rest
collectionRouter.post('/games/:id/split', requireAdmin, async (req, res) => {
  const { romIds } = z.object({ romIds: z.array(z.number().int()).min(1) }).parse(req.body);
  const id = intParam(req);
  const game = await prisma.game.findUniqueOrThrow({ where: { id }, include: { roms: { select: { id: true } } } });
  const moving = game.roms.filter((r) => romIds.includes(r.id)).map((r) => r.id);
  const staying = game.roms.filter((r) => !romIds.includes(r.id)).map((r) => r.id);
  if (!moving.length || !staying.length) throw badRequest('Nothing to split');
  for (const m of moving) await addRomRule('different', [staying[0], m], me(req).id);
  for (let i = 1; i < moving.length; i++) await addRomRule('same', [moving[0], moving[i]], me(req).id);
  // Join evidence between both sides is voided by the rules
  res.json(await resolveRomGroups(game.systemId));
});

// Typeahead of roms by name (e.g. the base rom of a hack being uploaded)
collectionRouter.get('/rom-search', async (req, res) => {
  const { q, systemId } = z.object({ q: z.string().trim().min(2).max(100), systemId: z.coerce.number().int().optional() }).parse(req.query);
  const roms = await prisma.rom.findMany({
    where: { name: { contains: q }, isBios: false, ...(systemId ? { game: { systemId } } : {}) },
    select: { id: true, name: true },
    orderBy: { name: 'asc' },
    take: 25,
  });
  res.json(roms);
});

collectionRouter.get('/roms/:id', async (req, res) => {
  const r = await prisma.rom.findUnique({
    where: { id: intParam(req) },
    include: { game: { include: { system: true } }, parts: { include: { files: true } }, datSource: true },
  });
  if (!r) throw notFound('Rom');
  res.json({ ...r, owned: (await ownedRomIds({ romIds: [r.id] })).has(r.id) });
});

collectionRouter.get('/missing', async (req, res) => {
  const q = z
    .object({
      systemId: z.coerce.number().int(),
      region: z.string().optional(),
      excludeFlags: z.string().default('proto,beta,demo,sample,pirate,unlicensed,aftermarket'),
    })
    .extend(page.shape)
    .parse(req.query);
  const owned = [...(await ownedRomIds({ systemId: q.systemId }))];
  const exclude = q.excludeFlags.split(',').filter(Boolean);
  const all = await prisma.rom.findMany({
    where: {
      game: { systemId: q.systemId },
      isBios: false,
      id: { notIn: owned },
      ...(q.region ? { regions: { array_contains: q.region } } : {}),
    },
    select: { id: true, name: true, gameId: true, regions: true, flags: true, raGameId: true },
    orderBy: { name: 'asc' },
  });
  const filtered = all.filter((r) => !(r.flags as string[]).some((f) => exclude.includes(f)));
  res.json({
    total: filtered.length,
    page: q.page,
    pageSize: q.pageSize,
    items: filtered.slice((q.page - 1) * q.pageSize, q.page * q.pageSize),
  });
});

// Pre-check of a rom by hash (uploads)
collectionRouter.post('/roms/match', async (req, res) => {
  const h = z
    .object({
      sha1: z.string().length(40).optional(),
      md5: z.string().length(32).optional(),
      crc32: z.string().length(8).default('00000000'),
      size: z.number().int().default(0),
      headerless: z.object({ sha1: z.string().length(40), md5: z.string().length(32).optional() }).optional(),
    })
    .parse(req.body);
  const m = await matchHashes({ ...h, sha1: h.sha1?.toLowerCase(), md5: h.md5?.toLowerCase(), headerless: h.headerless ? { sha1: h.headerless.sha1.toLowerCase(), md5: h.headerless.md5?.toLowerCase() ?? '' } : undefined });
  let raGameId: number | null = null;
  if (m.status === 'UNKNOWN' && h.md5) {
    const ra = await prisma.raHash.findFirst({ where: { hash: { in: [h.md5.toLowerCase(), h.headerless?.md5?.toLowerCase()].filter(Boolean) as string[] } } });
    raGameId = ra?.raGameId ?? null;
  }
  let rom = null;
  if (m.romPartId) {
    const part = await prisma.romPart.findUnique({ where: { id: m.romPartId }, include: { rom: { include: { game: { select: { id: true, title: true } } } } } });
    rom = part ? { id: part.rom.id, name: part.rom.name, partName: part.name, game: part.rom.game, owned: (await ownedRomIds({ romIds: [part.rom.id] })).has(part.rom.id) } : null;
  }
  res.json({ ...m, rom, raGameId, accepted: m.status !== 'UNKNOWN' || raGameId != null });
});

collectionRouter.get('/files', async (req, res) => {
  const q = z
    .object({
      romPathId: z.coerce.number().int().optional(),
      systemId: z.coerce.number().int().optional(),
      status: z.enum(['MATCHED', 'HACK', 'UNVERIFIED', 'UNKNOWN']).optional(),
      q: z.string().optional(),
    })
    .extend(page.shape)
    .parse(req.query);
  const where: Prisma.RomFileWhereInput = {
    ...(q.romPathId ? { romPathId: q.romPathId } : {}),
    ...(q.systemId ? { systemId: q.systemId } : {}),
    ...(q.status ? { status: q.status } : {}),
    ...(q.q ? { relativePath: { contains: q.q } } : {}),
  };
  const [total, items] = await Promise.all([
    prisma.romFile.count({ where }),
    prisma.romFile.findMany({
      where,
      orderBy: { relativePath: 'asc' },
      skip: (q.page - 1) * q.pageSize,
      take: q.pageSize,
      include: {
        romPath: { select: { id: true, label: true } },
        romPart: { select: { name: true, rom: { select: { id: true, name: true, gameId: true } } } },
        romHack: { select: { id: true, title: true, gameId: true } },
      },
    }),
  ]);
  const uploaders = new Map((await prisma.user.findMany({ where: { id: { in: items.map((i) => i.uploadedById).filter((x): x is number => !!x) } }, select: { id: true, username: true } })).map((u) => [u.id, u.username]));
  res.json({ total, page: q.page, pageSize: q.pageSize, items: items.map((i) => ({ ...i, uploadedBy: i.uploadedById ? uploaders.get(i.uploadedById) ?? null : null })) });
});

// Manual association of an unknown file to a rom: stays unverified
collectionRouter.post('/files/:id/link-rom', requireAdmin, async (req, res) => {
  const { romId } = z.object({ romId: z.number().int() }).parse(req.body);
  const f = await prisma.romFile.findUniqueOrThrow({ where: { id: intParam(req) } });
  const rom = await prisma.rom.findUniqueOrThrow({ where: { id: romId }, include: { parts: { take: 1 }, game: true } });
  if (!rom.parts[0]) throw badRequest('Rom without parts');
  res.json(await prisma.romFile.update({ where: { id: f.id }, data: { status: 'UNVERIFIED', romPartId: rom.parts[0].id, systemId: rom.game.systemId } }));
});

// Manually registers an unknown file as a romhack/translation of a game
collectionRouter.post('/files/:id/link-hack', requireAdmin, async (req, res) => {
  const body = z
    .object({
      gameId: z.number().int(),
      type: z.enum(['HACK', 'TRANSLATION', 'IMPROVEMENT', 'OTHER']).default('HACK'),
      title: z.string().max(255).optional(),
      author: z.string().max(255).optional(),
      version: z.string().max(64).optional(),
      language: z.string().max(32).optional(),
      sourceUrl: z.string().max(512).optional(),
    })
    .parse(req.body);
  const f = await prisma.romFile.findUniqueOrThrow({ where: { id: intParam(req) } });
  const game = await prisma.game.findUniqueOrThrow({ where: { id: body.gameId } });
  const hack = await prisma.romHack.create({
    data: {
      gameId: game.id,
      type: body.type,
      title: body.title ?? (f.archiveEntry ?? f.relativePath).split('/').pop()!.replace(/\.[^.]+$/, ''),
      author: body.author,
      version: body.version,
      language: body.language,
      sourceUrl: body.sourceUrl,
      baseEvidence: 'manual',
      size: f.size,
      crc32: f.crc32,
      md5: f.md5,
      sha1: f.sha1,
    },
  });
  await prisma.romFile.updateMany({ where: { sha1: f.sha1, status: 'UNKNOWN' }, data: { status: 'HACK', romHackId: hack.id, systemId: game.systemId } });
  res.status(201).json(hack);
});

collectionRouter.get('/hacks', async (req, res) => {
  const q = z.object({ systemId: z.coerce.number().int().optional(), q: z.string().optional() }).extend(page.shape).parse(req.query);
  const where: Prisma.RomHackWhereInput = {
    ...(q.systemId ? { game: { systemId: q.systemId } } : {}),
    ...(q.q ? { title: { contains: q.q } } : {}),
  };
  const [total, items] = await Promise.all([
    prisma.romHack.count({ where }),
    prisma.romHack.findMany({
      where,
      orderBy: { title: 'asc' },
      skip: (q.page - 1) * q.pageSize,
      take: q.pageSize,
      include: {
        game: { select: { id: true, title: true, system: { select: { slug: true } } } },
        baseRom: { select: { id: true, name: true } },
        _count: { select: { files: true, patches: true } },
      },
    }),
  ]);
  res.json({ total, page: q.page, pageSize: q.pageSize, items: items.map((h) => ({ ...h, label: hackLabel(h.baseRom, h) })) });
});

collectionRouter.post('/hacks', requireAdmin, async (req, res) => {
  const body = z
    .object({
      gameId: z.number().int(),
      baseRomId: z.number().int().optional(),
      type: z.enum(['HACK', 'TRANSLATION', 'IMPROVEMENT', 'OTHER']).default('HACK'),
      title: z.string().min(1).max(255),
      hackName: z.string().max(255).optional(),
      author: z.string().max(255).optional(),
      version: z.string().max(64).optional(),
      language: z.string().max(32).optional(),
      description: z.string().optional(),
      sourceUrl: z.string().max(512).optional(),
      sha1: z.string().length(40).optional(),
      md5: z.string().length(32).optional(),
      crc32: z.string().length(8).optional(),
      size: z.number().int().optional(),
    })
    .parse(req.body);
  const hack = await prisma.romHack.create({ data: { ...body, baseEvidence: 'manual', size: body.size != null ? BigInt(body.size) : null } });
  res.status(201).json(hack);
});

collectionRouter.delete('/hacks/:id', requireAdmin, async (req, res) => {
  await prisma.romHack.delete({ where: { id: intParam(req) } });
  res.status(204).end();
});

// Manual edit of a romhack's tags
collectionRouter.patch('/hacks/:id', requireAdmin, async (req, res) => {
  const body = z
    .object({
      type: z.enum(['HACK', 'TRANSLATION', 'IMPROVEMENT', 'OTHER']).optional(),
      title: z.string().min(1).max(255).optional(),
      hackName: z.string().max(255).nullable().optional(),
      author: z.string().max(255).nullable().optional(),
      version: z.string().max(64).nullable().optional(),
      language: z.string().max(32).nullable().optional(),
      baseRomId: z.number().int().nullable().optional(),
      sourceUrl: z.string().max(512).nullable().optional(),
    })
    .parse(req.body);
  res.json(await prisma.romHack.update({ where: { id: intParam(req) }, data: { ...body, ...(body.baseRomId !== undefined ? { baseEvidence: 'manual' } : {}) } }));
});

// Romhack patch (IPS/BPS/UPS), uploaded by the admin
collectionRouter.post('/hacks/:id/patches', requireAdmin, patchUpload.single('file'), async (req, res) => {
  if (!req.file) throw badRequest('Missing file');
  try {
    const body = z.object({ baseRomId: z.coerce.number().int().optional(), sourceUrl: z.string().max(512).optional() }).parse(req.body ?? {});
    const patch = await fs.promises.readFile(req.file.path);
    res.status(201).json(await addPatch(intParam(req), patch, { ...body, userId: me(req).id }));
  } finally {
    await fs.promises.rm(req.file.path, { force: true });
  }
});

// BPS patch generated from the romhack held and its base rom
collectionRouter.post('/hacks/:id/make-patch', requireAdmin, async (req, res) => {
  res.status(201).json(await makePatch(intParam(req), me(req).id));
});

collectionRouter.delete('/patches/:id', requireAdmin, async (req, res) => {
  const p = await prisma.romPatch.delete({ where: { id: intParam(req) } });
  await fs.promises.rm(path.join(env.patchesDir, p.path), { force: true });
  res.status(204).end();
});

export async function sendRomFile(res: import('express').Response, f: { relativePath: string; archiveEntry: string | null; romPath: { path: string } }, name: string) {
  const abs = path.join(f.romPath.path, f.relativePath);
  // A disc in a CHD goes as the CHD: its tracks are no files of their own
  const chd = /\.chd$/i.test(f.relativePath);
  res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(chd ? path.basename(f.relativePath) : name)}`);
  if (f.archiveEntry && !chd) extractEntryStream(abs, f.archiveEntry).pipe(res);
  else res.sendFile(abs);
}

// Romhack download: if only patch and base exist, it is generated at its final destination
collectionRouter.get('/hacks/:id/download', requirePerm('roms.download'), async (req, res) => {
  const f = await materializeHack(intParam(req), me(req).id);
  if (!f) throw notFound('Hack file');
  await sendRomFile(res, f, path.basename(f.archiveEntry ?? f.relativePath));
});

// Download of a single-file rom
collectionRouter.get('/roms/:id/download', requirePerm('roms.download'), async (req, res) => {
  const part = await prisma.romPart.findFirst({ where: { romId: intParam(req) }, include: { files: { where: { status: { in: ['MATCHED', 'UNVERIFIED'] } }, include: { romPath: true } } } });
  const f = part?.files[0];
  if (!part || !f) throw notFound('Rom file');
  await sendRomFile(res, f, part.name);
});

// Trying a game in the browser emulator, with no save: the EmulatorJS system and the file to load (see play.js)
const playFile = { status: { in: ['MATCHED' as const, 'UNVERIFIED' as const] } };
// Browsers cannot hold a bigger file in memory
const PLAY_MAX = 2_000_000_000;
/** What the page needs to try a rom; null when the server has no file of it that an emulator takes whole */
async function romPlay(romId: number) {
  const rom = await prisma.rom.findUnique({ where: { id: romId }, include: { game: { include: { system: true } }, parts: { include: { files: { where: playFile, take: 1 } } } } });
  if (!rom) throw notFound('Rom');
  const slug = rom.game.system.slug;
  const system = WEB_SYSTEMS[slug];
  if (!system) throw badRequest(`${rom.game.system.name} cannot be played in the browser`);
  const base = { system, title: rom.game.title, kind: 'ROM' };
  if (slug === 'fbneo') {
    // The set's own zip, next to those it may take files from
    const zip = await arcadeZip(rom.name);
    if (!zip) return null;
    const extra: { name: string; url: string }[] = [];
    for (const set of new Set([rom.parentName, 'neogeo', 'pgm'])) if (set && set !== rom.name && (await arcadeZip(set))) extra.push({ name: `${set}.zip`, url: `/api/v1/arcade/${set}.zip` });
    return { ...base, romName: `${rom.name}.zip`, romUrl: `/api/v1/arcade/${rom.name}.zip`, size: Number(zip.fileSize ?? zip.size), extra };
  }
  const files = rom.parts.flatMap((p) => p.files);
  if (!files.length || files.length !== rom.parts.length) return null;
  const file = files[0];
  // Several parts only as the tracks of one CHD
  const chd = /\.chd$/i.test(file.relativePath);
  if (files.length > 1 && !(chd && files.every((f) => f.relativePath === file.relativePath && f.romPathId === file.romPathId))) return null;
  // Disc images by their own name: the extension says how they are compressed
  const name = chd || (!file.archiveEntry && /\.[cz]so$/i.test(file.relativePath)) ? path.posix.basename(file.relativePath) : rom.parts[0].name;
  const size = Number(chd ? (file.fileSize ?? file.size) : file.archiveEntry ? file.size : (file.fileSize ?? file.size));
  if (size > PLAY_MAX) throw badRequest('This game is too big for the browser');
  return { ...base, romName: name, romUrl: `/api/v1/roms/${rom.id}/download`, size, ...(await msxPlay(slug, name)) };
}
/** MSX games have an emulator of their own, fetched before the page opens so a failure is told in Rommancer */
async function msxPlay(slug: string, name: string) {
  if (WEB_SYSTEMS[slug] !== 'webmsx') return {};
  if (!/\.(rom|mx1|mx2)$/i.test(name)) throw badRequest('Only MSX cartridges can be played in the browser');
  await webMsxFile();
  return { machine: slug === 'msx2' ? 'MSX2' : 'MSX1', emulatorUrl: '/api/v1/emulators/webmsx.js' };
}
const arcadeZip = (set: string) => prisma.romFile.findFirst({ where: { relativePath: { endsWith: `/${set}.zip` }, romPart: { rom: { game: { system: { slug: 'fbneo' } } } } }, include: { romPath: true } });
collectionRouter.get('/arcade/:set.zip', requirePerm('roms.download'), async (req, res) => {
  const set = String(req.params.set);
  const f = /^[\w-]{1,64}$/.test(set) ? await arcadeZip(set) : null;
  if (!f) throw notFound('Arcade set');
  await sendRomFile(res, { ...f, archiveEntry: null }, `${set}.zip`);
});
collectionRouter.get('/emulators/webmsx.js', requirePerm('roms.download'), async (_req, res) => {
  const file = await webMsxFile();
  res.type('application/javascript').send(await fs.promises.readFile(file));
});
async function hackPlay(hackId: number) {
  const hack = await prisma.romHack.findUnique({ where: { id: hackId }, include: { game: { include: { system: true } } } });
  if (!hack) throw notFound('Hack');
  const system = WEB_SYSTEMS[hack.game.system.slug];
  if (!system) throw badRequest(`${hack.game.system.name} cannot be played in the browser`);
  const file = await prisma.romFile.findFirst({ where: { romHackId: hack.id }, select: { relativePath: true } });
  const name = file ? path.posix.basename(file.relativePath) : `${hack.title}.${hack.game.system.slug}`;
  return { system, title: hack.title, kind: 'ROM', romName: name, romUrl: `/api/v1/hacks/${hack.id}/download`, ...(await msxPlay(hack.game.system.slug, name)) };
}
collectionRouter.get('/roms/:id/play', requirePerm('roms.download'), async (req, res) => {
  const p = await romPlay(intParam(req));
  if (!p) throw notFound('Rom file');
  res.json(p);
});
collectionRouter.get('/hacks/:id/play', requirePerm('roms.download'), async (req, res) => res.json(await hackPlay(intParam(req))));
// A game: its first rom on the server (one the catalogue verified first), else a hack of it with a file
collectionRouter.get('/games/:id/play', requirePerm('roms.download'), async (req, res) => {
  const roms = await prisma.rom.findMany({ where: { gameId: intParam(req), parts: { some: { files: { some: playFile } } } }, select: { id: true }, orderBy: { id: 'asc' } });
  const owned = await ownedRomIds({ romIds: roms.map((r) => r.id) });
  for (const rom of roms.sort((a, b) => Number(owned.has(b.id)) - Number(owned.has(a.id)))) {
    const p = await romPlay(rom.id);
    if (p) return res.json(p);
  }
  const hack = await prisma.romHack.findFirst({ where: { gameId: intParam(req), files: { some: {} } }, select: { id: true } });
  if (!hack) throw notFound('Game file');
  res.json(await hackPlay(hack.id));
});

/** Favourite roms: per user, and a game with one shows as favourite */
collectionRouter.put('/roms/:id/favorite', async (req, res) => {
  const romId = intParam(req);
  if (!(await prisma.rom.findUnique({ where: { id: romId }, select: { id: true } }))) throw notFound('Rom');
  const userId = me(req).id;
  await prisma.romFavorite.upsert({ where: { userId_romId: { userId, romId } }, create: { userId, romId }, update: {} });
  // The favourites list follows, and so do its sublists
  const fav = await favoritesList(userId);
  const max = await prisma.listItem.aggregate({ where: { listId: fav.id }, _max: { position: true } });
  await prisma.listItem.createMany({ data: [{ listId: fav.id, romId, itemKey: `r${romId}`, position: (max._max.position ?? -1) + 1 }], skipDuplicates: true });
  await listGrew(fav.id);
  void refreshChildren(fav.id);
  res.status(204).end();
});

collectionRouter.delete('/roms/:id/favorite', async (req, res) => {
  const userId = me(req).id;
  await prisma.romFavorite.deleteMany({ where: { userId, romId: intParam(req) } });
  const fav = await favoritesList(userId);
  await prisma.listItem.deleteMany({ where: { listId: fav.id, romId: intParam(req) } });
  void refreshChildren(fav.id);
  res.status(204).end();
});
