import type { ReactElement, ReactNode } from 'react'
import { PreviewCard } from '@base-ui/react/preview-card'
import { useQuery } from '@tanstack/react-query'
import { authUrl, get } from '@/lib/api'

interface Shown {
  gameId: number
  side: 'bottom' | 'right'
}

interface Preview {
  title: string
  system: string
  year: number | null
  company: string | null
  genre: string | null
  image: string | null
}

// One card for every game on screen: lists have thousands
const handle = PreviewCard.createHandle<Shown>()

/** Shows a picture of the game and what it is while the mouse rests on it. RENDER: the element (a link, a span) */
export function GameHover({ gameId, side = 'bottom', render, children }: { gameId: number; side?: Shown['side']; render: ReactElement; children: ReactNode }) {
  return (
    <PreviewCard.Trigger handle={handle} payload={{ gameId, side }} delay={350} closeDelay={0} render={render}>
      {children}
    </PreviewCard.Trigger>
  )
}

/** The card itself, once in the app */
export function GamePreviewCard() {
  return (
    <PreviewCard.Root handle={handle}>
      {({ payload }) =>
        payload && (
          <PreviewCard.Portal>
            {/* Above dialogs, and never in the way of a click */}
            <PreviewCard.Positioner side={payload.side} align="start" sideOffset={6} collisionPadding={8} className="pointer-events-none z-[60]">
              <Card gameId={payload.gameId} />
            </PreviewCard.Positioner>
          </PreviewCard.Portal>
        )
      }
    </PreviewCard.Root>
  )
}

function Card({ gameId }: { gameId: number }) {
  const { data } = useQuery({ queryKey: ['game-preview', gameId], queryFn: () => get<Preview>(`/games/${gameId}/preview`), staleTime: 300_000 })
  // Without a picture it would only repeat what the page already says
  if (!data?.image) return null
  const more = [data.company, data.genre].filter(Boolean).join(' · ')
  return (
    <PreviewCard.Popup className="w-50 overflow-hidden rounded-lg border bg-popover text-popover-foreground shadow-lg">
      <img src={authUrl(data.image)} alt="" className="max-h-44 min-h-20 w-full bg-muted object-contain" />
      <div className="px-2.5 py-2">
        <p className="text-[13px] leading-snug font-semibold">{data.title}</p>
        <p className="mt-0.5 text-xs">
          {data.system}
          {data.year ? ` · ${data.year}` : ''}
        </p>
        {more && <p className="truncate text-xs text-muted-foreground">{more}</p>}
      </div>
    </PreviewCard.Popup>
  )
}
