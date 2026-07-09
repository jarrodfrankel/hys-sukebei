// Nyaa torrent source for Hayase.
//
// Queries nyaa.si RSS directly. The public search API sits behind ddos-guard,
// which serves a challenge page instead of RSS to clients that don't look like
// a browser, so requests carry a browser User-Agent. In an actual browser or
// worker, User-Agent is a forbidden header and the runtime silently drops it,
// which is the correct behavior everywhere.
//
// Single-file by design: Hayase loads the extension URL as one module, no
// bundler, no imports. Helpers are inlined at the bottom.

const NYAA_BASE = 'https://nyaa.si'
const ANIME_CATEGORY = '1_2' // Anime - English-translated
const RESULT_CAP = 30
const TITLE_ATTEMPTS = 2

const TRACKERS = [
  'udp://tracker.opentrackr.org:1337/announce',
  'udp://open.stealth.si:80/announce',
  'udp://tracker.torrent.eu.org:451/announce',
  'udp://exodus.desync.com:6969/announce',
  'udp://tracker.openbittorrent.com:6969/announce',
  'http://nyaa.tracker.wf:7777/announce'
]

const BROWSER_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
  Accept: 'application/rss+xml, application/xml, text/xml, */*'
}

export default new class Nyaa {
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

  // Hayase runs test() on launch with a ~10s cap. Beat it with our own 6s
  // abort so we can throw a specific message the user can act on instead of
  // the generic "Extension check timed out" toast.
  async test () {
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), 6000)
    try {
      const res = await fetch(NYAA_BASE + '/?page=rss&q=one+piece&c=' + ANIME_CATEGORY, {
        headers: BROWSER_HEADERS,
        signal: ctrl.signal
      })
      if (res.status === 429) throw new Error('nyaa.si is rate-limiting; wait a minute and toggle the extension off/on.')
      if (!res.ok) throw new Error('nyaa.si returned HTTP ' + res.status + '.')
      const text = await res.text()
      if (!text.includes('<rss') && !text.includes('<item>')) {
        throw new Error('nyaa.si served an unexpected response (likely ddos-guard). Retry in a minute; no reinstall needed.')
      }
      return true
    } catch (err) {
      if (err.name === 'AbortError') {
        throw new Error('nyaa.si is slow right now. Searches will still work; this clears in a minute, no reinstall needed.')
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
  const showSeason = detectShowSeason(query.titles)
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
        // If we already have results from an earlier variant, keep them
        // instead of failing the whole search on a rate limit on the tail
        // query. Only propagate if nothing usable was gathered.
        if (results.length) break outer
        throw err
      }
      for (const raw of items) {
        const r = itemToResult(raw, { exclusions, batch: opts.batch })
        if (!r) continue
        if (seen.has(r.hash)) continue
        if (!resultMatchesShow(r.title, showTokens)) continue
        if (!resultMatchesSeason(r.title, showSeason)) continue
        if (opts.episode != null && !opts.batch && !opts.movie && !titleHasEpisode(r.title, opts.episode)) continue
        seen.add(r.hash)
        results.push(r)
      }
    }
    if (results.length >= 20) break
  }

  return rankResults(results, resolution).slice(0, RESULT_CAP)
}

async function rssFetch (query) {
  const url = NYAA_BASE + '/?page=rss&q=' + encodeURIComponent(query) +
    '&c=' + ANIME_CATEGORY + '&s=id&o=desc'

  let res
  try {
    res = await fetch(url, { headers: BROWSER_HEADERS })
  } catch {
    throw new Error('Cannot reach nyaa.si. Check your internet connection or DNS.')
  }
  if (res.status === 429) {
    const err = new Error('nyaa.si rate-limited')
    err.rateLimited = true
    throw err
  }
  if (!res.ok) throw new Error('nyaa.si returned HTTP ' + res.status)

  const text = await res.text()
  if (!text.includes('<rss') && !text.includes('<item>')) {
    throw new Error('nyaa.si served an unexpected response (likely ddos-guard).')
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
      if (retryErr.rateLimited) throw new Error('nyaa.si is rate-limiting; wait and try again.')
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
    const dt = (b.date?.getTime?.() || 0) - (a.date?.getTime?.() || 0)
    if (dt !== 0) return dt
    return b.seeders - a.seeders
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
  // Japanese romanization noise: honorifics, particles, arc-suffixes ("-hen"),
  // short pronouns. Never show-identifying, and match too many unrelated titles.
  'hen', 'boku', 'ore', 'kimi', 'sama', 'san', 'kun', 'chan', 'suru',
  'naru', 'nani', 'desu', 'dake', 'made', 'demo', 'inai', 'koi', 'ken', 'shi',
  // "dan" leaks Japanese "-dan" (troupe) tags into Dandadan searches; the
  // canonical Dandadan tokens as "dandadan" so its own results are unaffected.
  'dan'
])

// English words too broad to search on their own. Demoted, not dropped —
// they're still used when they're the only title available.
const GENERIC_QUERY_WORDS = new Set([
  'monster', 'level', 'hero', 'world', 'girl', 'boy', 'demon', 'devil',
  'dragon', 'angel', 'king', 'queen', 'story', 'magic', 'school', 'love',
  'life', 'club', 'sword', 'blood', 'dark', 'light', 'night', 'master',
  'star', 'moon', 'witch', 'ghost', 'dead', 'zombie', 'idol'
])

const BATCH_PATTERNS = [
  /\bbatch\b/i,
  /\bcomplete\b/i,
  /\bseason\s*\d+\b/i,
  /\bs\d{1,2}\b(?!\s*e\d)/i,
  /\b\d{1,3}\s*[-~]\s*\d{1,3}\b/
]

const ROMAN_SEASON = { II: 2, III: 3, IV: 4, V: 5, VI: 6, VII: 7, VIII: 8, IX: 9, X: 10 }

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

// Strip bracketed language codes like [ENG][POR-BR][SPA-LA] before matching.
// Erai-raws-style multi-sub releases append a long run of these, and "[DAN]"
// otherwise word-boundary-matches the "dan" token and pulled unrelated shows
// into Dandadan results.
function stripLangCodes (title) {
  return String(title).replace(/\[[A-Z]{2,3}(?:-[A-Z]{2,3})?\]/g, ' ')
}

function tokenInTitle (tok, lower) {
  return new RegExp('\\b' + tok + '\\b').test(lower)
}

function resultMatchesShow (title, tokens) {
  if (!tokens.size) return true
  const lower = stripLangCodes(title).toLowerCase()
  for (const tok of tokens) {
    if (tokenInTitle(tok, lower)) return true
  }
  return false
}

function detectResultSeason (title) {
  const t = String(title || '')
  let m = t.match(/\bS(\d{1,2})E\d/i)
  if (m) return parseInt(m[1], 10)
  m = t.match(/\b(?:Season\s+(\d+)|(\d+)(?:st|nd|rd|th)\s+Season)\b/i)
  if (m) return parseInt(m[1] || m[2], 10)
  m = t.match(/\b[A-Za-z]+\s+(II|III|IV|V|VI|VII|VIII|IX|X)(?=\s|:|\.|-|$|\[|\()/)
  if (m) return ROMAN_SEASON[m[1]]
  // Bare "S2" / "S3" marker (e.g. "Sousou no Frieren S2 - 01"). Not followed
  // by "E\d" (that path is handled above as SxxExx). "S1"/"S01" is treated
  // as no season marker so single-season shows aren't rejected.
  m = t.match(/\bS(\d{1,2})\b(?!E?\d)/i)
  if (m) {
    const n = parseInt(m[1], 10)
    if (n >= 2) return n
  }
  m = t.match(/(?:^|\s)(?:Part\s+)?([2-9])(?=\s*$|\s*[:\-|(\[])/i)
  if (m) return parseInt(m[1], 10)
  return null
}

function detectShowSeason (titles) {
  let max = 0
  for (const t of titles || []) {
    const n = detectResultSeason(t)
    if (n && n > max) max = n
  }
  return max || 1
}

// Asymmetric: S2+ shows require an explicit season marker in the result title
// (a bare "Youjo Senki - 01" for a "Youjo Senki II" search is almost certainly
// wrong-season). S1 shows only reject results that explicitly claim S2+.
function resultMatchesSeason (title, showSeason) {
  const rs = detectResultSeason(title)
  if (showSeason > 1) return rs === showSeason
  return !rs || rs === 1
}

function titleHasEpisode (title, ep) {
  if (ep == null) return true
  const n = String(ep).replace(/^0+/, '') || '0'
  const patterns = [
    new RegExp('\\b(?:e|ep|episode\\s*|s\\d{1,2}e)0*' + n + '\\b(?!\\d)', 'i'),
    new RegExp('[\\s._][-~]\\s+0*' + n + '(?:v\\d)?(?=[\\s\\[\\(]|$)', 'i'),
    new RegExp('[\\[\\(]0*' + n + '(?:v\\d)?[\\]\\)]', 'i')
  ]
  return patterns.some(re => re.test(title))
}

function looksLikeBatch (title) {
  if (/\bs\d{1,2}e\d{1,3}\b/i.test(title)) return false
  if (/\s-\s*\d{1,4}(?:v\d)?\s*(?:\[|\(|$)/.test(title)) return false
  return BATCH_PATTERNS.some(re => re.test(title))
}

function trimTitleForQuery (title) {
  const colon = title.indexOf(':')
  const base = colon > 0 ? title.slice(0, colon) : title
  return significantTokens(base).slice(0, 4).join(' ') || escapeQuery(title)
}

// AniList/Hayase return the canonical romaji + english titles first and
// foreign synonyms / acronyms / descriptive translations last. Release groups
// name files after the canonical titles, so keep original order — only push
// degenerate single-word queries ("orb", "level", "monster") to the back so
// specific alternate titles get queried first.
function rankTitlesForQuery (titles) {
  const list = (titles || [])
    .map((t, i) => {
      const stripped = String(t).replace(/\s/g, '')
      const ascii = escapeQuery(t).replace(/\s/g, '')
      const queryToks = trimTitleForQuery(t).split(/\s+/).filter(Boolean)
      return {
        t,
        i,
        tokens: significantTokens(t).length,
        degenerate: queryToks.length <= 1 &&
          ((queryToks[0] || '').length < 4 || GENERIC_QUERY_WORDS.has(queryToks[0])),
        asciiRatio: stripped.length ? ascii.length / stripped.length : 0
      }
    })
    .filter(x => x.tokens > 0)

  // Prefer Latin-script titles; fall back to all if every title is foreign so
  // shows with only non-Latin synonyms still search something.
  const latin = list.filter(x => x.asciiRatio >= 0.5)
  const pool = latin.length ? latin : list

  return pool
    .sort((a, b) => (a.degenerate - b.degenerate) || (a.i - b.i))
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

// Manual XML scanning is cheaper than DOMParser and works in every runtime
// (Node, Deno, browser, Hayase worker) without polyfills.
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
