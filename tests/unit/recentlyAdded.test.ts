import { describe, expect, it } from 'vitest'
import { fetchCatalogAdditions, parseCatalogAdditions, whatsNewPages } from '../../src/main/playstation/common'
import { matchPsSlugs, matchXboxIds, psItem, xboxItem } from '../../src/renderer/src/lib/items'
import type { PsGame, XboxTitle } from '../../src/shared/types'

// The shape of Sony's "What's new" page around the Game Catalog section, as served
// in every language: the anchors stay, the headings are translated.
const PAGE = `
<div id="container-42e585acf4"><h2>Oyun Kataloğu: İnsanlığı kurtar</h2>
  <a href="/tr-tr/games/not-this-one/">earlier on the page</a></div>
<div id="container-8552701704"><section id="game-cat">
  <h3>Oyun Kataloğu'na yeni</h3>
  <a href="/tr-tr/games/helldivers-2/"><img alt="Helldivers 2"></a>
  <a href="/tr-tr/games/dragon-quest-iii/">Dragon Quest III</a>
  <a href="/tr-tr/games/helldivers-2/">again</a>
  <a href="/tr-tr/ps-plus/games/?category=GAME_CATALOG#plus-container">Tüm katalog</a>
</section></div>
<div id="container-c3da909fb1"><section id="monthly-games">
  <a href="/tr-tr/games/dragon-ball-xenoverse-2/">monthly</a>
</section></div>`

const psGame = (productId: string, name: string, platform: PsGame['platform'], plusCatalog = true): PsGame => ({
  productId,
  name,
  platform,
  plusCatalog,
  imageUrl: '',
  landscapeImageUrl: '',
  category: 'streamable',
  isOwned: false,
  streamServiceType: 'pscloud',
  streamIdentifier: productId,
})

const xboxTitle = (productId: string, name: string, cloud = true): XboxTitle => ({ titleId: name, productId, name, categories: [], recent: false, cloud, entitled: true })

describe('the PS Plus "What\'s new" page', () => {
  it('lists the Game Catalog section only, in its order, once each', () => {
    expect(parseCatalogAdditions(PAGE)).toEqual(['helldivers-2', 'dragon-quest-iii'])
  })

  it('lists nothing when the section is not there', () => {
    expect(parseCatalogAdditions('<html><body>Maintenance</body></html>')).toEqual([])
  })

  it('is read in the account locale first, then in US English', async () => {
    const asked: string[] = []
    const slugs = await fetchCatalogAdditions({ country: 'TR', lang: 'tr', foreign: false }, async (url) => {
      asked.push(url)
      return url.includes('/tr-tr/') ? undefined : PAGE
    })
    expect(asked).toEqual(whatsNewPages({ country: 'TR', lang: 'tr', foreign: false }))
    expect(asked[0]).toBe('https://www.playstation.com/tr-tr/ps-plus/whats-new/')
    expect(slugs).toEqual(['helldivers-2', 'dragon-quest-iii'])
  })

  it('gives up quietly when no page answers', async () => {
    expect(await fetchCatalogAdditions({ country: 'US', lang: 'en', foreign: false }, async () => Promise.reject(new Error('offline')))).toEqual([])
  })
})

describe('matching the new lists to the library', () => {
  const ps = [
    psGame('A', 'Dragon Quest III HD-2D Remake', 'ps4'),
    psGame('B', 'Dragon Quest III HD-2D Remake', 'ps5'),
    psGame('C', 'Helldivers™ 2', 'ps5'),
    psGame('D', 'MotoGP™26', 'ps5', false),
    psGame('E', "Tony Hawk's™ Pro Skater™ 3 + 4", 'ps5'),
  ].map(psItem)

  it('finds a PlayStation game by its page slug, PS5 first', () => {
    const found = matchPsSlugs(['helldivers-2', 'dragon-quest-iii', 'motogp-26', 'tony-hawks-pro-skater-3-4', 'not-in-the-catalog'], ps)
    expect(found.map((i) => i.ps!.productId)).toEqual(['C', 'B', 'D', 'E'])
  })

  it('prefers the exact name over a longer one that begins with it', () => {
    const items = [psGame('X', 'Atomfall Deluxe Edition', 'ps5'), psGame('Y', 'Atomfall', 'ps5')].map(psItem)
    expect(matchPsSlugs(['atomfall'], items).map((i) => i.ps!.productId)).toEqual(['Y'])
  })

  it('keeps Game Pass order and only cloud games, whatever the id case', () => {
    const xbox = [xboxTitle('9NB9DVK9HXVF', 'First'), xboxTitle('9N40V65R2R3R', 'Second'), xboxTitle('9NOTCLOUD000', 'PC only', false)].map(xboxItem)
    expect(matchXboxIds(['9n40v65r2r3r', '9NOTCLOUD000', 'MISSING', '9NB9DVK9HXVF'], xbox).map((i) => i.name)).toEqual(['Second', 'First'])
  })
})
