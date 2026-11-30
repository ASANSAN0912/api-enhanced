/**
 * api-enhanced 自定义模块：Apple Music 动态封面代理
 *
 * 放置位置：api-enhanced 仓库的 module/apple_artwork.js
 * 部署后自动成为接口：GET /apple_artwork?id=<Apple专辑ID>&sf=cn
 *
 * 返回（走 api-enhanced 的模块约定 { status, body }）：
 *   { status:200, body:{ code:200, data:{ animated, static, hint } } }
 *
 * 依赖：只用 Node 内置 https，无第三方库，兼容腾讯云 SCF（Node 16/18/20）。
 *
 * 环境变量（可选，但强烈建议）：
 *   APPLE_MUSIC_TOKEN = 从 music.apple.com 的 amp-api 请求头里复制的 Bearer token
 */

const https = require('https');

function get(url, headers, timeout = 8000) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (v) => { if (!done) { done = true; resolve(v); } };
    try {
      const req = https.get(url, { headers: headers || {} }, (res) => {
        // 跟随一次重定向
        if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location && /^https:/.test(res.headers.location)) {
          res.resume();
          get(res.headers.location, headers, timeout).then(finish);
          return;
        }
        let buf = '';
        res.setEncoding('utf8');
        res.on('data', (c) => {
          buf += c;
          if (buf.length > 8 * 1024 * 1024) { req.destroy(); finish({ status: res.statusCode, body: buf }); }
        });
        res.on('end', () => finish({ status: res.statusCode, body: buf }));
      });
      req.on('error', () => finish(null));
      req.setTimeout(timeout, () => { req.destroy(); finish(null); });
    } catch (e) { finish(null); }
  });
}

function pickVideo(text) {
  if (!text) return null;
  // 优先 mp4（浏览器 <video> 直接能播）
  const mp4 = text.match(/https:\/\/[\w.\-/]+?\.mp4(?:\?[^"'\s]*)?/);
  if (mp4) return mp4[0].replace(/\\u002F/g, '/');
  const m3u8 = text.match(/https:\/\/[\w.\-/]+?\.m3u8(?:\?[^"'\s]*)?/);
  if (m3u8) return m3u8[0].replace(/\\u002F/g, '/');
  return null;
}

module.exports = async (query, request) => {
  const id = String(query.id || '').replace(/\D/g, '');
  const sf = String(query.sf || 'cn').replace(/[^a-z]/gi, '') || 'cn';
  if (!id) {
    return { status: 400, body: { code: 400, message: 'missing id' } };
  }

  const token = process.env.APPLE_MUSIC_TOKEN || '';
  let animated = null;
  let staticUrl = null;
  let source = '';

  const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15';

  /* ① 有网页端 token：直接查 Apple Music 内部接口 */
  if (token) {
    const api = 'https://amp-api.music.apple.com/v1/catalog/' + sf + '/albums/' + id + '?extend=editorialVideo&include=artists';
    const r = await get(api, {
      Authorization: 'Bearer ' + token,
      Origin: 'https://music.apple.com',
      Referer: 'https://music.apple.com/' + sf + '/',
      Accept: 'application/json',
      'User-Agent': UA
    });
    if (r && r.status === 200 && r.body) {
      try {
        const j = JSON.parse(r.body);
        const item = (j.data && j.data[0]) || {};
        const art = (item.attributes && item.attributes.artwork) || {};
        staticUrl = (art.url || '').replace('{w}', '1000').replace('{h}', '1000').replace('{f}', 'jpg');
        animated = pickVideo(JSON.stringify(item));
        if (animated) source = 'amp-api';
      } catch (e) { /* 解析失败忽略 */ }
    }
  }

  /* ② 没有 token（或接口没给）：抓专辑页 HTML，从序列化数据里抽 mp4 */
  if (!animated) {
    const page = await get('https://music.apple.com/' + sf + '/album/' + id, {
      'User-Agent': UA,
      'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
      Accept: 'text/html,application/xhtml+xml'
    });
    if (page && page.body) {
      animated = pickVideo(page.body);
      if (animated) source = 'html';
    }
  }

  return {
    status: 200,
    body: {
      code: 200,
      data: {
        id: id,
        sf: sf,
        animated: animated || null,
        static: staticUrl || null,
        source: source,
        hint: animated ? '' : '未找到动态封面：该专辑可能没有 animated artwork，或 token 已过期'
      }
    }
  };
};
