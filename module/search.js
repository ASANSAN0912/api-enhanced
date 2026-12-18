// 搜索（含 Apple 封面代理分支）
// 原搜索逻辑完全保留；带 apple_artwork 参数时改走 Apple 封面代理。

const createOption = require('../util/option.js')
const https = require('https')

/* ================= Apple 封面代理 ================= */

const APPLE_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15'

function appleGet(url, headers, timeout) {
  return new Promise((resolve) => {
    let done = false
    const finish = (v) => { if (!done) { done = true; resolve(v) } }
    try {
      const req = https.get(url, { headers: headers || {} }, (res) => {
        if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location && /^https:/.test(res.headers.location)) {
          res.resume()
          appleGet(res.headers.location, headers, timeout).then(finish)
          return
        }
        let buf = ''
        res.setEncoding('utf8')
        res.on('data', (c) => {
          buf += c
          if (buf.length > 8 * 1024 * 1024) { req.destroy(); finish({ status: res.statusCode, body: buf }) }
        })
        res.on('end', () => finish({ status: res.statusCode, body: buf }))
      })
      req.on('error', () => finish(null))
      req.setTimeout(timeout || 7000, () => { req.destroy(); finish(null) })
    } catch (e) { finish(null) }
  })
}

function applePickVideo(text) {
  if (!text) return null
  const mp4 = text.match(/https:\/\/[\w.\-/]+?\.mp4(?:\?[^"'\s]*)?/)
  if (mp4) return mp4[0].replace(/\\u002F/g, '/')
  const m3u8 = text.match(/https:\/\/[\w.\-/]+?\.m3u8(?:\?[^"'\s]*)?/)
  if (m3u8) return m3u8[0].replace(/\\u002F/g, '/')
  return null
}

function applePickMeta(html) {
  const out = { collectionName: '', artistName: '' };
  if (!html) return out;
  const unq = function (v) { try { return JSON.parse('"' + v + '"') } catch (e) { return String(v || '') } };
  try {
    const a = html.match(/"artistName"\s*:\s*"((?:[^"\\]|\\.)*)"/)
    const c = html.match(/"collectionName"\s*:\s*"((?:[^"\\]|\\.)*)"/)
    if (a) out.artistName = unq(a[1])
    if (c) out.collectionName = unq(c[1])
  } catch (e) {}
  if (out.artistName && out.collectionName) return out;
  try {
    const ld = html.match(/<script[^>]+application\/ld\+json[^>]*>([\s\S]*?)<\/script>/i)
    if (ld) {
      const j = JSON.parse(ld[1])
      const arr = Array.isArray(j) ? j : (j['@graph'] || [j])
      for (const node of arr) {
        if (!node || typeof node !== 'object') continue
        const type = String(node['@type'] || '')
        if (!/MusicAlbum|MusicRecording|MusicPlaylist/i.test(type)) continue
        const by = node.byArtist
        const ar = Array.isArray(by) ? by.map(function (x) { return x && x.name }).filter(Boolean).join(' / ') : (by && by.name)
        if (!out.artistName && ar) out.artistName = String(ar)
        if (!out.collectionName && node.name) out.collectionName = String(node.name)
        if (out.artistName && out.collectionName) break
      }
    }
  } catch (e) {}
  if (!out.artistName || !out.collectionName) {
    try {
      const og = html.match(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/i)
      if (og) {
        const mm = og[1].match(/^(.*?)\s+by\s+(.*?)\s+on Apple Music/i)
        if (mm && !out.collectionName) out.collectionName = mm[1]
      }
    } catch (e) {}
  }
  return out;
}

async function appleSearchAlbum(term, country) {
  const url = 'https://itunes.apple.com/search?media=music&entity=album&limit=10&country=' + country +
    '&term=' + encodeURIComponent(term)
  const r = await appleGet(url, { Accept: 'application/json', 'User-Agent': APPLE_UA })
  if (!r || r.status !== 200 || !r.body) return null
  try {
    const j = JSON.parse(r.body)
    const list = (j.results || []).filter(function (x) { return x.collectionId })
    return list.length ? list[0] : null
  } catch (e) { return null }
}

async function appleLookupAlbum(id, sf, token) {
  const out = { animated: null, static: null, source: '', collectionName: '', artistName: '', sf: sf }

  if (token) {
    const api = 'https://amp-api.music.apple.com/v1/catalog/' + sf +
      '/albums?ids=' + id + '&include=tracks&extend=editorialVideo&l=zh-Hans-CN'
    const r = await appleGet(api, {
      Authorization: 'Bearer ' + token,
      Origin: 'https://music.apple.com',
      Referer: 'https://music.apple.com/' + sf + '/',
      Accept: 'application/json',
      'User-Agent': APPLE_UA
    })
    if (r && r.status === 200 && r.body) {
      try {
        const j = JSON.parse(r.body)
        const item = (j.data && j.data[0]) || {}
        const attrs = item.attributes || {}
        const art = attrs.artwork || {}
        out.static = (art.url || '').replace('{w}', '1000').replace('{h}', '1000').replace('{f}', 'jpg')
        out.collectionName = attrs.name || ''
        out.artistName = attrs.artistName || ''
        out.animated = applePickVideo(JSON.stringify(item))
        if (out.animated) out.source = 'amp-api'
      } catch (e) { /* ignore */ }
    }
  }

  if (!out.animated) {
    const page = await appleGet('https://music.apple.com/' + sf + '/album/' + id, {
      'User-Agent': APPLE_UA,
      'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
      Accept: 'text/html,application/xhtml+xml'
    })
    if (page && page.body) {
      out.animated = applePickVideo(page.body)
      if (out.animated) out.source = 'html'
      /* 从专辑页 HTML 提取歌手/专辑名，前端用来校验是否真的是这首歌 */
      const meta = applePickMeta(page.body)
      if (!out.collectionName && meta.collectionName) out.collectionName = meta.collectionName
      if (!out.artistName && meta.artistName) out.artistName = meta.artistName
    }
  }
  return out
}

async function appleArtwork(query) {
  let id = String(query.id || '').replace(/\D/g, '')
  let sf = String(query.sf || 'auto').replace(/[^a-z]/gi, '') || 'auto'
  const term = String(query.term || '').trim()
  const token = process.env.APPLE_MUSIC_TOKEN || ''

  let searchArtist = ''
  let searchCollection = ''
  if (!id && term) {
    const hit = await appleSearchAlbum(term, sf === 'auto' ? 'us' : sf)
    if (!hit) return { code: 200, animated: null, static: null, hint: 'iTunes 没搜到这张专辑', hasToken: !!token }
    id = String(hit.collectionId)
    searchArtist = hit.artistName || ''
    searchCollection = hit.collectionName || ''
    if (!query.sf) sf = (hit.country || 'us').toLowerCase()
  }
  if (!id) return { code: 400, message: 'missing id or term', hasToken: !!token, tokenLen: token.length }

  const tryList = sf === 'auto' ? ['cn', 'us', 'jp'] : [sf]
  const tries = []
  let best = null
  for (const c of tryList) {
    const one = await appleLookupAlbum(id, c, token)
    tries.push(c + ':' + (one.animated ? 'yes' : 'no'))
    if (one.animated) { best = one; break }
    if (!best) best = one
  }
  if (!best) best = { animated: null, static: null, source: '', collectionName: '', artistName: '', sf: sf }

  return {
    code: 200,
    id: id,
    sf: best.sf,
    collectionName: best.collectionName || searchCollection || '',
    artistName: best.artistName || searchArtist || '',
    animated: best.animated || null,
    static: best.static || null,
    source: best.source || '',
    hasToken: !!token,
    tokenLen: token.length,
    tries: tries,
    hitArtist: searchArtist,
    hitCollection: searchCollection,
    ver: 'apple-art-meta-2',
    hint: best.animated ? '' : '未找到动态封面：该专辑可能没有 animated artwork，或 token 已过期'
  }
}

/* ================= 原有搜索逻辑 ================= */

module.exports = async (query, request) => {
  /* Apple 封面分支：只有带 apple_artwork 参数时才走 */
  if (query.apple_artwork) {
    return { status: 200, body: await appleArtwork(query) }
  }

  if (query.type && query.type == '2000') {
    const data = {
      keyword: query.keywords,
      scene: 'normal',
      limit: query.limit || 30,
      offset: query.offset || 0,
    }
    return request(`/api/search/voice/get`, data, createOption(query))
  }
  const data = {
    s: query.keywords,
    type: query.type || 1, // 1: 单曲, 10: 专辑, 100: 歌手, 1000: 歌单, 1002: 用户, 1004: MV, 1006: 歌词, 1009: 电台, 1014: 视频
    limit: query.limit || 30,
    offset: query.offset || 0,
  }
  return request(`/api/search/get`, data, createOption(query))
}
