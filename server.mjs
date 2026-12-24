import http from 'node:http';
import {createHash, randomInt} from 'node:crypto';
import {networkInterfaces} from 'node:os';
import {performance} from 'node:perf_hooks';
import {readFileSync, mkdirSync} from 'node:fs';
import {dirname} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {renderBoutiqueQrSvg} from './qr.mjs';
import {clientIp, createTelemetry, visitorNetwork} from './telemetry.mjs';
import {games} from './public/games.mjs';
import {answer, advance, createRoom, demand, door, hostAway, HOST_AWAY_MS, join, issuePass, nextRound, recover, removePlayer, resetRoom, setWish, snapshot, start, upgradeRoom} from './game.mjs';

const alphabet='ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const dir = new URL('./data/', import.meta.url);
const dbPath = process.env.ROOM_DB || new URL('rooms.sqlite', dir).pathname;
if (dbPath !== ':memory:') mkdirSync(dirname(dbPath), {recursive:true});
const db = new DatabaseSync(dbPath);
db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; PRAGMA secure_delete = ON;');
db.exec('CREATE TABLE IF NOT EXISTS rooms (code TEXT PRIMARY KEY, state TEXT NOT NULL, touched INTEGER NOT NULL)');
const telemetry = createTelemetry({db, dbPath, adminPassword: process.env.ADMIN_PASSWORD});
const ping = db.prepare('SELECT 1 AS ok');
const read = db.prepare('SELECT state, touched FROM rooms WHERE code=?');
const insert = db.prepare('INSERT INTO rooms VALUES (?,?,?)');
const save = db.prepare('UPDATE rooms SET state=?, touched=? WHERE code=?');
const touch = db.prepare('UPDATE rooms SET touched=? WHERE code=?');
// People open a room days before the party, so one still waiting to start is kept longer than one already played.
const day = 86400000, waitingDays = 14, playedDays = 7;
const expire = db.prepare("DELETE FROM rooms WHERE touched < ? OR (touched < ? AND CASE WHEN json_valid(state) THEN json_extract(state,'$.phase') END IS NOT 'lobby')");
// secure_delete zeroes freed space in the database file; the write-ahead log still holds old copies
// of every changed page until it is checkpointed and truncated.
const eraseOldPages = () => db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
function expireRooms(now) {
  expire.run(now - waitingDays * day, now - playedDays * day);
  eraseOldPages();
}
expireRooms(Date.now());
setInterval(() => expireRooms(Date.now()), 3600000).unref();
const awayMs = Number(process.env.HOST_AWAY_MS) || HOST_AWAY_MS;
// How many rooms one network may open in an hour: far above any party, low enough to stop a script.
const roomsPerHour = 30, opened = new Map();
let openedResetAt = 0;
function mayOpenRoom(req, now) {
  if (now >= openedResetAt) { opened.clear(); openedResetAt = now + 3600000; }
  const visitor = visitorNetwork(clientIp(req)), count = (opened.get(visitor) || 0) + 1;
  if (count > roomsPerHour) return false;
  opened.set(visitor, count);
  return true;
}
const startedAt = Date.now(); // who is online is only kept in memory: after a restart, count from here
const publicOrigin = (process.env.PUBLIC_ORIGIN || 'https://christmas-exchange.britad.com').trim().replace(/\/+$/,'');
const escHtml = s => String(s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
// Guide copy is rendered from the same game definitions the app uses, so the public rules cannot drift.
const guideGames = Object.values(games).map(g => `      <section class="info">
        <h2>${escHtml(g.icon)} ${escHtml(g.title)}（${escHtml(g.label)}）</h2>
        <p>${escHtml(g.description)}</p>
        <h3>三種回合</h3>
        <ul>
${g.steps.map(([name, text]) => `          <li><strong>${escHtml(name)}：</strong>${escHtml(text)}</li>`).join('\n')}
        </ul>
        <h3>規則</h3>
        <ol>
${g.rules.map(rule => `          <li>${escHtml(rule)}</li>`).join('\n')}
        </ol>
      </section>`).join('\n\n');
// Indexable pages and the day their copy last changed. Update the date when the text changes.
const pages = {'/': ['index.html','2026-12-24'], '/guide': ['guide.html','2026-12-23'], '/themes': ['themes.html','2026-12-22']};
const textFiles = new Map(Object.entries({
  '/robots.txt': ['text/plain; charset=utf-8', `User-agent: *
Allow: /
Disallow: /admin
Disallow: /api/
Disallow: /qr

Sitemap: ${publicOrigin}/sitemap.xml
`],
  '/sitemap.xml': ['application/xml; charset=utf-8', `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${Object.entries(pages).map(([path,[,day]]) => `  <url><loc>${publicOrigin}${path}</loc><lastmod>${day}</lastmod></url>`).join('\n')}
</urlset>
`],
  '/llms.txt': ['text/plain; charset=utf-8', `# 禮物俱樂部

> 免費的線上交換禮物派對遊戲，給 4～25 人的聖誕派對、尾牙或朋友聚會。每人帶一份實體禮物、用自己的手機加入，三款小遊戲決定誰帶走哪份禮物，每個人拿到的一定是別人帶來的禮物。免安裝、免註冊。

## 重點

- 人數：4～25 人，主持人也一起交換，滿 4 人可開始。
- 加入：掃等待室 QR Code 或輸入六碼房號，填暱稱與一句禮物提示。
- 回合：預設 3 輪、每輪最多 75 秒；可設定 1～18 輪、每輪 30～180 秒。
- 玩法：${Object.values(games).map(g => `${g.title}（${g.tagline}）`).join('、')}。
- 費用：免費。
- 資料：還沒開始的房間保留 14 天，開始後保留 7 天，期間有人回到房間就重新計算；到期自動清除。不需要電話或 Email。
- 語言：繁體中文（台灣）。

## 頁面

- [首頁與開房](${publicOrigin}/): 介紹、開房、輸入房號加入、常見問題
- [玩法說明](${publicOrigin}/guide): 三款玩法的完整規則與 8 人聚會主持範例
- [交換禮物主題](${publicOrigin}/themes): 36 個主題、預算怎麼訂、五種抽禮物方式比較、公告範本

## 作者

- [Brad 又做了個東西](https://portaly.cc/bradmakeitagain): 作者的作品總覽
`]
}));
const types = {'index.html':'text/html; charset=utf-8', 'guide.html':'text/html; charset=utf-8', 'themes.html':'text/html; charset=utf-8', 'app.mjs':'text/javascript; charset=utf-8','games.mjs':'text/javascript; charset=utf-8','style.css':'text/css; charset=utf-8','reindeer.jpg':'image/jpeg','og.jpg':'image/jpeg','icon-192.png':'image/png','favicon.ico':'image/x-icon','indexnow.txt':'text/plain; charset=utf-8'};
const assets = new Map(Object.entries(types).map(([file,type]) => [file,{type,body:readFileSync(new URL('./public/'+file,import.meta.url))}]));
const styleVersion = createHash('sha1').update(assets.get('style.css').body).digest('hex').slice(0,10);
for (const file of ['index.html','guide.html','themes.html']) {
  const asset = assets.get(file);
  asset.body = Buffer.from(asset.body.toString('utf8').replace('/style.css', '/style.css?v=' + styleVersion).replace('__GAMES__', () => guideGames).replaceAll('__ORIGIN__', publicOrigin));
}
const adminTypes = {'admin.html':'text/html; charset=utf-8', 'admin.mjs':'text/javascript; charset=utf-8', 'admin.css':'text/css; charset=utf-8'};
const adminAssets = new Map(Object.entries(adminTypes).map(([file,type]) => [file,{type,body:readFileSync(new URL('./public/'+file,import.meta.url))}]));

const gaId = (process.env.GA_MEASUREMENT_ID || '').trim();
if (/^G-[A-Z0-9]+$/i.test(gaId)) {
  const snippet = `<script async src="https://www.googletagmanager.com/gtag/js?id=${gaId}"></script><script>window.dataLayer=window.dataLayer||[];function gtag(){dataLayer.push(arguments);}gtag('js',new Date());gtag('config','${gaId}');</script></head>`;
  for (const file of ['index.html','guide.html','themes.html']) {
    const htmlAsset = assets.get(file);
    htmlAsset.body = Buffer.from(htmlAsset.body.toString('utf8').replace('</head>', snippet));
  }
}

// Only the scripts written in these pages may run, plus Google Analytics when it is switched on.
// Not used on the guide with the ad: the ad brings scripts from many addresses of its own.
const google = gaId ? ' https://www.googletagmanager.com https://*.google-analytics.com https://*.analytics.google.com' : '';
function policyFor(body) {
  const inline = [...body.toString('utf8').matchAll(/<script>([\s\S]*?)<\/script>/g)]
    .map(([, code]) => ` 'sha256-${createHash('sha256').update(code).digest('base64')}'`).join('');
  return `default-src 'none'; script-src 'self'${inline}${google}; style-src 'self' 'unsafe-inline'; img-src 'self' data:${google}; ` +
    `connect-src 'self' https://useful.britad.com${google}; base-uri 'none'; form-action 'self'; frame-ancestors 'self'`;
}
for (const list of [assets, adminAssets]) for (const asset of list.values()) if (asset.type.startsWith('text/html')) asset.policy = policyFor(asset.body);

for (const asset of assets.values()) asset.etag = '"' + createHash('sha1').update(asset.body).digest('hex').slice(0,16) + '"';
const notFound = `<!doctype html><html lang="zh-Hant"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><title>找不到這個頁面｜禮物俱樂部</title><link rel="stylesheet" href="/style.css?v=${styleVersion}"><main><section class="info"><h1>找不到這個頁面</h1><p>連結可能打錯了。</p><p><a class="lead-link" href="/">回首頁開房間 →</a></p></section></main></html>`;

// Keep the unmodified guide for aliases and links with invitation parameters.
const publicGuide = Buffer.from(assets.get('guide.html').body.toString().replace(
  '<!-- GUIDE_AD -->', () => readFileSync(new URL('./public/guide-ad.html', import.meta.url), 'utf8')
));

async function payload(req) {
  let size = 0, chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    demand(size <= 4096, '內容太長', 413);
    chunks.push(chunk);
  }
  try {
    const data = JSON.parse(Buffer.concat(chunks).toString());
    if (data && typeof data === 'object' && !Array.isArray(data)) return data;
  } catch {}
  demand(false, '格式錯誤');
}
const server = http.createServer(async (req,res) => {
  const t0 = performance.now();
  let routeKind = 'other';
  let pathname = req.url || '/';
  const send = (status,type,body,extraHeaders={},errorMessage='') => {
    res.writeHead(status, {'Content-Type':type,'Cache-Control':'no-store','X-Content-Type-Options':'nosniff',...extraHeaders});
    res.end(body);
    if ((routeKind !== 'health' && routeKind !== 'admin') || status >= 500) {
      telemetry.recordRequestMetric(routeKind, status, performance.now() - t0, req.method || 'GET', pathname, errorMessage);
    }
  };
  const json = (data, extraHeaders) => send(200,'application/json; charset=utf-8',JSON.stringify(data),extraHeaders);
  try {
    const url = new URL(req.url,'http://localhost');
    pathname = url.pathname;
    // Link checkers and crawlers send HEAD; Node leaves the body out of the reply.
    if (req.method === 'HEAD' && !pathname.startsWith('/api/')) req.method = 'GET';
    if (url.pathname === '/admin' || url.pathname === '/admin/' || adminAssets.has(url.pathname.slice(1)) || url.pathname.startsWith('/api/admin/')) {
      routeKind = 'admin';
      demand(telemetry.isConfigured(), '找不到頁面', 404);
      const adminHeaders = {'X-Robots-Tag':'noindex, nofollow', 'Content-Security-Policy': adminAssets.get('admin.html').policy};
      if ((url.pathname === '/admin' || url.pathname === '/admin/') && req.method === 'GET') {
        const htmlAsset = adminAssets.get('admin.html');
        return send(200, htmlAsset.type, htmlAsset.body, adminHeaders);
      }
      const adminAsset = adminAssets.get(url.pathname.slice(1));
      if (adminAsset && req.method === 'GET') {
        return send(200, adminAsset.type, adminAsset.body, adminHeaders);
      }
      const now = Date.now();
      if (url.pathname === '/api/admin/session' && req.method === 'GET') {
        return json({authenticated: telemetry.authorize(req, now).ok}, adminHeaders);
      }
      if (url.pathname === '/api/admin/login' && req.method === 'POST') {
        const data = await payload(req);
        const result = telemetry.login(req, data.password, now);
        demand(result.ok, result.error, result.status);
        return json({ok: true}, {...adminHeaders, 'Set-Cookie': result.cookie});
      }
      if (url.pathname === '/api/admin/logout' && req.method === 'POST') {
        const clearCookie = telemetry.logout(req);
        return json({ok: true}, {...adminHeaders, 'Set-Cookie': clearCookie});
      }
      if (url.pathname === '/api/admin/stats' && req.method === 'GET') {
        const access = telemetry.authorize(req, now);
        demand(access.ok, access.error, access.status);
        return json(telemetry.getDashboardStats(now), adminHeaders);
      }
      demand(false, '找不到頁面', 404);
    }
    const textFile = textFiles.get(url.pathname);
    if (textFile && req.method === 'GET') {
      routeKind = 'asset';
      return send(200, textFile[0], textFile[1], {'Cache-Control':'public, max-age=3600'});
    }
    const asset = assets.get(pages[url.pathname]?.[0] ?? url.pathname.slice(1));
    if (asset && req.method === 'GET') {
      if (pages[url.pathname]) {
        routeKind = 'page';
        telemetry.recordPageView(req, url);
      } else {
        routeKind = 'asset';
        if (!asset.type.startsWith('text/html')) {
          // Versioned styles and images may be kept; scripts are checked on every visit.
          const keep = url.searchParams.get('v') === styleVersion ? 'public, max-age=31536000, immutable' : asset.type.startsWith('image/') ? 'public, max-age=86400' : 'no-cache';
          const headers = {ETag: asset.etag, 'Cache-Control': keep};
          if (req.headers['if-none-match'] === asset.etag) return send(304, asset.type, '', headers);
          return send(200, asset.type, asset.body, headers);
        }
      }
      // Room invites share the home document; keep them out of search results.
      const withAd = url.pathname === '/guide' && !url.search;
      const headers = {'Referrer-Policy':'strict-origin-when-cross-origin'};
      if (!withAd) headers['Content-Security-Policy'] = asset.policy;
      if (url.searchParams.has('room')) headers['X-Robots-Tag'] = 'noindex';
      return send(200, asset.type, withAd ? publicGuide : asset.body, headers);
    }
    if (url.pathname === '/api/health' && req.method === 'GET') {
      routeKind = 'health';
      ping.get();
      return json({ok:true});
    }
    if (url.pathname === '/qr' && req.method === 'GET') {
      routeKind = 'qr';
      const link = url.searchParams.get('link') || '';
      demand(/^https?:\/\/[^\s]+\/\?room=[A-Z0-9]{6}$/.test(link) && Buffer.byteLength(link) < 210, '邀請網址無效');
      telemetry.recordQrLoad(req);
      return send(200,'image/svg+xml',renderBoutiqueQrSvg(link,{accent:'#153e38',fg:'#153e38',bg:'#ffffff'}));
    }
    if (req.method === 'GET' && !url.pathname.startsWith('/api/')) return send(404, 'text/html; charset=utf-8', notFound, {}, '找不到頁面');
    const post = req.method === 'POST';
    const data = post ? await payload(req) : {};
    const now = Date.now();
    if (url.pathname === '/api/rooms' && post) {
      routeKind = 'action';
      const room = createRoom(data);
      demand(mayOpenRoom(req, now), '這個網路一小時內開了太多房間，請晚點再試', 429);
      expireRooms(now);
      let code;
      do {code = Array.from({length:6},()=>alphabet[randomInt(alphabet.length)]).join('');} while (!/[A-Z]/.test(code) || !/[2-9]/.test(code) || read.get(code));
      insert.run(code,JSON.stringify(room),now);
      telemetry.onRoomCreated(code, room, now);
      return json({code,token:room.players[0].token});
    }
    const match = /^\/api\/rooms\/([A-Z0-9]{6})(?:\/(join|recover|pass|next|remove|start|answer|wish|reset))?$/.exec(url.pathname);
    routeKind = match ? (post ? 'action' : 'poll') : 'other';
    demand(match, '找不到頁面', 404);
    const [,code,action] = match;
    const row = read.get(code);
    demand(row, '找不到這個房間，請確認房號', 404);
    const room = JSON.parse(row.state);
    const upgraded = upgradeRoom(room);
    const advanced = advance(room, now);
    if (advanced || upgraded) save.run(JSON.stringify(room),now,code);
    if (advanced) telemetry.onRoundSettled(code, room, 'timeout', now);
    // Asked before anyone fills in the join form; looking does not keep a room alive
    if (!post && !action && url.searchParams.has('door')) return json({door: door(room)});
    if (post && (action === 'join' || action === 'recover')) {
      const seats = room.players.length;
      const token = action === 'join' ? join(room,data) : recover(room,data.recoveryCode);
      save.run(JSON.stringify(room),now,code);
      if (room.players.length > seats) {
        telemetry.onRoomJoined(code, room, now);
      } else {
        if (action === 'recover') telemetry.onRoomRecovered(code, room, now);
        const rIdx = room.players.findIndex(p => p.token === token);
        if (rIdx >= 0) telemetry.touchPlayer(code, room, rIdx, now);
      }
      return json({code,token});
    }
    const index = room.players.findIndex(p => req.headers.authorization === 'Bearer '+p.token);
    demand(index >= 0, '請先加入房間', 401);
    const actorToken = room.players[index].token;
    let touched = post || advanced || upgraded ? now : row.touched;
    if (now - touched > day) touch.run(touched = now, code);
    const hostIsAway = () => hostAway(room, Math.max(startedAt, telemetry.lastSeen(code, room.players[0].giftNumber)), now, awayMs);
    if (post && action === 'remove') {
      const leaving = room.players[index].giftNumber === data.giftNumber;
      removePlayer(room,index,data.giftNumber);
      const roomClosed = leaving && !room.players.length;
      telemetry.onPlayerRemoved(code, room, data.giftNumber, roomClosed, now);
      if (leaving) {
        if (room.players.length) save.run(JSON.stringify(room),now,code);
        else db.prepare('DELETE FROM rooms WHERE code=?').run(code);
        eraseOldPages();
        return json({left:true});
      }
    } else if (post && action==='pass') {
      const pass=issuePass(room,index,data.giftNumber,now);
      save.run(JSON.stringify(room),now,code);
      telemetry.onPassIssued(code, room, now);
      telemetry.touchPlayer(code, room, index, now);
      return json({pass});
    } else if (post && action==='next') {
      nextRound(room,index,data.round,now,hostIsAway());
      telemetry.onPhaseUpdated(code, room, now);
    } else if (post && action === 'start') {
      start(room,index,now);
      telemetry.onGameStarted(code, room, now);
    } else if (post && action === 'answer') {
      const prevPhase = room.phase;
      answer(room,index,data,now);
      if (prevPhase === 'playing' && room.phase !== 'playing') telemetry.onRoundSettled(code, room, 'early', now);
    } else if (post && action === 'wish') {
      setWish(room,index,data.giftNumber);
      if (data.giftNumber) telemetry.onWishSet(code, room, now);
    } else if (post && action === 'reset') {
      resetRoom(room,index,data);
      telemetry.onRoomReset(code, room, now);
    } else demand(req.method === 'GET' && !action, '找不到操作', 404);
    if (post) save.run(JSON.stringify(room),now,code);
    if (action === 'remove') eraseOldPages();
    const currentIndex = room.players.findIndex(p => p.token === actorToken);
    telemetry.touchPlayer(code, room, currentIndex >= 0 ? currentIndex : index, now);
    const state = snapshot(room, currentIndex >= 0 ? currentIndex : index);
    if (room.phase === 'reveal') state.hostAway = hostIsAway();
    // The last whole day (Taipei time) the room is certain to be there
    if (room.phase === 'lobby') state.keepUntil = new Date(touched + (waitingDays - 1) * day + 8 * 3600000).toISOString().slice(0, 10);
    if (['127.0.0.1','::1','::ffff:127.0.0.1'].includes(req.socket.remoteAddress)) {
      const ip = Object.values(networkInterfaces()).flat().find(v => v.family === 'IPv4' && !v.internal);
      if (ip) state.lanOrigin = 'http://'+ip.address+':'+server.address().port;
    }
    // Phones ask every second. One that already has this exact state gets a few bytes back.
    if (!post && url.searchParams.has('seen')) {
      const {serverTime, ...view} = state;
      const seen = createHash('sha1').update(JSON.stringify(view)).digest('hex').slice(0,16);
      if (url.searchParams.get('seen') === seen) return json({same: true, serverTime});
      state.seen = seen;
    }
    json(state);
  } catch (e) {
    if (!e.status) console.error(e);
    send(e.status || 500,'application/json; charset=utf-8',JSON.stringify({error:e.status ? e.message : '服務暫時無法使用'}),{},e.message || '服務暫時無法使用');
  }
});
const port = Number(process.env.PORT || 3225);
server.listen(port, process.env.HOST || '0.0.0.0', () => {
  const addresses = Object.values(networkInterfaces()).flat().filter(ip => ip.family === 'IPv4' && !ip.internal);
  console.log('本機開啟 http://localhost:'+server.address().port);
  for (const {address} of addresses) console.log('同網路手機使用 http://'+address+':'+server.address().port);
});
let closing = false;
function shutdown() {
  if (closing) return;
  closing = true;
  server.close(() => {
    try { db.close(); } catch {}
    process.exit(0);
  });
  setTimeout(() => process.exit(0), 5000).unref();
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
