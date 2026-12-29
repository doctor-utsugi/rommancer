/**
 * A game's title comes from one of its roms: the one of the first region in Administration > Server > title regions
 * (USA, World, Europe, Japan by default), so "Lufia - The Ruins of Lore" is not shown as "Chinmoku no Iseki". Titles
 * set by hand are kept, and so are games with no rom from a DAT (uploads).
 */
import { prisma } from '../../lib/prisma.js';
import { enqueue, registerJob } from '../../lib/jobs.js';
import { onServerSettingsChange, serverSetting } from '../../lib/settings.js';
import { parseRomName } from '../../lib/romname.js';

const APPLIED_KEY = 'titles.appliedRegions';
const UNWANTED = ['beta', 'proto', 'demo', 'sample', 'pirate', 'unl'];

export function titleRegions(): string[] {
  const list = serverSetting('titleRegions')
    .split(',')
    .map((r) => r.trim())
    .filter(Boolean);
  return list.length ? list : ['USA', 'World', 'Europe', 'Japan'];
}

type R = { name: string; description: string | null; regions: unknown; flags: unknown; parentName: string | null };

/** The rom a game is titled after: wanted region first, then a released one, then the DAT's parent */
function pick(roms: R[], order: string[]) {
  const rank = (r: R) => {
    const regs = (r.regions as string[]) ?? [];
    const at = Math.min(...regs.map((x) => (order.includes(x) ? order.indexOf(x) : order.length)), order.length);
    const unwanted = ((r.flags as string[]) ?? []).some((f) => UNWANTED.includes(String(f).toLowerCase())) ? 1 : 0;
    return [at, unwanted, r.parentName ? 1 : 0, r.name.length];
  };
  return [...roms].sort((a, b) => {
    const x = rank(a);
    const y = rank(b);
    for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return x[i] - y[i];
    return 0;
  })[0];
}

/** Retitles a system's games (or all); returns how many changed */
export async function retitleGames(systemId?: number) {
  const order = titleRegions();
  const systems = await prisma.system.findMany({ where: systemId ? { id: systemId } : {}, select: { id: true, mediaType: true } });
  let changed = 0;
  for (const system of systems) {
    const games = await prisma.game.findMany({
      where: { systemId: system.id },
      select: {
        id: true,
        title: true,
        metaSources: true,
        roms: {
          where: { isBios: false, datSource: { type: { notIn: ['USER', 'HACKS'] } } },
          select: { name: true, description: true, regions: true, flags: true, parentName: true },
        },
      },
    });
    for (const g of games) {
      if (!g.roms.length || (g.metaSources as Record<string, string> | null)?.title === 'manual') continue;
      const rom = pick(g.roms, order);
      // Arcade sets are named in their description; their names are short codes
      const title = parseRomName(system.mediaType === 'arcade' && rom.description ? rom.description : rom.name).title.slice(0, 255);
      if (!title || title === g.title) continue;
      await prisma.game.update({ where: { id: g.id }, data: { title } });
      changed++;
    }
  }
  return changed;
}

registerJob('retitle-games', async (ctx) => {
  const regions = titleRegions().join(',');
  const changed = await retitleGames();
  await prisma.setting.upsert({ where: { key: APPLIED_KEY }, create: { key: APPLIED_KEY, value: regions }, update: { value: regions } });
  ctx.log(`${changed} games retitled (${regions})`);
});

/** Retitles every game once the region order differs from the one applied last (first start, or a change) */
export async function ensureTitles() {
  const applied = await prisma.setting.findUnique({ where: { key: APPLIED_KEY } });
  if (applied?.value === titleRegions().join(',')) return;
  const queued = await prisma.job.findFirst({ where: { type: 'retitle-games', status: { in: ['PENDING', 'RUNNING'] } } });
  if (!queued) await enqueue('retitle-games', {});
}

onServerSettingsChange((changed) => {
  if (changed.includes('titleRegions')) void ensureTitles().catch((e) => console.error('titles', e));
});
