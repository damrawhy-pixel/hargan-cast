import { useSyncExternalStore } from 'react'
import type { PsCatalog, PsStatus, XboxActiveSession, XboxStatus, XboxTitle, PsGame } from '../../../shared/types'
import { mergeXbox, psItem, xboxItem, type HubItem } from './items'
import { readSetting, writeSetting } from './settings'

interface State {
  ps: PsStatus
  xbox: XboxStatus
  psCatalog?: PsCatalog
  psItems: HubItem[]
  psLoading: boolean
  psError?: string
  xboxItems: HubItem[]
  xboxLoading: boolean
  xboxError?: string
  /** Game Pass's "Recently added" product ids and Sony's new Game Catalog slugs, newest first. */
  xboxNew: string[]
  psNew: string[]
  recents: string[]
  favorites: string[]
  spotlight?: HubItem
  xboxRunning?: XboxActiveSession
}

const MAX_RECENTS = 16
const SPOTLIGHT_DELAY_MS = 110

const PS_CACHE_LIMIT = 3_000_000

let state: State = {
  ps: { state: 'restoring' },
  xbox: { state: 'restoring', hasCloud: false },
  // Like the Xbox list: the last catalog shows while the core starts and checks for a new one.
  psItems: readSetting<PsGame[]>('psGames', []).map(psItem),
  psLoading: false,
  // The live list takes seconds; the last one shows meanwhile.
  xboxItems: readSetting<XboxTitle[]>('xboxTitles', []).map(xboxItem),
  xboxLoading: false,
  xboxNew: readSetting<string[]>('xboxNew', []),
  psNew: readSetting<string[]>('psNew', []),
  recents: readSetting<string[]>('recents', []),
  favorites: readSetting<string[]>('favorites', []),
}
const listeners = new Set<() => void>()

function patch(next: Partial<State>) {
  state = { ...state, ...next }
  listeners.forEach((l) => l())
}

// The first screenful of each library is fetched ahead, so opening a tab shows art at once.
const PRELOAD_ART = 28
function preloadArt(items: HubItem[]) {
  const load = () => {
    for (const item of items.filter((i) => i.action === 'play').slice(0, PRELOAD_ART)) if (item.art) new Image().src = item.art
  }
  // Safari has no requestIdleCallback; a short delay does the same job there.
  if (typeof requestIdleCallback === 'function') requestIdleCallback(load, { timeout: 3000 })
  else setTimeout(load, 500)
}

const clean = (e: Error) => e.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '')

// Each service's list of new games: kept when it fails, so the last one stays shown.
function loadNew(key: 'xboxNew' | 'psNew', fetchList: () => Promise<string[]>) {
  fetchList()
    .then((list) => {
      if (list.length === 0) return
      writeSetting(key, list)
      patch({ [key]: list })
    })
    .catch(() => {})
}

export function loadPlayStation(force = false) {
  if (state.psLoading) return
  patch({ psLoading: true, psError: undefined })
  window.hc.ps
    .catalog(force)
    .then((psCatalog) => {
      const psItems = psCatalog.games.map(psItem)
      patch({ psCatalog, psItems, psLoading: false })
      // The core knows the account's region only once the catalog is in; the page follows it.
      loadNew('psNew', () => window.hc.ps.catalogAdditions())
      // Browser storage holds a few megabytes; a catalog bigger than that is simply not kept.
      const cached = JSON.stringify(psCatalog.games)
      writeSetting('psGames', cached.length < PS_CACHE_LIMIT ? psCatalog.games : [])
      preloadArt(psItems)
    })
    .catch((e: Error) => patch({ psError: clean(e), psLoading: false }))
}

export function loadXbox() {
  if (state.xboxLoading) return
  patch({ xboxLoading: true, xboxError: undefined })
  const cloud: Promise<XboxTitle[]> = state.xbox.hasCloud ? window.hc.xbox.titles() : Promise.resolve([])
  // Either source can fail alone; the other is still worth showing.
  Promise.allSettled([cloud, window.hc.xbox.library()]).then(([titles, library]) => {
    const failed = [titles, library].find((r) => r.status === 'rejected') as PromiseRejectedResult | undefined
    const merged = mergeXbox(titles.status === 'fulfilled' ? titles.value : [], library.status === 'fulfilled' ? library.value : [])
    const xboxItems = merged.map(xboxItem)
    patch({ xboxItems, xboxLoading: false, xboxError: failed ? clean(failed.reason) : undefined })
    loadNew('xboxNew', () => window.hc.xbox.recentlyAdded())
    preloadArt(xboxItems)
    if (merged.length > 0) writeSetting('xboxTitles', merged)
    if (state.xbox.hasCloud) void window.hc.xbox.activeSessions().then((sessions) => patch({ xboxRunning: sessions[0] }))
  })
}

function onPs(ps: PsStatus) {
  const wasIn = state.ps.state === 'signedIn'
  patch({ ps })
  if (ps.state === 'signedIn' && !wasIn) loadPlayStation()
  if (ps.state === 'signedOut') {
    writeSetting('psGames', [])
    patch({ psCatalog: undefined, psItems: [] })
  }
}

function onXbox(xbox: XboxStatus) {
  const previous = state.xbox
  patch({ xbox })
  const signedInNow = xbox.state === 'signedIn' && previous.state !== 'signedIn'
  if (signedInNow || (xbox.state === 'signedIn' && xbox.hasCloud !== previous.hasCloud)) loadXbox()
  if (xbox.state === 'signedOut') {
    writeSetting('xboxTitles', [])
    patch({ xboxItems: [] })
  }
}

void window.hc.ps.status().then(onPs)
void window.hc.xbox.status().then(onXbox)
window.hc.ps.onStatus(onPs)
window.hc.xbox.onStatus(onXbox)

export function useStore<T>(select: (s: State) => T): T {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l)
      return () => listeners.delete(l)
    },
    () => select(state),
  )
}

// Hovering across a row must not repaint the backdrop for every tile passed.
let spotlightTimer: ReturnType<typeof setTimeout> | undefined
export function setSpotlight(item: HubItem) {
  clearTimeout(spotlightTimer)
  spotlightTimer = setTimeout(() => {
    if (state.spotlight?.key !== item.key || state.spotlight.hero !== item.hero) patch({ spotlight: item })
  }, SPOTLIGHT_DELAY_MS)
}

export const clearXboxRunning = () => patch({ xboxRunning: undefined })

/** Favorites live on this device, like recents; newest first. */
export function toggleFavorite(key: string) {
  const favorites = state.favorites.includes(key) ? state.favorites.filter((k) => k !== key) : [key, ...state.favorites]
  writeSetting('favorites', favorites)
  patch({ favorites })
}

export function rememberPlayed(item: HubItem) {
  const recents = [item.key, ...state.recents.filter((k) => k !== item.key)].slice(0, MAX_RECENTS)
  writeSetting('recents', recents)
  patch({ recents })
}
