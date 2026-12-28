import { useEffect, useMemo, useState } from 'react'
import { Link, useLocation, useNavigate, useParams, useSearchParams } from 'react-router'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { Check, Download, ListPlus, Pause, Play, RefreshCw, Send, Terminal, X } from 'lucide-react'
import { toast } from 'sonner'
import { toastPulls } from '@/lib/pulls'
import { del, get, post, put, type Paged } from '@/lib/api'
import { useAuth } from '@/lib/auth'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Checkbox } from '@/components/ui/checkbox'
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Progress } from '@/components/ui/progress'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { Empty, NativeSelect, PageHeader, errMsg, formatBytes, formatDate } from '@/components/common'
import { DeviceArt } from '@/components/device-art'
import { DeviceConfigTab } from '@/components/device-config'
import { ListFormDialog } from '@/pages/lists'

interface InventoryItem {
  id: number
  path: string
  name: string
  system: string | null
  systemName: string | null
  gameId: number | null
  gameTitle: string | null
  baseGameId: number | null
  baseTitle: string | null
  onServer: boolean
  pullPending: boolean
  size: number
  folder: string | null
}

interface Summary {
  newGames: number
  newFiles: number
  newBytes: number
  waiting: number
  unidentified: number
  collection: { total: number; before: number; after: number }
  consoleSystems: { total: number; before: number; after: number }
}

interface PullProgress {
  active: boolean
  finishedAt: string | null
  total: number
  done: number
  failed: number
  open: number
  paused: number
  bytesTotal: number
  bytesDone: number
  current: { path: string; name: string; received: number; size: number; startedAt: number } | null
  online: boolean
  lastSeenAt: string | null
  viaSsh: boolean
  failures: { name: string; result: string | null }[]
}

// One console seen from the panel: what it has, what it keeps, what the server asked of it
export function DevicePage() {
  const { id } = useParams()
  const { t } = useTranslation()
  // The tab can be named in the address (?tab=lists), and a block of it (#prune) is scrolled to
  const [params, setParams] = useSearchParams()
  const tab = params.get('tab') ?? 'games'
  const { hash } = useLocation()
  const { can, user } = useAuth()
  const qc = useQueryClient()
  const device = useQuery({ queryKey: ['device', id], queryFn: () => get<any>(`/devices/${id}`) })
  const inventory = useQuery({
    queryKey: ['device-inventory', id],
    queryFn: () => get<{ allowPull: boolean; inventoryAt: string | null; romsDir: string; summary: Summary; items: InventoryItem[] }>(`/devices/${id}/inventory`),
    refetchInterval: 15_000,
  })
  const progress = useQuery({
    queryKey: ['device-pull-progress', id],
    queryFn: () => get<PullProgress>(`/devices/${id}/pull-progress`),
    refetchInterval: (q) => (q.state.data?.active ? 2_000 : 15_000),
  })
  const lists = useQuery({ queryKey: ['device-lists', id], queryFn: () => get<{ id: number; name: string; have: number; total: number }[]>(`/devices/${id}/lists-progress`) })
  const pulls = useQuery({ queryKey: ['device-pulls', id], queryFn: () => get<any[]>(`/devices/${id}/pulls`), refetchInterval: 10_000 })
  const [q, setQ] = useState('')
  const [system, setSystem] = useState('')
  const [show, setShow] = useState<'all' | 'new' | 'unidentified' | 'onServer'>('all')
  const [sending, setSending] = useState(false)
  const [listing, setListing] = useState(false)
  const [choosing, setChoosing] = useState(false)
  const [confirming, setConfirming] = useState<number[] | null>(null)
  const [copying, setCopying] = useState(false)

  const items = inventory.data?.items ?? []
  const systems = useMemo(() => [...new Map(items.filter((i) => i.system).map((i) => [i.system!, i.systemName ?? i.system!])).entries()], [items])
  const shown = items.filter(
    (i) =>
      (!system || i.system === system) &&
      (show === 'all' || (show === 'new' && i.gameId && !i.onServer) || (show === 'unidentified' && !i.gameId && !i.baseGameId && !i.onServer) || (show === 'onServer' && i.onServer)) &&
      (!q || `${i.name} ${i.gameTitle ?? ''} ${i.baseTitle ?? ''}`.toLowerCase().includes(q.toLowerCase())),
  )
  const allowPull = !!inventory.data?.allowPull && can('roms.upload')

  const act = async (fn: () => Promise<any>, ok?: (r: any) => string) => {
    try {
      const r = await fn()
      if (ok) toast.success(ok(r))
      void qc.invalidateQueries({ queryKey: ['device-inventory', id] })
      void qc.invalidateQueries({ queryKey: ['device-pulls', id] })
      void qc.invalidateQueries({ queryKey: ['device-lists', id] })
      void qc.invalidateQueries({ queryKey: ['device-pull-progress', id] })
    } catch (e) {
      toast.error(errMsg(e))
    }
  }
  // A change of the device's lists: removing one asks first, saying what it would delete from the console
  const saveLists = async (listIds: number[]) => {
    await put(`/devices/${id}/lists`, { listIds })
    void qc.invalidateQueries({ queryKey: ['device-lists', id] })
    void qc.invalidateQueries({ queryKey: ['device-prune', id] })
    void qc.invalidateQueries({ queryKey: ['device-sync-state', id] })
  }
  const changeLists = (listIds: number[]) => {
    if ((lists.data ?? []).some((l) => !listIds.includes(l.id))) setConfirming(listIds)
    else void act(() => saveLists(listIds))
  }
  const pull = (body: object) => act(() => post(`/devices/${id}/pull`, body), (r) => t('more.device.queued', { count: r.queued }))

  useEffect(() => {
    if (!hash) return
    const t = setTimeout(() => document.getElementById(hash.slice(1))?.scrollIntoView({ behavior: 'smooth', block: 'center' }), 300)
    return () => clearTimeout(t)
  }, [hash, tab, device.data])

  if (!device.data) return <p className="text-sm text-muted-foreground">{t('common.loading')}</p>
  const d = device.data
  return (
    <div className="space-y-6">
      <PageHeader title={d.name}>
        <Button size="sm" variant="outline" onClick={() => void act(() => post(`/devices/${id}/refresh`, {}), () => t('more.device.refreshAsked'))}>
          <RefreshCw className="size-4" />
          {t('more.device.refresh')}
        </Button>
        {can('roms.download') && (
          <Button size="sm" variant="outline" onClick={() => setSending(true)}>
            <Send className="size-4" />
            {t('more.device.send')}
          </Button>
        )}
        <Button size="sm" variant="outline" onClick={() => setListing(true)} disabled={!items.length}>
          <ListPlus className="size-4" />
          {t('more.device.listAll')}
        </Button>
        {user?.role === 'ADMIN' && d.sshHost && d.clientPath && (
          <Button size="sm" variant="outline" onClick={() => void act(() => post(`/devices/${id}/ssh-sync`, {}), () => t('more.device.sshAsked'))}>
            <Terminal className="size-4" />
            {t('more.device.sshSync')}
          </Button>
        )}
      </PageHeader>
      <div className="flex items-center gap-3">
        <DeviceArt consoleName={d.console?.name} firmwareSlug={d.firmware?.slug} formFactor={d.console?.formFactor} className="h-12 w-[4.5rem]" />
      <p className="text-sm text-muted-foreground">
        {d.console?.name} · {d.firmware?.name} · {t('more.device.games', { count: items.length })} · {t('more.devices.lastSeen')}: {formatDate(d.lastSeenAt)}
        {d.clientVersion && ` · ${t('more.device.client')} ${d.clientVersion}${d.clientUpdatedAt ? ` (${t('more.device.clientSince', { date: formatDate(d.clientUpdatedAt) })})` : ''}`}
        {d.offline && ` · ${t('more.offline.help')}`}
        {inventory.data?.inventoryAt && ` · ${t('more.device.inventoryAt')}: ${formatDate(inventory.data.inventoryAt)}`}
      </p>
      </div>
      <SyncState deviceId={id!} />
      {/* A list received empty: most often the roms are in another folder (an SD card) the client did not look in */}
      {inventory.data?.inventoryAt && !inventory.data.items.length && (
        <p className="rounded-lg border border-amber-500/40 bg-amber-500/10 p-3 text-sm">{t('more.device.noRoms', { dir: inventory.data.romsDir })}</p>
      )}
      {d.sshHost && (
        <p className="text-sm text-muted-foreground">
          {t('more.device.ssh', { address: `${d.sshUser ?? 'root'}@${d.sshHost}:${d.sshPort ?? 22}` })} · {t('more.device.sshAt')}: {formatDate(d.sshAt)}
          {d.sshError && <span className="text-destructive"> · {d.sshError}</span>}
        </p>
      )}
      {!inventory.data?.allowPull && <p className="text-sm text-muted-foreground">{t('more.device.pullDisabled')}</p>}
      {inventory.data?.summary && (
        <CollectionHero
          summary={inventory.data.summary}
          progress={progress.data}
          canPull={allowPull}
          onCopy={() => setCopying(true)}
          onCancel={() => {
            if (confirm(t('more.hero.cancelConfirm'))) void act(() => del(`/devices/${id}/pulls`), (r) => t('more.hero.cancelled', { count: r.cancelled }))
          }}
          onPause={() => void act(() => post(`/devices/${id}/pulls/pause`, {}))}
          onResume={() => void act(() => post(`/devices/${id}/pulls/resume`, {}))}
        />
      )}
      {copying && inventory.data?.summary && (
        <CopyDialog
          deviceId={id!}
          items={items}
          admin={user?.role === 'ADMIN'}
          onClose={() => setCopying(false)}
          onCopy={(systems, unidentified, hacks) => {
            setCopying(false)
            void pull({ systems, unidentifiedSystems: unidentified, hackSystems: hacks })
          }}
        />
      )}

      <Tabs value={tab} onValueChange={(v) => setParams((p) => { p.set('tab', String(v)); return p }, { replace: true })}>
        <TabsList>
          <TabsTrigger value="games">{t('more.device.tabGames', { count: items.length })}</TabsTrigger>
          <TabsTrigger value="lists">{t('more.device.tabLists', { count: lists.data?.length ?? 0 })}</TabsTrigger>
          <TabsTrigger value="pulls">{t('more.device.tabPulls', { count: pulls.data?.filter((p) => p.status === 'pending').length ?? 0 })}</TabsTrigger>
          <TabsTrigger value="config">{t('more.device.tabConfig')}</TabsTrigger>
        </TabsList>

        <TabsContent value="games">
          <div className="mb-3 flex flex-wrap items-center gap-2">
            <Input className="w-64" value={q} onChange={(e) => setQ(e.target.value)} placeholder={t('common.search')} />
            <NativeSelect value={system} onChange={(e) => setSystem(e.target.value)}>
              <option value="">{t('games.anySystem')}</option>
              {systems.map(([slug, name]) => (
                <option key={slug} value={slug}>
                  {name}
                </option>
              ))}
            </NativeSelect>
            <NativeSelect value={show} onChange={(e) => setShow(e.target.value as typeof show)}>
              <option value="all">{t('more.hero.showAll')}</option>
              <option value="new">{t('more.hero.showNew')}</option>
              <option value="unidentified">{t('more.hero.showUnidentified')}</option>
              <option value="onServer">{t('more.hero.showOnServer')}</option>
            </NativeSelect>
            {allowPull && system && (
              <Button size="sm" variant="outline" onClick={() => void pull({ system })}>
                <Download className="size-4" />
                {t('more.device.pullSystem')}
              </Button>
            )}
          </div>
          {!shown.length ? (
            <Empty>{inventory.data?.inventoryAt ? undefined : t('more.device.noInventory')}</Empty>
          ) : (
            <Table className="table-fixed">
              <TableHeader>
                <TableRow>
                  <TableHead>{t('more.device.file')}</TableHead>
                  <TableHead className="w-40">{t('common.system')}</TableHead>
                  <TableHead className="w-32">{t('more.device.onServer')}</TableHead>
                  <TableHead className="w-32" />
                </TableRow>
              </TableHeader>
              <TableBody>
                {shown.slice(0, 1000).map((i) => (
                  <TableRow key={i.id}>
                    <TableCell>
                      <p className="truncate font-medium" title={i.path}>
                        {i.gameId ? (
                          <Link className="hover:underline" to={`/games/${i.gameId}`}>
                            {i.gameTitle ?? i.name}
                          </Link>
                        ) : (
                          i.name
                        )}
                      </p>
                      <p className="truncate text-xs text-muted-foreground" title={i.path}>
                        {i.name}
                      </p>
                      {i.baseGameId && (
                        <p className="truncate text-xs text-muted-foreground">
                          {t('more.device.hackOf')}{' '}
                          <Link className="hover:underline" to={`/games/${i.baseGameId}`}>
                            {i.baseTitle}
                          </Link>
                        </p>
                      )}
                    </TableCell>
                    <TableCell className="truncate">{i.systemName ?? <span className="text-muted-foreground">{i.folder ?? '-'}</span>}</TableCell>
                    <TableCell>{i.onServer ? <Check className="size-4 text-green-600" /> : <X className="size-4 text-muted-foreground" />}</TableCell>
                    <TableCell>
                      {i.pullPending ? (
                        <Badge variant="secondary">{t('more.device.pending')}</Badge>
                      ) : (
                        allowPull &&
                        !i.onServer && (
                          <Button size="sm" variant="outline" onClick={() => void pull({ paths: [i.path] })}>
                            {t('more.device.pull')}
                          </Button>
                        )
                      )}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
        </TabsContent>

        <TabsContent value="lists">
          {can('roms.download') && (
            <div className="mb-3 flex justify-end">
              <Button size="sm" variant="outline" onClick={() => setChoosing(true)}>
                <ListPlus /> {t('more.device.chooseLists')}
              </Button>
            </div>
          )}
          {!lists.data?.length ? (
            <Empty>{t('more.device.noLists')}</Empty>
          ) : (
            <div className="grid gap-3 md:grid-cols-2">
              {lists.data.map((l) => (
                <Card key={l.id}>
                  <CardHeader>
                    <CardTitle className="flex items-center justify-between gap-2 text-base">
                      <Link className="hover:underline" to={`/lists/${l.id}`}>
                        {l.name}
                      </Link>
                      {can('roms.download') && (
                        <Button
                          size="icon-sm"
                          variant="ghost"
                          title={t('more.device.removeList')}
                          aria-label={t('more.device.removeList')}
                          onClick={() => changeLists(lists.data!.filter((x) => x.id !== l.id).map((x) => x.id))}
                        >
                          <X />
                        </Button>
                      )}
                    </CardTitle>
                  </CardHeader>
                  <CardContent className="space-y-2 text-sm">
                    <Progress value={l.total ? (100 * l.have) / l.total : 0} />
                    <p className="text-muted-foreground">{t('more.device.listProgress', { have: l.have, total: l.total, pct: l.total ? Math.round((100 * l.have) / l.total) : 0 })}</p>
                    {l.have < l.total && <p className="text-amber-600">{t('more.device.listPending', { count: l.total - l.have })}</p>}
                  </CardContent>
                </Card>
              ))}
            </div>
          )}
          {d.connType === 'AGENT' && (
            <label className="mt-4 flex items-start gap-2 text-sm">
              <Checkbox
                checked={d.listCollections}
                disabled={!can('roms.download')}
                onCheckedChange={(c) => void act(() => put(`/devices/${id}/list-collections`, { on: !!c }).then(() => qc.invalidateQueries({ queryKey: ['device', id] })))}
              />
              <span>
                {t('more.device.listCollections')}
                <span className="block text-xs text-muted-foreground">{t('more.device.listCollectionsHelp')}</span>
              </span>
            </label>
          )}
          <ExcludedSystems deviceId={String(id)} canEdit={can('roms.download')} onChange={() => void qc.invalidateQueries({ queryKey: ['device-lists', id] })} />
          <DeviceSpace deviceId={String(id)} canEdit={can('roms.download')} />
          {d.connType === 'AGENT' && <DevicePrune deviceId={String(id)} canEdit={can('roms.download')} />}
        </TabsContent>

        <TabsContent value="config">
          <DeviceConfigTab deviceId={Number(id)} canEdit={can('roms.download')} />
        </TabsContent>

        <TabsContent value="pulls">
          {!pulls.data?.length ? (
            <Empty>{t('more.device.noPulls')}</Empty>
          ) : (
            <Table className="table-fixed">
              <TableHeader>
                <TableRow>
                  <TableHead>{t('more.device.file')}</TableHead>
                  <TableHead className="w-32">{t('common.status')}</TableHead>
                  <TableHead className="w-64">{t('more.device.result')}</TableHead>
                  <TableHead className="w-44">{t('common.date')}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {pulls.data.map((p) => (
                  <TableRow key={p.id}>
                    <TableCell className="truncate" title={p.path}>
                      {p.path.split('/').pop()}
                    </TableCell>
                    <TableCell>
                      <Badge variant={p.status === 'failed' ? 'destructive' : p.status === 'done' ? 'default' : 'secondary'}>{t(`more.device.status.${p.status}`)}</Badge>
                    </TableCell>
                    <TableCell className="truncate text-xs text-muted-foreground" title={p.result ?? ''}>
                      {p.result ?? ''}
                    </TableCell>
                    <TableCell className="text-xs text-muted-foreground">{formatDate(p.doneAt ?? p.createdAt)}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
        </TabsContent>
      </Tabs>
      {choosing && (
        <ChooseListsDialog
          current={(lists.data ?? []).map((l) => l.id)}
          onClose={() => setChoosing(false)}
          onSubmit={(ids) => {
            setChoosing(false)
            changeLists(ids)
          }}
        />
      )}
      {confirming && (
        <ConfirmListsDialog
          deviceId={String(id)}
          listIds={confirming}
          removed={(lists.data ?? []).filter((l) => !confirming.includes(l.id)).map((l) => l.name)}
          onClose={() => setConfirming(null)}
          onConfirm={async () => {
            await saveLists(confirming)
            setConfirming(null)
            toast.success(t('common.saved'))
          }}
        />
      )}
      {listing && <DeviceListDialog deviceId={Number(id)} name={d.name} onClose={() => setListing(false)} />}
      {sending && <SendDialog deviceId={Number(id)} onClose={() => setSending(false)} onSent={() => void qc.invalidateQueries({ queryKey: ['device-lists', id] })} />}
    </div>
  )
}

/** Pick games of the collection and send them straight to the device */
function SendDialog({ deviceId, onClose, onSent }: { deviceId: number; onClose(): void; onSent(): void }) {
  const { t } = useTranslation()
  const [q, setQ] = useState('')
  const [picked, setPicked] = useState<Map<number, string>>(new Map())
  const found = useQuery({
    queryKey: ['send-search', q],
    queryFn: () => get<Paged<{ id: number; title: string; system?: { name: string } }>>(`/games?status=owned&q=${encodeURIComponent(q)}&pageSize=30`),
    enabled: q.trim().length > 1,
  })
  const send = async () => {
    try {
      const r = await post(`/devices/${deviceId}/send`, { gameIds: [...picked.keys()] })
      toast.success(t('more.device.sent', { count: r.added }))
      onSent()
      onClose()
    } catch (e) {
      toast.error(errMsg(e))
    }
  }
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>{t('more.device.send')}</DialogTitle>
        </DialogHeader>
        <p className="text-sm text-muted-foreground">{t('more.device.sendHelp')}</p>
        <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder={t('more.device.searchOwned')} autoFocus />
        <div className="max-h-72 space-y-1 overflow-y-auto">
          {found.data?.items.map((g) => (
            <label key={g.id} className="flex items-center gap-2 text-sm">
              <Checkbox
                checked={picked.has(g.id)}
                onCheckedChange={(c) => {
                  const next = new Map(picked)
                  if (c) next.set(g.id, g.title)
                  else next.delete(g.id)
                  setPicked(next)
                }}
              />
              <span className="truncate">{g.title}</span>
              {g.system && <span className="shrink-0 text-xs text-muted-foreground">{g.system.name}</span>}
            </label>
          ))}
        </div>
        {picked.size > 0 && <p className="text-xs text-muted-foreground">{[...picked.values()].join(' · ')}</p>}
        <DialogFooter>
          <Button onClick={() => void send()} disabled={!picked.size}>
            {t('more.device.sendCount', { count: picked.size })}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

/** A new list of every game the console holds, whether or not the server has it: named for it, all editable first */
function DeviceListDialog({ deviceId, name, onClose }: { deviceId: number; name: string; onClose(): void }) {
  const { t } = useTranslation()
  const nav = useNavigate()
  const preview = useQuery({ queryKey: ['device-list-preview', deviceId], queryFn: () => get<{ items: number; unknown: number }>(`/lists/from-device/${deviceId}`) })
  const date = new Date().toLocaleDateString()
  return (
    <ListFormDialog
      title={t('more.device.listAll')}
      initial={{ name: t('more.device.listName', { name }), description: t('more.device.listDescription', { name, date }) }}
      saveLabel={preview.data ? t('more.device.listCreate', { count: preview.data.items }) : t('common.save')}
      save={async (form) => {
        const r = await post(`/lists/from-device/${deviceId}`, form)
        toast.success(t('more.device.listCreated', { count: r.added }))
        if (r.dropped > 0) toast.warning(t('more.device.listDropped', { count: r.dropped }))
        toastPulls(t, r.pulls)
        return r
      }}
      onClose={onClose}
      onSaved={(l) => nav(`/lists/${l.id}`)}
    >
      <p className="text-sm text-muted-foreground">
        {preview.data ? t('more.device.listHelp', { count: preview.data.items }) : t('common.loading')}
        {!!preview.data?.unknown && ` ${t('more.device.listUnknown', { count: preview.data.unknown })}`}
      </p>
    </ListFormDialog>
  )
}

const pct = (n: number, total: number) => (total ? (n / total) * 100 : 0)
// Small collections move in the hundredths: enough decimals for one game to show
const fmtPct = (v: number) => `${v < 1 ? v.toFixed(3) : v < 10 ? v.toFixed(2) : v.toFixed(1)} %`

/** What the console would add to the collection, and the copy of it while it runs */
function CollectionHero({
  summary,
  progress,
  canPull,
  onCopy,
  onCancel,
  onPause,
  onResume,
}: {
  summary: Summary
  progress?: PullProgress
  canPull: boolean
  onCopy: () => void
  onCancel: () => void
  onPause: () => void
  onResume: () => void
}) {
  const { t } = useTranslation()
  const running = !!progress?.active
  // The last copy's outcome stays until closed (or for half an hour, on the server side)
  const finishedKey = progress?.finishedAt ? `copy-seen-${progress.finishedAt}` : ''
  const [closedKey, setClosedKey] = useState('')
  const stored = (() => {
    try {
      return !!finishedKey && localStorage.getItem(finishedKey) === '1'
    } catch {
      return false
    }
  })()
  const closed = !!finishedKey && (closedKey === finishedKey || stored)
  const finished = !running && !!progress?.total && !closed
  const close = () => {
    try {
      localStorage.setItem(finishedKey, '1')
    } catch {
      /* private mode: closed for this view only */
    }
    setClosedKey(finishedKey)
  }
  if (!summary.newGames && !running && !finished) return null
  const c = summary.collection
  const s = summary.consoleSystems
  const left = summary.newFiles - summary.waiting
  return (
    <Card className="border-l-4 border-l-primary">
      <CardContent className="space-y-4 py-5">
        {summary.newGames > 0 && (
          <div className="flex flex-wrap items-center justify-between gap-4">
            <div className="space-y-1">
              <p className="text-lg font-semibold">{t('more.hero.title', { count: summary.newGames })}</p>
              <p className="text-sm text-muted-foreground">
                {t('more.hero.collection')}: <span className="font-medium text-foreground">{fmtPct(pct(c.before, c.total))}</span> →{' '}
                <span className="font-semibold text-primary">{fmtPct(pct(c.after, c.total))}</span>
                {s.total > 0 && (
                  <>
                    {' · '}
                    {t('more.hero.consoleSystems')}: {fmtPct(pct(s.before, s.total))} → <span className="font-semibold text-primary">{fmtPct(pct(s.after, s.total))}</span>
                  </>
                )}
              </p>
              <p className="text-xs text-muted-foreground">
                {t('more.hero.files', { count: summary.newFiles })}
                {summary.newBytes > 0 && ` · ${formatBytes(summary.newBytes)}`}
                {summary.unidentified > 0 && ` · ${t('more.hero.unidentified', { count: summary.unidentified })}`}
              </p>
            </div>
            {canPull && (
              <div className="flex flex-col items-end gap-1">
                {(left > 0 || summary.unidentified > 0) && (
                  <Button onClick={onCopy}>
                    <Download className="size-4" />
                    {t('more.hero.copy')}
                  </Button>
                )}
              </div>
            )}
          </div>
        )}
        {progress && (running || finished) && <CopyProgress p={progress} onCancel={onCancel} onPause={onPause} onResume={onResume} onClose={close} divided={summary.newGames > 0} />}
      </CardContent>
    </Card>
  )
}

interface PlacementDest {
  id: number
  label: string
  path: string
  online: boolean
  reason?: string
  systems: string[]
  general: boolean
  priority: number
  reservePercent: number
  free: number
  total: number
  files: number
  bytes: number
}

interface Placement {
  library: { path: string; free: number; total: number; files: number; bytes: number } | null
  destinations: PlacementDest[]
  unplaced: { files: number; bytes: number }
  noTarget: { files: number; bytes: number }
}

/** A disk as a bar: in use, what the copy would add, and what stays free */
function DiskBar({ free, total, add }: { free: number; total: number; add: number }) {
  const { t } = useTranslation()
  if (!total) return null
  const used = Math.max(0, total - free)
  const w = (n: number) => `${Math.min(100, (n / total) * 100)}%`
  return (
    <div className="space-y-1">
      <div className="flex h-2.5 overflow-hidden rounded-full bg-muted">
        <div className="bg-muted-foreground/50" style={{ width: w(used) }} />
        <div className="bg-primary" style={{ width: w(Math.min(add, free)) }} />
      </div>
      <p className="text-xs text-muted-foreground">
        {t('more.copyPick.diskLine', { used: formatBytes(used), total: formatBytes(total), left: formatBytes(Math.max(0, free - add)) })}
      </p>
    </div>
  )
}

const toggled = (set: Set<string>, key: string, on: boolean) => {
  const next = new Set(set)
  if (on) next.add(key)
  else next.delete(key)
  return next
}

/** One cell of the copy window: a platform's new or unidentified files, ticked to copy them */
function PickCell({ g, checked, onChange }: { g?: { files: number; bytes: number }; checked: boolean; onChange: (on: boolean) => void }) {
  const { t } = useTranslation()
  if (!g) return <span className="text-xs text-muted-foreground">—</span>
  return (
    <label className="flex items-center gap-1.5 whitespace-nowrap">
      <Checkbox checked={checked} onCheckedChange={(c) => onChange(!!c)} />
      <span className="text-xs tabular-nums">
        {t('more.hero.files', { count: g.files })} <span className="text-muted-foreground">· {formatBytes(g.bytes)}</span>
      </span>
    </label>
  )
}

/**
 * What to copy from the console: one line per system with new games (all ticked), plus the unidentified files
 * (not ticked). Below, every destination folder of the server with its disk and what the selection would bring
 * to it, by the same rules the copy follows; nothing is copied while something would not fit anywhere.
 */
function CopyDialog({ deviceId, items, admin, onClose, onCopy }: { deviceId: string; items: InventoryItem[]; admin: boolean; onClose: () => void; onCopy: (systems: string[], unidentified: string[], hacks: string[]) => void }) {
  const { t } = useTranslation()
  // Per system: the identified games the collection lacks, the hacks and translations of known games, and apart
  // the files no database knows ("" = no system)
  const kindOf = (i: InventoryItem) => (i.gameId ? 'new' : i.baseGameId ? 'hack' : 'rest')
  const groupsOf = (kind: 'new' | 'hack' | 'rest') => {
    const by = new Map<string, { slug: string; name: string; files: number; bytes: number }>()
    for (const i of items) {
      // Files of no system (ports, apps) cannot be stored on the server
      if (i.onServer || i.pullPending || kindOf(i) !== kind || !i.system) continue
      const slug = i.system ?? ''
      const g = by.get(slug) ?? { slug, name: i.systemName ?? (i.system || t('more.copyPick.noSystem')), files: 0, bytes: 0 }
      g.files++
      g.bytes += i.size
      by.set(slug, g)
    }
    return [...by.values()].sort((a, b) => a.name.localeCompare(b.name))
  }
  const groups = useMemo(() => groupsOf('new'), [items])
  const hackGroups = useMemo(() => groupsOf('hack'), [items])
  const rest = useMemo(() => groupsOf('rest'), [items])
  // One line per platform: its new games, its hacks and its unidentified files side by side
  const platforms = useMemo(() => {
    const by = new Map<string, { slug: string; name: string }>()
    for (const g of [...groups, ...hackGroups, ...rest]) if (!by.has(g.slug)) by.set(g.slug, { slug: g.slug, name: g.name })
    return [...by.values()].sort((a, b) => (a.slug === '' ? 1 : b.slug === '' ? -1 : a.name.localeCompare(b.name)))
  }, [groups, hackGroups, rest])
  const newOf = new Map(groups.map((g) => [g.slug, g]))
  const hackOf = new Map(hackGroups.map((g) => [g.slug, g]))
  const restOf = new Map(rest.map((g) => [g.slug, g]))
  const [picked, setPicked] = useState(() => new Set(groups.map((g) => g.slug)))
  const [pickedHacks, setPickedHacks] = useState(() => new Set(hackGroups.map((g) => g.slug)))
  const [pickedRest, setPickedRest] = useState(() => new Set<string>())
  // A platform's whole line: every column it has files in
  const rowAll = (pl: { slug: string }) =>
    (!newOf.has(pl.slug) || picked.has(pl.slug)) && (!hackOf.has(pl.slug) || pickedHacks.has(pl.slug)) && (!restOf.has(pl.slug) || pickedRest.has(pl.slug))
  const setRow = (slug: string, on: boolean) => {
    if (newOf.has(slug)) setPicked((p) => toggled(p, slug, on))
    if (hackOf.has(slug)) setPickedHacks((p) => toggled(p, slug, on))
    if (restOf.has(slug)) setPickedRest((p) => toggled(p, slug, on))
  }
  const chosen = [...groups.filter((g) => picked.has(g.slug)), ...hackGroups.filter((g) => pickedHacks.has(g.slug)), ...rest.filter((g) => pickedRest.has(g.slug))]
  const files = chosen.reduce((n, g) => n + g.files, 0)
  const bytes = chosen.reduce((n, g) => n + g.bytes, 0)
  const systems = [...picked].sort()
  const hacks = [...pickedHacks].sort()
  const unidentified = [...pickedRest].sort()
  const preview = useQuery({
    queryKey: ['pull-preview', deviceId, systems.join(','), hacks.join(','), unidentified.join(',')],
    queryFn: () => post<Placement>(`/devices/${deviceId}/pull-preview`, { systems, hackSystems: hacks, unidentifiedSystems: unidentified }),
    placeholderData: (prev) => prev,
  })
  const p = preview.data
  const blocked = !p || preview.isPlaceholderData || p.unplaced.files > 0 || p.noTarget.files > 0
  const all = groups.length > 0 && picked.size === groups.length
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-3xl">
        <DialogHeader>
          <DialogTitle>{t('more.copyPick.title')}</DialogTitle>
        </DialogHeader>
        <p className="text-sm text-muted-foreground">{t('more.copyPick.help')}</p>
        <div className="max-h-80 overflow-y-auto">
          <table className="w-full text-sm">
            <thead className="sticky top-0 bg-background text-xs text-muted-foreground">
              <tr className="border-b">
                <th className="py-1.5 text-left font-medium">
                  <label className="flex items-center gap-1.5">
                    <Checkbox checked={platforms.length > 0 && platforms.every(rowAll)} onCheckedChange={(c) => platforms.forEach((pl) => setRow(pl.slug, !!c))} />
                    {t('more.copyPick.platform')}
                  </label>
                </th>
                <th className="py-1.5 text-left font-medium">
                  <label className="flex items-center gap-1.5">
                    <Checkbox checked={all} disabled={!groups.length} onCheckedChange={(c) => setPicked(new Set(c ? groups.map((g) => g.slug) : []))} />
                    {t('more.copyPick.newCol')}
                  </label>
                </th>
                <th className="py-1.5 text-left font-medium">
                  <label className="flex items-center gap-1.5">
                    <Checkbox checked={hackGroups.length > 0 && pickedHacks.size === hackGroups.length} disabled={!hackGroups.length} onCheckedChange={(c) => setPickedHacks(new Set(c ? hackGroups.map((g) => g.slug) : []))} />
                    {t('more.copyPick.hacks')}
                  </label>
                </th>
                <th className="py-1.5 text-left font-medium">
                  <label className="flex items-center gap-1.5">
                    <Checkbox checked={rest.length > 0 && pickedRest.size === rest.length} disabled={!rest.length} onCheckedChange={(c) => setPickedRest(new Set(c ? rest.map((g) => g.slug) : []))} />
                    {t('more.copyPick.unidentified')}
                  </label>
                </th>
              </tr>
            </thead>
            <tbody>
              {platforms.map((pl) => (
                <tr key={pl.slug} className="border-b last:border-0">
                  <td className="py-1.5 pr-2">
                    <label className="flex items-center gap-1.5">
                      <Checkbox checked={rowAll(pl)} onCheckedChange={(c) => setRow(pl.slug, !!c)} />
                      {pl.name}
                    </label>
                  </td>
                  <td className="py-1.5 pr-2">
                    <PickCell g={newOf.get(pl.slug)} checked={picked.has(pl.slug)} onChange={(c) => setPicked(toggled(picked, pl.slug, c))} />
                  </td>
                  <td className="py-1.5 pr-2">
                    <PickCell g={hackOf.get(pl.slug)} checked={pickedHacks.has(pl.slug)} onChange={(c) => setPickedHacks(toggled(pickedHacks, pl.slug, c))} />
                  </td>
                  <td className="py-1.5">
                    <PickCell g={restOf.get(pl.slug)} checked={pickedRest.has(pl.slug)} onChange={(c) => setPickedRest(toggled(pickedRest, pl.slug, c))} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <div className="space-y-3 rounded-md border p-3">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <p className="text-sm font-medium">{t('more.copyPick.where')}</p>
            {admin && (
              <Link to="/admin/paths" className="text-xs text-primary underline-offset-2 hover:underline">
                {t('more.copyPick.manage')}
              </Link>
            )}
          </div>
          {!p && <p className="text-xs text-muted-foreground">{t('common.loading')}</p>}
          {p?.library && (
            <div className="space-y-1">
              <p className="text-sm">
                {t('more.copyPick.library')} <span className="text-xs text-muted-foreground">{p.library.path}</span>
              </p>
              <DiskBar free={p.library.free} total={p.library.total} add={p.library.bytes} />
            </div>
          )}
          {p?.destinations.map((d) => (
            <div key={d.id} className={`space-y-1 ${d.files ? '' : 'opacity-70'}`}>
              <div className="flex flex-wrap items-baseline justify-between gap-x-3">
                <p className="text-sm">
                  <span className="font-medium">{d.label}</span> <span className="text-xs text-muted-foreground">{d.path}</span>
                </p>
                <p className={`text-xs ${d.files ? 'font-medium text-primary' : 'text-muted-foreground'}`}>
                  {d.files ? t('more.copyPick.gets', { count: d.files, size: formatBytes(d.bytes) }) : t('more.copyPick.getsNothing')}
                </p>
              </div>
              <p className="text-xs text-muted-foreground">
                {d.general ? t('more.copyPick.general') : ''}
                {d.general && d.systems.length ? ' · ' : ''}
                {d.systems.length ? t('more.copyPick.forSystems', { list: d.systems.join(', ') }) : ''}
                {` · ${t('more.copyPick.reserve', { n: d.reservePercent })}`}
              </p>
              {d.online ? <DiskBar free={d.free} total={d.total} add={d.bytes} /> : <p className="text-xs text-destructive">{t('more.copyPick.offline', { reason: d.reason ?? '?' })}</p>}
            </div>
          ))}
          {p && p.unplaced.files > 0 && <p className="text-xs text-destructive">{t('more.copyPick.unplaced', { count: p.unplaced.files, size: formatBytes(p.unplaced.bytes) })}</p>}
          {p && p.noTarget.files > 0 && <p className="text-xs text-destructive">{t('more.copyPick.noTarget', { count: p.noTarget.files, size: formatBytes(p.noTarget.bytes) })}</p>}
        </div>
        <DialogFooter>
          <Button onClick={() => onCopy(systems, unidentified, hacks)} disabled={!files || blocked}>
            <Download className="size-4" />
            {t('more.copyPick.go', { count: files, size: formatBytes(bytes) })}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

function CopyProgress({
  p,
  onCancel,
  onPause,
  onResume,
  onClose,
  divided,
}: {
  p: PullProgress
  onCancel: () => void
  onPause: () => void
  onResume: () => void
  onClose: () => void
  divided: boolean
}) {
  const { t, i18n } = useTranslation()
  // Paused: nothing left on offer to the console (a file under way may still be finishing)
  const paused = p.paused > 0 && p.paused === p.open - (p.current ? 1 : 0)
  const files = p.done + p.failed
  const share = p.bytesTotal ? pct(p.bytesDone, p.bytesTotal) : pct(files, p.total)
  const cur = p.current
  if (!p.active)
    return (
      <div className={`flex items-center justify-between gap-2 text-sm ${divided ? 'border-t pt-4' : ''}`}>
        <span>
          <Check className="mr-1 inline size-4 text-green-600" />
          {t('more.hero.lastCopy', { when: formatAgo(p.finishedAt, i18n.language), done: p.done, total: p.total })}
          {p.failed > 0 && (
            <span className="text-destructive" title={p.failures.map((f) => `${f.name}: ${f.result ?? ''}`).join('\n')}>
              {' · '}
              {t('more.hero.failed', { count: p.failed })}
            </span>
          )}
        </span>
        <Button size="sm" variant="ghost" onClick={onClose} title={t('common.close')}>
          <X className="size-4" />
        </Button>
      </div>
    )
  return (
    <div className={`space-y-2 ${divided ? 'border-t pt-4' : ''}`}>
      <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
        <span className="font-medium">
          {paused ? t('more.hero.paused') : p.active ? t('more.hero.copying') : t('more.hero.copied')} · {t('more.hero.progressFiles', { done: files, total: p.total })}
          {p.bytesTotal > 0 && ` · ${formatBytes(p.bytesDone)} / ${formatBytes(p.bytesTotal)}`}
        </span>
        {p.active && (
          <div className="flex gap-1">
            {paused ? (
              <Button size="sm" onClick={onResume}>
                <Play className="size-4" />
                {t('more.hero.resume')}
              </Button>
            ) : (
              <Button size="sm" variant="outline" onClick={onPause}>
                <Pause className="size-4" />
                {t('more.hero.pause')}
              </Button>
            )}
            <Button size="sm" variant="ghost" onClick={onCancel}>
              {t('more.hero.cancel')}
            </Button>
          </div>
        )}
      </div>
      <Progress value={share} />
      {cur && (
        <div className="space-y-1">
          <p className="truncate text-xs text-muted-foreground" title={cur.path}>
            {t('more.hero.sending', { name: cur.name })} {cur.size > 0 && `· ${Math.floor(pct(cur.received, cur.size))} %`}
          </p>
          {cur.size > 0 && <Progress value={pct(cur.received, cur.size)} className="h-1" />}
        </div>
      )}
      {cur && paused && <p className="text-xs text-muted-foreground">{t('more.hero.pausing')}</p>}
      {p.active && !cur && !paused && (
        <p className="text-xs text-muted-foreground">
          {p.online ? t('more.hero.waitingConsole') : p.viaSsh ? t('more.hero.offlineSsh', { when: formatDate(p.lastSeenAt) }) : t('more.hero.offline', { when: formatDate(p.lastSeenAt) })}
        </p>
      )}
      {p.failed > 0 && (
        <p className="text-xs text-destructive" title={p.failures.map((f) => `${f.name}: ${f.result ?? ''}`).join('\n')}>
          {t('more.hero.failed', { count: p.failed })}
        </p>
      )}
    </div>
  )
}

/** "hace 12 min" style, for recent events */
function formatAgo(d: string | null, lang: string) {
  if (!d) return ''
  const min = Math.max(0, Math.round((Date.now() - new Date(d).getTime()) / 60_000))
  return new Intl.RelativeTimeFormat(lang, { numeric: 'auto' }).format(-min, 'minute')
}

interface ListSystems {
  newAuto: boolean
  systems: { slug: string; name: string; games: number; folder: string; copied: boolean; fresh: boolean }[]
}

/** Which systems of the device's lists are copied to it: a button with the count, and a dialog to choose */
function ExcludedSystems({ deviceId, canEdit, onChange }: { deviceId: string; canEdit: boolean; onChange: () => void }) {
  const { t } = useTranslation()
  const qc = useQueryClient()
  const data = useQuery({ queryKey: ['device-list-systems', deviceId], queryFn: () => get<ListSystems>(`/devices/${deviceId}/list-systems`) })
  const [open, setOpen] = useState(false)
  const [copied, setCopied] = useState<Set<string>>(new Set())
  const [newAuto, setNewAuto] = useState(true)
  const systems = data.data?.systems ?? []
  if (!systems.length) return null
  const fresh = systems.filter((s) => s.fresh).length
  const start = () => {
    setCopied(new Set(systems.filter((s) => s.copied).map((s) => s.slug)))
    setNewAuto(data.data!.newAuto)
    setOpen(true)
  }
  const save = async () => {
    try {
      await put(`/devices/${deviceId}/system-filter`, { newAuto, excluded: systems.filter((s) => !copied.has(s.slug)).map((s) => s.slug), known: systems.map((s) => s.slug) })
      void qc.invalidateQueries({ queryKey: ['device-list-systems', deviceId] })
      onChange()
      setOpen(false)
    } catch (e) {
      toast.error(errMsg(e))
    }
  }
  return (
    <div className="mt-4 flex items-center gap-3">
      <Button variant="outline" size="sm" onClick={start}>
        {t('more.excluded.button', { copied: systems.filter((s) => s.copied).length, total: systems.length })}
      </Button>
      {fresh > 0 && <Badge variant="secondary">{t('more.excluded.freshCount', { count: fresh })}</Badge>}
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>{t('more.excluded.title')}</DialogTitle>
          </DialogHeader>
          <p className="text-sm text-muted-foreground">{t('more.excluded.help')}</p>
          <div className="max-h-80 min-w-0 space-y-1 overflow-y-auto">
            {systems.map((s) => (
              <label key={s.slug} className="flex items-center gap-2 text-sm">
                <Checkbox
                  checked={copied.has(s.slug)}
                  disabled={!canEdit}
                  onCheckedChange={(c) => {
                    const n = new Set(copied)
                    if (c) n.add(s.slug)
                    else n.delete(s.slug)
                    setCopied(n)
                  }}
                />
                <span className={copied.has(s.slug) ? '' : 'text-muted-foreground line-through'}>{s.name}</span>
                <span className="text-xs text-muted-foreground">
                  · {t('more.excluded.games', { count: s.games })} · {t('more.excluded.folder', { folder: s.folder || '/' })}
                </span>
                {s.fresh && <Badge variant="secondary">{t('more.excluded.fresh')}</Badge>}
              </label>
            ))}
          </div>
          <label className="flex items-start gap-2 border-t pt-3 text-sm">
            <Checkbox checked={newAuto} disabled={!canEdit} onCheckedChange={(c) => setNewAuto(!!c)} />
            <span>
              {t('more.excluded.newAuto')}
              <span className="block text-xs text-muted-foreground">{t('more.excluded.newAutoHelp')}</span>
            </span>
          </label>
          <DialogFooter cancel={false}>
            <Button variant="outline" onClick={() => setOpen(false)}>
              {t('common.cancel')}
            </Button>
            <Button onClick={() => void save()} disabled={!canEdit}>
              {t('common.save')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}

interface DevicePlan {
  reservePercent: number
  free: number | null
  total: number | null
  /** What the games of its lists take up on it */
  games: number
  reserveBytes: number | null
  budget: number | null
  missingBytes: number
  fits: boolean | null
  spaceAt: string | null
  shortfall: { at: string; files: number; bytes: number } | null
  systems: { slug: string; name: string; excluded: boolean; bytes: number; missingBytes: number; games: { gameId: number | null; title: string; bytes: number; present: boolean; excluded: boolean }[] }[]
}

/** The device's space against what its lists would copy, the reserve kept on it, and the tree to leave things out */
function DeviceSpace({ deviceId, canEdit }: { deviceId: string; canEdit: boolean }) {
  const { t } = useTranslation()
  const qc = useQueryClient()
  const plan = useQuery({ queryKey: ['device-plan', deviceId], queryFn: () => get<DevicePlan>(`/devices/${deviceId}/plan`) })
  const [tree, setTree] = useState(false)
  const p = plan.data
  if (!p || (!p.systems.length && !p.total)) return null
  const setReserve = async (v: string) => {
    const percent = Math.max(0, Math.min(90, Number(v) || 0))
    await put(`/devices/${deviceId}/reserve`, { percent })
    void qc.invalidateQueries({ queryKey: ['device-plan', deviceId] })
  }
  const free = p.free ?? 0
  const games = p.total ? Math.min(p.games, p.total - free) : 0
  const parts = [
    { key: 'games', bytes: games, color: 'bg-blue-600' },
    { key: 'other', bytes: (p.total ?? 0) - free - games, color: 'bg-neutral-400' },
    { key: 'free', bytes: free, color: 'bg-emerald-600' },
  ] as const
  return (
    <Card className="mt-4">
      <CardHeader>
        <CardTitle className="text-base">{t('more.space.title')}</CardTitle>
      </CardHeader>
      <CardContent className="space-y-3 text-sm">
        {p.total ? (
          <div className="space-y-1">
            <div className="flex h-3.5 gap-0.5 overflow-hidden rounded-md" aria-hidden>
              {parts.map((x) => x.bytes > 0 && <div key={x.key} className={x.color} style={{ flex: `${x.bytes} 1 0` }} />)}
            </div>
            <div className="flex flex-wrap gap-x-6 gap-y-1">
              {parts.map((x) => (
                <span key={x.key} className="flex items-center gap-2">
                  <span className={`size-2.5 rounded-sm ${x.color}`} />
                  <span className="text-muted-foreground">{t(`more.space.part.${x.key}`)}</span>
                  <span className="font-medium">{formatBytes(x.bytes)}</span>
                </span>
              ))}
            </div>
            <p className="text-xs text-muted-foreground">{t('more.space.numbers', { free: formatBytes(p.free ?? 0), total: formatBytes(p.total), need: formatBytes(p.missingBytes), when: formatDate(p.spaceAt) })}</p>
          </div>
        ) : (
          <p className="text-muted-foreground">{t('more.space.unknown')}</p>
        )}
        {p.fits === false && <p className="text-destructive">{t('more.space.noFit', { over: formatBytes(p.missingBytes - (p.budget ?? 0)) })}</p>}
        {p.shortfall && <p className="text-amber-600">{t('more.space.shortfall', { files: p.shortfall.files, bytes: formatBytes(p.shortfall.bytes), when: formatDate(p.shortfall.at) })}</p>}
        <div className="flex flex-wrap items-center gap-2">
          <span>{t('more.space.reserve')}</span>
          <Input className="w-20" defaultValue={p.reservePercent} inputMode="numeric" disabled={!canEdit} onBlur={(e) => void setReserve(e.target.value)} />
          <span>%</span>
          <Button size="sm" variant={p.fits === false ? 'default' : 'outline'} onClick={() => setTree(true)} disabled={!canEdit}>
            {t('more.space.choose')}
          </Button>
        </div>
        {tree && <SpaceTree deviceId={deviceId} plan={p} onClose={() => setTree(false)} />}
      </CardContent>
    </Card>
  )
}

interface PruneState {
  on: boolean
  remote: boolean
  held: number | null
  /** Its client deletes the games chosen here */
  canClean: boolean
  /** Chosen and not deleted yet */
  wanted: number
  loose: { slug: string; name: string; files: number; bytes: number }[]
  inventoryAt: string | null
  plan: { del: number; delBytes: number; upload: number; uploadBytes: number; stuck: number; total: number; sample: string[] } | null
}

/**
 * Deleting from the console the roms that are in none of its lists. The console has the last word: a change made
 * here waits until the console's user answers it, and a deletion of more than half of its roms waits for a confirmation.
 */
function DevicePrune({ deviceId, canEdit }: { deviceId: string; canEdit: boolean }) {
  const { t } = useTranslation()
  const st = useQuery({ queryKey: ['device-prune', deviceId], queryFn: () => get<PruneState>(`/devices/${deviceId}/prune`) })
  const [busy, setBusy] = useState(false)
  const p = st.data
  if (!p) return null
  const act = async (fn: () => Promise<unknown>) => {
    setBusy(true)
    try {
      await fn()
      await st.refetch()
    } catch (e) {
      toast.error(errMsg(e))
    } finally {
      setBusy(false)
    }
  }
  const plan = p.plan
  return (
    <Card className="mt-4" id="prune">
      <CardHeader>
        <CardTitle className="text-base">{t('more.prune.title')}</CardTitle>
      </CardHeader>
      <CardContent className="space-y-3 text-sm">
        <label className="flex items-start gap-2">
          <Checkbox checked={p.on} disabled={!canEdit || busy} onCheckedChange={(c) => void act(() => put(`/devices/${deviceId}/prune`, { on: !!c }))} />
          <span>
            {t('more.prune.label')}
            <span className="block text-xs text-muted-foreground">{t('more.prune.help')}</span>
          </span>
        </label>
        {!p.on && p.loose.length > 0 && <LooseGames deviceId={deviceId} state={p} canEdit={canEdit && !busy} onDone={() => void st.refetch()} />}
        {p.wanted > 0 && !p.on && <p className="text-muted-foreground">{t('more.prune.wanted', { count: p.wanted })}</p>}
        {p.remote && <p className="text-amber-600">{t(p.on ? 'more.prune.remoteOn' : 'more.prune.remoteOff')}</p>}
        {plan && (p.on || !p.loose.length) && (
          <div className="space-y-1">
            <p>{t(p.on ? 'more.prune.planOn' : 'more.prune.planOff', { count: plan.del + plan.upload, bytes: formatBytes(plan.delBytes + plan.uploadBytes), total: plan.total })}</p>
            {plan.upload > 0 && <p className="text-xs text-muted-foreground">{t('more.prune.upload', { count: plan.upload, bytes: formatBytes(plan.uploadBytes) })}</p>}
            {plan.stuck > 0 && <p className="text-xs text-muted-foreground">{t('more.prune.stuck', { count: plan.stuck })}</p>}
            {plan.sample.length > 0 && (
              <details className="text-xs text-muted-foreground">
                <summary className="cursor-pointer">{t('more.prune.which')}</summary>
                <ul className="mt-1 max-h-48 overflow-y-auto">
                  {plan.sample.map((n) => (
                    <li key={n}>{n}</li>
                  ))}
                </ul>
              </details>
            )}
          </div>
        )}
        {!plan && <p className="text-muted-foreground">{t('more.prune.noInventory')}</p>}
        {p.held !== null && p.on && (
          <div className="flex flex-wrap items-center gap-2 rounded-md border border-destructive/40 p-2">
            <span className="text-destructive">{t('more.prune.held', { count: p.held, total: plan?.total ?? 0 })}</span>
            <Button size="sm" variant="destructive" disabled={!canEdit || busy} onClick={() => confirm(t('more.prune.heldConfirm', { count: p.held! })) && void act(() => post(`/devices/${deviceId}/prune/confirm`))}>
              {t('more.prune.heldGo')}
            </Button>
            <Button size="sm" variant="outline" disabled={!canEdit || busy} onClick={() => void act(() => put(`/devices/${deviceId}/prune`, { on: false }))}>
              {t('more.prune.heldKeep')}
            </Button>
          </div>
        )}
      </CardContent>
    </Card>
  )
}

/** The games in none of the device's lists, by system, and deleting the systems ticked */
function LooseGames({ deviceId, state, canEdit, onDone }: { deviceId: string; state: PruneState; canEdit: boolean; onDone: () => void }) {
  const { t } = useTranslation()
  const [off, setOff] = useState<Set<string>>(new Set())
  const [busy, setBusy] = useState(false)
  const sum = (rows: PruneState['loose']) => ({ count: rows.reduce((n, s) => n + s.files, 0), bytes: formatBytes(rows.reduce((n, s) => n + s.bytes, 0)) })
  const picked = state.loose.filter((s) => !off.has(s.slug))
  const n = sum(picked)
  const clean = async () => {
    if (!confirm(t('more.prune.cleanConfirm', n))) return
    setBusy(true)
    try {
      await post(`/devices/${deviceId}/prune/clean`, { systems: picked.map((s) => s.slug) })
      onDone()
    } catch (e) {
      toast.error(errMsg(e))
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="space-y-3">
      <p className="font-medium text-amber-600">{t('more.prune.loose', sum(state.loose))}</p>
      <div className="divide-y">
        {state.loose.map((s) => (
          <label key={s.slug} className="flex min-h-10 items-center gap-3">
            <Checkbox
              checked={!off.has(s.slug)}
              disabled={!canEdit || !state.canClean}
              onCheckedChange={(c) => setOff((o) => { const next = new Set(o); if (c) next.delete(s.slug); else next.add(s.slug); return next })}
            />
            <span className="min-w-0 flex-1 truncate">{s.name}</span>
            <span className="text-muted-foreground">{t('more.prune.looseGames', { count: s.files })}</span>
            <span className="w-20 text-right tabular-nums">{formatBytes(s.bytes)}</span>
          </label>
        ))}
      </div>
      <p className="text-xs text-muted-foreground">
        {t('more.prune.looseHelp')}
        {!!state.plan?.upload && ` ${t('more.prune.upload', { count: state.plan.upload, bytes: formatBytes(state.plan.uploadBytes) })}`}
      </p>
      {state.canClean ? (
        <Button size="sm" variant="destructive" disabled={!canEdit || busy || !picked.length} onClick={() => void clean()}>
          {t('more.prune.clean', n)}
        </Button>
      ) : (
        <p className="text-xs text-muted-foreground">{t('more.prune.cleanOld')}</p>
      )}
    </div>
  )
}

/** Systems and games of the device's lists by size: untick what should not be copied to it */
function SpaceTree({ deviceId, plan, onClose }: { deviceId: string; plan: DevicePlan; onClose: () => void }) {
  const { t } = useTranslation()
  const qc = useQueryClient()
  const [offSystems, setOffSystems] = useState(new Set(plan.systems.filter((s) => s.excluded).map((s) => s.slug)))
  const [offGames, setOffGames] = useState(new Set(plan.systems.flatMap((s) => s.games.filter((g) => g.excluded && g.gameId && !s.excluded).map((g) => g.gameId!))))
  const [open, setOpen] = useState<string | null>(null)
  const missing = plan.systems.reduce(
    (n, s) => n + (offSystems.has(s.slug) ? 0 : s.games.filter((g) => !g.present && !(g.gameId && offGames.has(g.gameId))).reduce((m, g) => m + g.bytes, 0)),
    0,
  )
  const save = async () => {
    try {
      const sys = await get<{ newAuto: boolean; systems: { slug: string }[] }>(`/devices/${deviceId}/list-systems`)
      await put(`/devices/${deviceId}/system-filter`, { newAuto: sys.newAuto, excluded: [...offSystems], known: sys.systems.map((s) => s.slug), excludedGames: [...offGames] })
      void qc.invalidateQueries({ queryKey: ['device-plan', deviceId] })
      void qc.invalidateQueries({ queryKey: ['device-list-systems', deviceId] })
      onClose()
    } catch (e) {
      toast.error(errMsg(e))
    }
  }
  const fits = plan.budget === null || missing <= plan.budget
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="sm:max-w-3xl">
        <DialogHeader>
          <DialogTitle>{t('more.space.treeTitle')}</DialogTitle>
        </DialogHeader>
        <p className={`text-sm ${fits ? 'text-muted-foreground' : 'text-destructive'}`}>
          {t('more.space.treeTotal', { need: formatBytes(missing), budget: plan.budget === null ? '?' : formatBytes(plan.budget) })}
        </p>
        <div className="max-h-[55vh] space-y-1 overflow-y-auto text-sm">
          {plan.systems.map((s) => (
            <div key={s.slug} className="rounded-md border">
              <div className="flex items-center gap-2 px-2 py-1.5">
                <Checkbox
                  checked={!offSystems.has(s.slug)}
                  onCheckedChange={(c) => {
                    const n = new Set(offSystems)
                    if (c) n.delete(s.slug)
                    else n.add(s.slug)
                    setOffSystems(n)
                  }}
                />
                <button type="button" className="grow text-left font-medium" onClick={() => setOpen(open === s.slug ? null : s.slug)}>
                  {s.name} <span className="text-xs text-muted-foreground">· {formatBytes(s.bytes)} · {t('more.excluded.games', { count: s.games.length })}</span>
                </button>
              </div>
              {open === s.slug && !offSystems.has(s.slug) && (
                <div className="max-h-64 space-y-0.5 overflow-y-auto border-t px-2 py-1">
                  {s.games.map((g, i) => (
                    <label key={`${g.gameId ?? i}`} className="flex items-center gap-2 text-xs">
                      <Checkbox
                        checked={!(g.gameId && offGames.has(g.gameId))}
                        disabled={!g.gameId}
                        onCheckedChange={(c) => {
                          if (!g.gameId) return
                          const n = new Set(offGames)
                          if (c) n.delete(g.gameId)
                          else n.add(g.gameId)
                          setOffGames(n)
                        }}
                      />
                      <span className="grow truncate">{g.title}</span>
                      {g.present && <Badge variant="secondary">{t('more.space.there')}</Badge>}
                      <span className="w-20 text-right text-muted-foreground">{formatBytes(g.bytes)}</span>
                    </label>
                  ))}
                </div>
              )}
            </div>
          ))}
        </div>
        <DialogFooter cancel={false}>
          <Button variant="outline" onClick={onClose}>
            {t('common.cancel')}
          </Button>
          <Button onClick={() => void save()}>{t('common.save')}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

interface SyncStateData {
  agent: boolean
  online: boolean
  quiet: boolean
  lastSeenAt: string | null
  lastSyncAt: string | null
  lastError: string | null
  conflicts: number
  clockSync: boolean | null
  pending: { copy: number; copyBytes: number; delete: number; inventoryAt: string; downloading: { done: number; total: number } | null } | null
}

/** Where the console's sync stands: in touch or not since when, the last failure it reported, conflicts to settle */
function SyncState({ deviceId }: { deviceId: string }) {
  const { t } = useTranslation()
  const q = useQuery({
    queryKey: ['device-sync-state', deviceId],
    queryFn: () => get<SyncStateData>(`/devices/${deviceId}/sync-state`),
    // Faster while the console is catching up with its lists
    refetchInterval: (q) => (q.state.data?.pending && (q.state.data.pending.copy || q.state.data.pending.delete) ? 5_000 : 30_000),
  })
  const s = q.data
  if (!s?.agent) return null
  const p = s.pending
  const behind = !!p && (p.copy > 0 || p.delete > 0)
  const warn = s.quiet || s.conflicts > 0 || !!s.lastError || behind
  return (
    <div className={`space-y-1 rounded-md border p-3 text-sm ${warn ? 'border-amber-500/50' : 'border-emerald-500/40'}`}>
      {s.quiet ? (
        <p className="text-amber-600">{t('more.syncState.quiet', { when: formatDate(s.lastSeenAt) })}</p>
      ) : (
        <p className={behind ? '' : 'text-emerald-700 dark:text-emerald-400'}>{t(behind ? 'more.syncState.connected' : 'more.syncState.ok', { when: formatDate(s.lastSyncAt) })}</p>
      )}
      {behind && (
        <div className="text-amber-600">
          <p className="font-medium">{t('more.syncState.behind')}</p>
          <ul className="list-disc pl-5">
            {p.downloading ? (
              <li>{t('more.syncState.downloading', { done: p.downloading.done, total: p.downloading.total })}</li>
            ) : (
              p.copy > 0 && <li>{t('more.syncState.toCopy', { count: p.copy, size: formatBytes(p.copyBytes) })}</li>
            )}
            {p.delete > 0 && <li>{t(s.quiet ? 'more.syncState.toDeleteOffline' : 'more.syncState.toDelete', { count: p.delete })}</li>}
          </ul>
        </div>
      )}
      {s.lastError && <p className="text-amber-600">{t('more.syncState.lastError', { why: s.lastError })}</p>}
      {s.conflicts > 0 && (
        <p className="text-amber-600">
          {t('more.syncState.conflicts', { count: s.conflicts })}{' '}
          <Link to="/saves" className="underline">
            {t('more.syncState.resolve')}
          </Link>
        </p>
      )}
      {s.clockSync === false && <p className="text-muted-foreground">{t('more.syncState.clock')}</p>}
    </div>
  )
}

/** The lists copied to a device: every list the user can see (own, shared, public), ticked when assigned */
function ChooseListsDialog({ current, onClose, onSubmit }: { current: number[]; onClose(): void; onSubmit(listIds: number[]): void }) {
  const { t } = useTranslation()
  const all = useQuery({ queryKey: ['lists', 'all'], queryFn: () => get<any[]>('/lists?scope=all') })
  const [picked, setPicked] = useState(() => new Set(current))
  const [q, setQ] = useState('')
  const shown = (all.data ?? []).filter((l) => !q || l.name.toLowerCase().includes(q.toLowerCase()))
  const same = picked.size === current.length && current.every((x) => picked.has(x))
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{t('more.device.chooseLists')}</DialogTitle>
        </DialogHeader>
        <p className="text-sm text-muted-foreground">{t('more.device.chooseListsHelp')}</p>
        <Input placeholder={t('common.search')} value={q} onChange={(e) => setQ(e.target.value)} />
        <div className="max-h-80 min-w-0 space-y-1 overflow-y-auto">
          {!shown.length && <Empty>{t('more.device.noListsToChoose')}</Empty>}
          {shown.map((l) => (
            <label key={l.id} className="flex items-center gap-2 rounded px-1 py-1 text-sm hover:bg-muted">
              <Checkbox
                checked={picked.has(l.id)}
                onCheckedChange={(c) => {
                  const next = new Set(picked)
                  if (c) next.add(l.id)
                  else next.delete(l.id)
                  setPicked(next)
                }}
              />
              <span className="min-w-0 flex-1 truncate">{l.name}</span>
              <span className="shrink-0 text-xs text-muted-foreground">
                {l.owner?.username} · {l._count?.items ?? 0}
              </span>
            </label>
          ))}
        </div>
        <DialogFooter>
          <Button onClick={() => onSubmit([...picked])} disabled={same}>
            {t('common.save')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

/** Removing lists from a device: what it means for the roms already on it, from the server's own deletion plan */
function ConfirmListsDialog(props: { deviceId: string; listIds: number[]; removed: string[]; onClose(): void; onConfirm(): Promise<void> }) {
  const { t } = useTranslation()
  const [busy, setBusy] = useState(false)
  const [showFiles, setShowFiles] = useState(false)
  const preview = useQuery({
    queryKey: ['device-lists-preview', props.deviceId, props.listIds],
    queryFn: () => post<any>(`/devices/${props.deviceId}/lists/preview`, { listIds: props.listIds }),
  })
  const p = preview.data
  const deletes = !!p?.prune && p.del + p.upload > 0
  const go = async () => {
    setBusy(true)
    try {
      await props.onConfirm()
    } catch (e) {
      toast.error(errMsg(e))
    } finally {
      setBusy(false)
    }
  }
  return (
    <Dialog open onOpenChange={(o) => !o && props.onClose()}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle className="pr-6">{t('more.device.removeListsTitle', { count: props.removed.length, names: props.removed.join(', ') })}</DialogTitle>
        </DialogHeader>
        <div className="min-w-0 space-y-2 text-sm">
          {preview.isLoading && <p className="text-muted-foreground">{t('common.loading')}</p>}
          {preview.isError && <p className="text-destructive">{errMsg(preview.error)}</p>}
          {p && !p.prune && <p>{t('more.device.removeKeeps')}</p>}
          {p?.prune && !p.inventory && <p className="text-amber-600">{t('more.device.removeNoInventory')}</p>}
          {p?.prune && p.inventory && !deletes && <p>{t('more.device.removeNothing')}</p>}
          {deletes && (
            <>
              {p.del > 0 && <p className="font-medium text-destructive">{t('more.device.removeDeletes', { count: p.del, size: formatBytes(p.delBytes) })}</p>}
              {p.upload > 0 && <p className="font-medium text-destructive">{t('more.device.removeDeletesLater', { count: p.upload, size: formatBytes(p.uploadBytes) })}</p>}
              <Button variant="link" size="sm" className="h-auto p-0" onClick={() => setShowFiles((v) => !v)}>
                {t(showFiles ? 'more.device.hideFiles' : 'more.device.showFiles', { count: p.del + p.upload })}
              </Button>
              {showFiles && (
                <ul className="max-h-48 min-w-0 overflow-y-auto rounded-md border p-2 text-xs text-muted-foreground">
                  {p.sample.map((f: string) => (
                    <li key={f} className="truncate" title={f}>
                      {f}
                    </li>
                  ))}
                  {p.del + p.upload > p.sample.length && <li>…</li>}
                </ul>
              )}
            </>
          )}
          {p?.prune && p.stuck > 0 && <p className="text-muted-foreground">{t('more.device.removeStuck', { count: p.stuck })}</p>}
        </div>
        <DialogFooter>
          <Button variant={deletes ? 'destructive' : 'default'} onClick={go} disabled={busy || !p}>
            {deletes ? t('more.device.removeAndDelete', { count: p.del + p.upload }) : t('more.device.removeConfirm')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
