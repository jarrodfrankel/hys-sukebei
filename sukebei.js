// Sukebei torrent source for Hayase (adult / hentai releases via sukebei.nyaa.si).
//
// Same RSS mechanics as nyaa.js but with looser matching: hentai releases don't
// use S1/S2 season conventions and episode numbering is inconsistent across
// groups, so the strict season/episode filters used for mainline anime drop
// almost everything here. Instead: fuzzy title match, exclusion filter, resolution
// preference. Category 1_1 (Art - Anime) covers animated hentai releases.

const SUKEBEI_BASE = 'https://sukebei.nyaa.si'
const HENTAI_ANIME_CATEGORY = '1_1'
const RESULT_CAP = 30
const TITLE_ATTEMPTS = 2

const TRACKERS = [
  'udp://tracker.opentrackr.org:1337/announce',
  'udp://open.stealth.si:80/announce',
  'udp://tracker.torrent.eu.org:451/announce',
  'udp://exodus.desync.com:6969/announce',
  'udp://tracker.openbittorrent.com:6969/announce'
]

const BROWSER_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
  Accept: 'application/rss+xml, application/xml, text/xml, */*'
}

export default new class Sukebei {
  async single (query) {
    return runSearch(query, { episode: query.episode })
  }

  async batch (query) {
    const results = await runSearch(query, { batch: true })
    return results
      .filter(r => looksLikeBatch(r.title))
      .map(r => ({ ...r, type: 'batch' }))
  }

  async movie (query) {
    return runSearch(query, { movie: true })
  }

  async test () {
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), 6000)
    try {
      const res = await fetch(SUKEBEI_BASE + '/?page=rss&q=test&c=' + HENTAI_ANIME_CATEGORY, {
        headers: BROWSER_HEADERS,
        signal: ctrl.signal
      })
      if (res.status === 429) throw new Error('sukebei.nyaa.si is rate-limiting; wait a minute and toggle the extension off/on.')
      if (!res.ok) throw new Error('sukebei.nyaa.si returned HTTP ' + res.status + '.')
      const text = await res.text()
      if (!text.includes('<rss') && !text.includes('<item>') && !text.includes('<channel>')) {
        throw new Error('sukebei.nyaa.si served an unexpected response. Retry in a minute; no reinstall needed.')
      }
      return true
    } catch (err) {
      if (err.name === 'AbortError') {
        throw new Error('sukebei.nyaa.si is slow right now. Searches will still work; this clears in a minute.')
      }
      throw err
    } finally {
      clearTimeout(timer)
    }
  }
}()

async function runSearch (query, opts) {
  if (!query.titles || !query.titles.length) return []

  const exclusions = query.exclusions || []
  const resolution = query.resolution || ''
  const showTokens = buildTitleTokens(query.titles)
  const seen = new Set()
  const results = []

  const titles = rankTitlesForQuery(query.titles).slice(0, TITLE_ATTEMPTS)

  outer: for (const title of titles) {
    const variants = queryVariantsForTitle(title, opts)
    for (const q of variants) {
      let items
      try {
        items = await rssFetchWithRetry(q)
      } catch (err) {
        if (results.length) break outer
        throw err
      }
      for (const raw of items) {
        const r = itemToResult(raw, { exclusions, batch: opts.batch })
        if (!r) continue
        if (seen.has(r.hash)) continue
        if (!resultMatchesShow(r.title, showTokens)) continue
        // No season/episode filter here — hentai numbering is inconsistent
        // enough that filtering by it drops legitimate matches.
        seen.add(r.hash)
        results.push(r)
      }
    }
    if (results.length >= 20) break
  }

  return rankResults(results, resolution).slice(0, RESULT_CAP)
}

async function rssFetch (query) {
  const url = SUKEBEI_BASE + '/?page=rss&q=' + encodeURIComponent(query) +
    '&c=' + HENTAI_ANIME_CATEGORY + '&s=id&o=desc'

  let res
  try {
    res = await fetch(url, { headers: BROWSER_HEADERS })
  } catch {
    throw new Error('Cannot reach sukebei.nyaa.si.')
  }
  if (res.status === 429) {
    const err = new Error('sukebei.nyaa.si rate-limited')
    err.rateLimited = true
    throw err
  }
  if (!res.ok) throw new Error('sukebei.nyaa.si returned HTTP ' + res.status)

  const text = await res.text()
  if (!text.includes('<rss') && !text.includes('<item>')) {
    throw new Error('sukebei.nyaa.si served an unexpected response.')
  }
  return pickItems(text)
}

async function rssFetchWithRetry (query) {
  try {
    return await rssFetch(query)
  } catch (err) {
    if (!err.rateLimited) throw err
    await new Promise(r => setTimeout(r, 1500))
    try {
      return await rssFetch(query)
    } catch (retryErr) {
      if (retryErr.rateLimited) throw new Error('sukebei.nyaa.si is rate-limiting; wait and try again.')
      throw retryErr
    }
  }
}

function itemToResult (raw, opts) {
  const title = pickTag(raw, 'title')
  const hash = pickTag(raw, 'nyaa:infoHash').toLowerCase()
  if (!title || !hash) return null
  if (hitsExclusion(title, opts.exclusions)) return null

  const pub = pickTag(raw, 'pubDate')
  return {
    title,
    link: buildMagnet(hash, title),
    hash,
    seeders: parseInt(pickTag(raw, 'nyaa:seeders'), 10) || 0,
    leechers: parseInt(pickTag(raw, 'nyaa:leechers'), 10) || 0,
    downloads: parseInt(pickTag(raw, 'nyaa:downloads'), 10) || 0,
    size: parseSize(pickTag(raw, 'nyaa:size')),
    date: pub ? new Date(pub) : new Date(),
    accuracy: 'medium',
    type: opts.batch ? 'batch' : undefined
  }
}

function rankResults (results, resolution) {
  return results.sort((a, b) => {
    if (resolution) {
      const am = matchesResolution(a.title, resolution) ? 1 : 0
      const bm = matchesResolution(b.title, resolution) ? 1 : 0
      if (am !== bm) return bm - am
    }
    // Sukebei sorts on seeders more aggressively than nyaa: recency matters
    // less because hentai releases are older on average and freshness is
    // rarely the signal a user is chasing.
    if (b.seeders !== a.seeders) return b.seeders - a.seeders
    return (b.date?.getTime?.() || 0) - (a.date?.getTime?.() || 0)
  })
}

function queryVariantsForTitle (title, opts) {
  const base = trimTitleForQuery(title)
  if (!base) return []
  const variants = [base]
  if (opts.episode != null && !opts.batch && !opts.movie) {
    variants.push(base + ' ' + pad(opts.episode))
  }
  return variants
}

// ---------- shared helpers (inlined; Hayase loads a single file) ----------

const STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'from', 'this', 'that', 'her', 'his',
  'are', 'was', 'were', 'has', 'have', 'had', 'who', 'what', 'when',
  'where', 'why', 'how', 'all', 'any', 'one', 'two', 'season',
  'episode', 'part', 'arc', 'movie', 'film', 'ova', 'special',
  'hen', 'boku', 'ore', 'kimi', 'sama', 'san', 'kun', 'chan', 'suru',
  'naru', 'nani', 'desu', 'dake', 'made', 'demo', 'inai', 'koi', 'ken', 'shi'
])

const BATCH_PATTERNS = [
  /\bbatch\b/i,
  /\bcomplete\b/i,
  /\bcompilation\b/i,
  /\ball\s+episodes?\b/i,
  /\b\d{1,3}\s*[-~]\s*\d{1,3}\b/
]

function escapeQuery (str) {
  return String(str || '').replace(/[^\w\s]/g, ' ').replace(/\s+/g, ' ').trim()
}

function significantTokens (title) {
  return escapeQuery(title)
    .toLowerCase()
    .split(/\s+/)
    .filter(t => t.length >= 3 && !STOPWORDS.has(t) && !/^\d+(st|nd|rd|th)$/.test(t))
}

function buildTitleTokens (titles) {
  const tokens = new Set()
  for (const t of titles || []) {
    for (const tok of significantTokens(t)) tokens.add(tok)
  }
  return tokens
}

function tokenInTitle (tok, lower) {
  return new RegExp('\\b' + tok + '\\b').test(lower)
}

function resultMatchesShow (title, tokens) {
  if (!tokens.size) return true
  const lower = String(title).toLowerCase()
  for (const tok of tokens) {
    if (tokenInTitle(tok, lower)) return true
  }
  return false
}

function looksLikeBatch (title) {
  if (/\bs\d{1,2}e\d{1,3}\b/i.test(title)) return false
  return BATCH_PATTERNS.some(re => re.test(title))
}

function trimTitleForQuery (title) {
  const colon = title.indexOf(':')
  const base = colon > 0 ? title.slice(0, colon) : title
  return significantTokens(base).slice(0, 4).join(' ') || escapeQuery(title)
}

function rankTitlesForQuery (titles) {
  return (titles || [])
    .map((t, i) => ({ t, i, tokens: significantTokens(t).length }))
    .filter(x => x.tokens > 0)
    .sort((a, b) => a.i - b.i)
    .map(x => x.t)
}

function pad (n) {
  const s = String(n)
  return s.length < 2 ? '0' + s : s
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

function buildMagnet (hash, name) {
  const trackers = TRACKERS.map(t => 'tr=' + encodeURIComponent(t)).join('&')
  const dn = name ? '&dn=' + encodeURIComponent(name) : ''
  return 'magnet:?xt=urn:btih:' + String(hash).toLowerCase() + dn + '&' + trackers
}

function parseSize (text) {
  if (!text) return 0
  const m = text.match(/([\d.]+)\s*(KiB|MiB|GiB|TiB|KB|MB|GB|TB|B)/i)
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

function pickTag (xml, tag) {
  const open = '<' + tag + '>'
  const close = '</' + tag + '>'
  const i = xml.indexOf(open)
  if (i === -1) return ''
  const j = xml.indexOf(close, i + open.length)
  if (j === -1) return ''
  let val = xml.slice(i + open.length, j)
  if (val.startsWith('<![CDATA[') && val.endsWith(']]>')) {
    val = val.slice(9, -3)
  }
  return val.trim()
}

function pickItems (xml) {
  const out = []
  let cursor = 0
  while (true) {
    const start = xml.indexOf('<item>', cursor)
    if (start === -1) break
    const end = xml.indexOf('</item>', start)
    if (end === -1) break
    out.push(xml.slice(start + 6, end))
    cursor = end + 7
  }
  return out
}
