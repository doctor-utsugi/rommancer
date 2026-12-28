import { useEffect, useState } from 'react'
import { keepPreviousData, useQuery } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { Check, ImageOff, Loader2 } from 'lucide-react'
import { toast } from 'sonner'
import { authUrl, get, post, type Paged } from '@/lib/api'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { GameHover } from '@/components/game-preview'
import { SystemSelect, errMsg } from '@/components/common'

interface Found {
  id: number
  title: string
  system: { name: string }
  releaseYear: number | null
  cover: string | null
}

const PAGE = 50

/** Single games into the list: search, add with a click, and on to the next one. INLIST: ids of the games it has */
export function AddGamesDialog({ listId, listName, inList, onClose }: { listId: number; listName: string; inList: Set<number>; onClose(added: number): void }) {
  const { t } = useTranslation()
  const [text, setText] = useState('')
  const [q, setQ] = useState('')
  const [systemId, setSystemId] = useState('')
  const [added, setAdded] = useState<Set<number>>(new Set())
  const [busy, setBusy] = useState<Set<number>>(new Set())
  useEffect(() => {
    const timer = setTimeout(() => setQ(text.trim()), 300)
    return () => clearTimeout(timer)
  }, [text])
  // Only what the server has: lists take nothing else
  const query = new URLSearchParams({ page: '1', pageSize: String(PAGE), status: 'owned' })
  if (systemId) query.set('systemId', systemId)
  if (q) query.set('q', q)
  const { data, isError, error } = useQuery({
    queryKey: ['games', query.toString()],
    queryFn: () => get<Paged<Found>>(`/games?${query}`),
    placeholderData: keepPreviousData,
  })
  const add = async (id: number) => {
    setBusy((s) => new Set(s).add(id))
    try {
      await post(`/lists/${listId}/items`, { gameId: id })
      setAdded((s) => new Set(s).add(id))
    } catch (e) {
      toast.error(errMsg(e))
    } finally {
      setBusy((s) => new Set([...s].filter((x) => x !== id)))
    }
  }
  const close = () => !busy.size && onClose(added.size)
  return (
    <Dialog open onOpenChange={(o) => !o && close()}>
      <DialogContent className="sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>{t('more.addGames.title', { name: listName })}</DialogTitle>
        </DialogHeader>
        <div className="flex flex-col gap-2 sm:flex-row">
          <Input autoFocus type="search" className="sm:flex-1" value={text} onChange={(e) => setText(e.target.value)} placeholder={t('more.addGames.search')} aria-label={t('more.addGames.search')} />
          <SystemSelect value={systemId} onChange={setSystemId} />
        </div>
        <div className="h-[50vh] overflow-y-auto">
          {!data ? (
            <p className="py-6 text-center text-sm text-muted-foreground">{isError ? errMsg(error) : t('common.loading')}</p>
          ) : !data.items.length ? (
            <p className="py-6 text-center text-sm text-muted-foreground">{t('more.addGames.none')}</p>
          ) : (
            <ul className="divide-y">
              {data.items.map((g) => (
                <li key={g.id} className="flex items-center gap-3 py-2 pr-2 text-sm">
                  <span className="flex h-12 w-9 shrink-0 items-center justify-center overflow-hidden rounded bg-muted">
                    {g.cover ? <img src={authUrl(g.cover)} alt="" className="h-full w-full object-cover" loading="lazy" /> : <ImageOff className="size-4 text-muted-foreground" />}
                  </span>
                  <span className="min-w-0 flex-1">
                    <GameHover gameId={g.id} render={<span className="block truncate font-medium" title={g.cover ? undefined : g.title} />}>
                      {g.title}
                    </GameHover>
                    <span className="block truncate text-xs text-muted-foreground">
                      {g.system.name}
                      {g.releaseYear ? ` · ${g.releaseYear}` : ''}
                    </span>
                  </span>
                  {inList.has(g.id) || added.has(g.id) ? (
                    <span className="flex shrink-0 items-center gap-1.5 text-[13px] font-medium text-green-700 dark:text-green-500">
                      <Check className="size-4" aria-hidden />
                      {t('more.addGames.inList')}
                    </span>
                  ) : (
                    <Button variant="outline" size="sm" disabled={busy.has(g.id)} onClick={() => void add(g.id)} aria-label={t('more.addGames.addOne', { title: g.title })}>
                      {busy.has(g.id) && <Loader2 className="size-4 animate-spin" />}
                      {t('more.addGames.add')}
                    </Button>
                  )}
                </li>
              ))}
            </ul>
          )}
          {data && data.total > data.items.length && <p className="py-3 text-center text-xs text-muted-foreground">{t('more.addGames.first', { shown: data.items.length, total: data.total })}</p>}
        </div>
        <DialogFooter cancel={false} className="items-center sm:justify-between">
          <span className="text-sm text-muted-foreground" role="status">
            {added.size > 0 && t('more.addGames.added', { n: added.size })}
          </span>
          <Button onClick={close} disabled={busy.size > 0}>
            {t('more.addGames.done')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
