import { toast } from 'sonner'
import { authUrl, get } from '@/lib/api'
import { errMsg } from '@/components/common'

/** Systems whose saves the browser emulator plays (the server has the same lists, backend/src/lib/websystems.ts) */
export const WEB_SAVE_SYSTEMS = ['nes', 'fds', 'snes', 'gb', 'gbc', 'gba', 'md', 'sms', 'gg', 'sega32x', 'pcengine', 'ngp', 'ngpc', 'wswan', 'wswanc', 'lynx', 'a7800', 'atari2600', 'virtualboy', 'colecovision']
const GAMES_TOO = ['n64', 'nds', 'fbneo', 'supergrafx', 'sg1000', 'pico', 'atari5200', 'jaguar', 'c64', 'c20', 'cplus4', 'zxspectrum', 'msx1', 'msx2']
// Hundreds of megabytes in memory: not for phones and tablets
const BIG = ['psx', 'psp', 'saturn']
const mobile = () => window.matchMedia('(pointer: coarse)').matches

/** Whether games of the system can be tried in this browser */
export const playsSystem = (slug: string) => WEB_SAVE_SYSTEMS.includes(slug) || GAMES_TOO.includes(slug) || (BIG.includes(slug) && !mobile())

/** Whether the server has the rom in a way an emulator takes: one file, the tracks of one CHD or an arcade set's own zip */
export function playsRom(slug: string, rom: { name: string; parts: { files: { relativePath: string }[] }[] }) {
  if (!playsSystem(slug)) return false
  if (slug === 'fbneo') return rom.parts.some((p) => p.files.some((f) => f.relativePath.endsWith(`/${rom.name}.zip`)))
  const paths = rom.parts.map((p) => p.files[0]?.relativePath)
  if (!paths[0]) return false
  return paths.length === 1 || (/\.chd$/i.test(paths[0]) && paths.every((x) => x === paths[0]))
}

/**
 * Opens the browser emulator in a new tab with what the server's play endpoint (PATH) says: the system, the rom and,
 * for a save, its file, with their download links in the page's address fragment. Nothing played there is kept. The
 * tab opens at once (a tab opened after waiting for the server would be blocked as a popup)
 */
export async function openPlayer(path: string, t: (k: string) => string) {
  const tab = window.open('about:blank', '_blank')
  try {
    const p = await get<any>(path)
    const cfg = {
      ...p, romUrl: authUrl(p.romUrl), ...(p.fileUrl ? { fileUrl: authUrl(p.fileUrl) } : {}),
      ...(p.emulatorUrl ? { emulatorUrl: authUrl(p.emulatorUrl) } : {}),
      ...(p.extra ? { extra: p.extra.map((x: { name: string; url: string }) => ({ name: x.name, url: authUrl(x.url) })) } : {}),
    }
    const url = `/emulatorjs/play.html#${encodeURIComponent(JSON.stringify(cfg))}`
    if (tab) tab.location.href = url
    else window.open(url, '_blank')
  } catch (e) {
    tab?.close()
    toast.error(`${t('more.saves.playFailed')}: ${errMsg(e)}`)
  }
}
