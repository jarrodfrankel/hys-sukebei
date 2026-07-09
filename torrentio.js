// Torrentio torrent source for Hayase.
//
// The Torrentio Stremio addon (torrentio.strem.fun) aggregates a wider set of
// scrapers than nyaa.si alone (Nyaa + AnimeTosho + TorrentGalaxy + ThePirateBay
// + 1337x + KickassTorrents), so it fills in shows where nyaa's own listing
// is empty. Torrentio speaks IMDb IDs, so anime queries go through ani.zip's
// AniList-to-IMDb mapping first. If no IMDb mapping exists we return [] rather
// than fabricating a title search, because Torrentio's text search is not
// exposed on the Stremio addon endpoint.

const TORRENTIO_BASE = 'https://torrentio.strem.fun'
const ANI_ZIP_BASE = 'https://api.ani.zip/mappings'
const RESULT_CAP = 30
const FETCH_TIMEOUT_MS = 8000

const BROWSER_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
  Accept: 'application/json, */*'
}

// Ani.zip is IP-stable and idempotent, so we cache mappings per process. Hayase
// keeps extensions alive across searches, so the same anime queried three times
// only hits ani.zip once.
const mappingCache = new Map()

export default new class Torrentio {
  async single (query) {
    return runSearch(query, { kind: 'series' })
  }

  async batch (query) {
    // Torrentio returns per-episode streams; ask for episode 1 and let the
    // downstream batch filter promote batch-shaped titles.
    const results = await runSearch({ ...query, episode: 1 }, { kind: 'series' })
    return results
      .filter(r => looksLikeBatch(r.title))
      .map(r => ({ ...r, type: 'batch' }))
  }

  async movie (query) {
    return runSearch(query, { kind: 'movie' })
  }

  async test () {
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), 6000)
    try {
      // tt0944947 = Game of Thrones, guaranteed to have streams. If Torrentio
      // is up at all this returns quickly with a populated array.
      const res = await fetch(TORRENTIO_BASE + '/stream/series/tt0944947:1:1.json', {
        headers: BROWSER_HEADERS,
        signal: ctrl.signal
      })
      if (!res.ok) throw new Error('torrentio.strem.fun returned HTTP ' + res.status)
      const data = await res.json()
      if (!data || !Array.isArray(data.streams)) {
        throw new Error('torrentio.strem.fun returned an unexpected response.')
      }
      return true
    } catch (err) {
      if (err.name === 'AbortError') {
        throw new Error('torrentio.strem.fun is slow right now. Searches will still work; this clears in a minute.')
      }
      throw err
    } finally {
      clearTimeout(timer)
    }
  }
}()

async function runSearch (query, opts) {
  if (!query.anilistId) return [] // No AniList ID → no IMDb mapping → no query.

  const mapping = await getMapping(query.anilistId)
  if (!mapping) return []

  const imdbId = mapping.mappings?.imdb_id
  if (!imdbId) return []

  const url = opts.kind === 'movie'
    ? TORRENTIO_BASE + '/stream/movie/' + encodeURIComponent(imdbId) + '.json'
    : buildSeriesUrl(imdbId, query, mapping)

  let streams
  try {
    streams = await fetchStreams(url)
  } catch {
    return []
  }

  const exclusions = query.exclusions || []
  const resolution = query.resolution || ''
  const seen = new Set()
  const results = []

  for (const stream of streams) {
    const r = streamToResult(stream)
    if (!r) continue
    if (seen.has(r.hash)) continue
    if (hitsExclusion(r.title, exclusions)) continue
    seen.add(r.hash)
    results.push(r)
  }

  return rankResults(results, resolution).slice(0, RESULT_CAP)
}

function buildSeriesUrl (imdbId, query, mapping) {
  // Ani.zip's episode object aligns absolute anime episode numbers to their
  // IMDb/TVDB season+episode numbers. Fall back to :1:{episode} if no episode
  // mapping is available — Torrentio still tries scraping for that slot.
  let season = 1
  let episode = query.episode ?? 1

  const epMap = mapping.episodes?.[String(query.episode ?? 1)]
  if (epMap) {
    if (epMap.seasonNumber != null) season = epMap.seasonNumber
    if (epMap.episodeNumber != null) episode = epMap.episodeNumber
  }

  return TORRENTIO_BASE +
    '/stream/series/' +
    encodeURIComponent(imdbId) + ':' + season + ':' + episode + '.json'
}

async function getMapping (anilistId) {
  const cached = mappingCache.get(anilistId)
  if (cached !== undefined) return cached

  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS)
  try {
    const res = await fetch(ANI_ZIP_BASE + '?anilist_id=' + encodeURIComponent(anilistId), {
      headers: BROWSER_HEADERS,
      signal: ctrl.signal
    })
    if (!res.ok) {
      mappingCache.set(anilistId, null)
      return null
    }
    const data = await res.json()
    mappingCache.set(anilistId, data)
    return data
  } catch {
    // Don't cache transient failures — the next search should retry.
    return null
  } finally {
    clearTimeout(timer)
  }
}

async function fetchStreams (url) {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS)
  try {
    const res = await fetch(url, { headers: BROWSER_HEADERS, signal: ctrl.signal })
    if (!res.ok) throw new Error('HTTP ' + res.status)
    const data = await res.json()
    return Array.isArray(data.streams) ? data.streams : []
  } finally {
    clearTimeout(timer)
  }
}

function streamToResult (stream) {
  const hash = String(stream.infoHash || '').toLowerCase()
  if (!hash || !/^[a-f0-9]{40}$/.test(hash)) return null

  // Torrentio wraps the release title on the first line of `title` and pins
  // scraped metadata (seeders, size, tracker) on the second line. The `name`
  // field is a Torrentio label ("Torrentio\n1080p"), not the release name.
  const rawTitle = String(stream.title || '')
  const firstLine = rawTitle.split('\n')[0].trim()
  const title = firstLine || String(stream.name || 'Unknown').split('\n')[0].trim()

  const seeders = extractSeeders(rawTitle)
  const size = stream.behaviorHints?.videoSize || extractSize(rawTitle)
  const link = buildMagnet(hash, title, stream.sources)

  return {
    title,
    link,
    hash,
    seeders,
    leechers: 0,
    downloads: 0,
    size,
    date: new Date(),
    accuracy: 'high',
    type: undefined
  }
}

// Torrentio's title metadata line looks like: "👤 245 💾 1.2 GB ⚙️ Nyaa"
function extractSeeders (text) {
  const m = String(text).match(/👤\s*(\d+)/)
  return m ? parseInt(m[1], 10) : 0
}

function extractSize (text) {
  const m = String(text).match(/💾\s*([\d.]+)\s*(KB|MB|GB|TB|KiB|MiB|GiB|TiB|B)/i)
  if (!m) return 0
  const value = parseFloat(m[1])
  const unit = m[2].toLowerCase()
  const mult = {
    b: 1,
    kib: 1024, kb: 1000,
    mib: 1024 ** 2, mb: 1000 ** 2,
    gib: 1024 ** 3, gb: 1000 ** 3,
    tib: 1024 ** 4, tb: 1000 ** 4
  }[unit] || 1
  return Math.round(value * mult)
}

function buildMagnet (hash, name, sources) {
  const trackers = extractTrackers(sources)
    .map(t => 'tr=' + encodeURIComponent(t))
    .join('&')
  const dn = name ? '&dn=' + encodeURIComponent(name) : ''
  const trackerParam = trackers ? '&' + trackers : ''
  return 'magnet:?xt=urn:btih:' + hash + dn + trackerParam
}

function extractTrackers (sources) {
  const found = []
  for (const s of sources || []) {
    if (typeof s !== 'string') continue
    if (s.startsWith('tracker:')) found.push(s.slice(8))
  }
  if (found.length) return found
  // Torrentio sometimes omits sources on cache-hit responses; ship a working
  // baseline so the magnet still resolves peers.
  return [
    'udp://tracker.opentrackr.org:1337/announce',
    'udp://open.stealth.si:80/announce',
    'udp://exodus.desync.com:6969/announce'
  ]
}

function rankResults (results, resolution) {
  return results.sort((a, b) => {
    if (resolution) {
      const am = matchesResolution(a.title, resolution) ? 1 : 0
      const bm = matchesResolution(b.title, resolution) ? 1 : 0
      if (am !== bm) return bm - am
    }
    if (b.seeders !== a.seeders) return b.seeders - a.seeders
    return b.size - a.size
  })
}

function matchesResolution (title, resolution) {
  if (!resolution) return true
  return title.includes(resolution + 'p') || title.includes(resolution)
}

function hitsExclusion (title, exclusions) {
  if (!exclusions || !exclusions.length) return false
  const lower = title.toLowerCase()
  return exclusions.some(kw => kw && lower.includes(String(kw).toLowerCase()))
}

function looksLikeBatch (title) {
  const patterns = [
    /\bbatch\b/i,
    /\bcomplete\b/i,
    /\bseason\s*\d+\b/i,
    /\bs\d{1,2}\b(?!\s*e\d)/i,
    /\b\d{1,3}\s*[-~]\s*\d{1,3}\b/
  ]
  if (/\bs\d{1,2}e\d{1,3}\b/i.test(title)) return false
  return patterns.some(re => re.test(title))
}
