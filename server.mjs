import http from 'node:http';
import {randomInt} from 'node:crypto';
import {networkInterfaces} from 'node:os';
import {performance} from 'node:perf_hooks';
import {readFileSync, mkdirSync} from 'node:fs';
import {dirname} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {renderBoutiqueQrSvg} from './qr.mjs';
import {createTelemetry} from './telemetry.mjs';
import {answer, advance, createRoom, demand, join, issuePass, nextRound, recover, removePlayer, resetRoom, setWish, snapshot, start, upgradeRoom} from './game.mjs';

const alphabet='ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const dir = new URL('./data/', import.meta.url);
const dbPath = process.env.ROOM_DB || new URL('rooms.sqlite', dir).pathname;
if (dbPath !== ':memory:') mkdirSync(dirname(dbPath), {recursive:true});
const db = new DatabaseSync(dbPath);
db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;');
db.exec('CREATE TABLE IF NOT EXISTS rooms (code TEXT PRIMARY KEY, state TEXT NOT NULL, touched INTEGER NOT NULL)');
const telemetry = createTelemetry({db, dbPath, adminPassword: process.env.ADMIN_PASSWORD});
const ping = db.prepare('SELECT 1 AS ok');
const read = db.prepare('SELECT state FROM rooms WHERE code=?');
const insert = db.prepare('INSERT INTO rooms VALUES (?,?,?)');
const save = db.prepare('UPDATE rooms SET state=?, touched=? WHERE code=?');
const expire = db.prepare('DELETE FROM rooms WHERE touched < ?');
const types = {'index.html':'text/html; charset=utf-8', 'app.mjs':'text/javascript; charset=utf-8','games.mjs':'text/javascript; charset=utf-8','style.css':'text/css; charset=utf-8','reindeer.jpg':'image/jpeg'};
const assets = new Map(Object.entries(types).map(([file,type]) => [file,{type,body:readFileSync(new URL('./public/'+file,import.meta.url))}]));
const adminTypes = {'admin.html':'text/html; charset=utf-8', 'admin.mjs':'text/javascript; charset=utf-8', 'admin.css':'text/css; charset=utf-8'};
const adminAssets = new Map(Object.entries(adminTypes).map(([file,type]) => [file,{type,body:readFileSync(new URL('./public/'+file,import.meta.url))}]));

const gaId = (process.env.GA_MEASUREMENT_ID || '').trim();
if (/^G-[A-Z0-9]+$/i.test(gaId)) {
  const snippet = `<script async src="https://www.googletagmanager.com/gtag/js?id=${gaId}"></script><script>window.dataLayer=window.dataLayer||[];function gtag(){dataLayer.push(arguments);}gtag('js',new Date());gtag('config','${gaId}');</script></head>`;
  const indexAsset = assets.get('index.html');
  indexAsset.body = Buffer.from(indexAsset.body.toString('utf8').replace('</head>', snippet));
}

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
    if (url.pathname === '/admin' || url.pathname === '/admin/' || adminAssets.has(url.pathname.slice(1)) || url.pathname.startsWith('/api/admin/')) {
      routeKind = 'admin';
      demand(telemetry.isConfigured(), '找不到頁面', 404);
      const adminHeaders = {'X-Robots-Tag':'noindex, nofollow'};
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
        return json({authenticated: telemetry.isAuthenticated(req, now)}, adminHeaders);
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
        demand(telemetry.isAuthenticated(req, now), '請先登入管理後台', 401);
        return json(telemetry.getDashboardStats(now), adminHeaders);
      }
      demand(false, '找不到頁面', 404);
    }
    const asset = assets.get(url.pathname === '/' ? 'index.html' : url.pathname.slice(1));
    if (asset && req.method === 'GET') {
      if (url.pathname === '/') {
        routeKind = 'page';
        telemetry.recordPageView(req, url);
      } else {
        routeKind = 'asset';
      }
      return send(200,asset.type,asset.body);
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
    const post = req.method === 'POST';
    const data = post ? await payload(req) : {};
    const now = Date.now();
    if (url.pathname === '/api/rooms' && post) {
      routeKind = 'action';
      expire.run(now - 7 * 86400000);
      const room = createRoom(data);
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
    if (post && (action === 'join' || action === 'recover')) {
      const token = action === 'join' ? join(room,data) : recover(room,data.recoveryCode);
      save.run(JSON.stringify(room),now,code);
      if (action === 'join') {
        telemetry.onRoomJoined(code, room, now);
      } else {
        telemetry.onRoomRecovered(code, room, now);
        const rIdx = room.players.findIndex(p => p.token === token);
        if (rIdx >= 0) telemetry.touchPlayer(code, room, rIdx, now);
      }
      return json({code,token});
    }
    const index = room.players.findIndex(p => req.headers.authorization === 'Bearer '+p.token);
    demand(index >= 0, '請先加入房間', 401);
    const actorToken = room.players[index].token;
    if (post && action === 'remove') {
      const leaving = room.players[index].giftNumber === data.giftNumber;
      removePlayer(room,index,data.giftNumber);
      const roomClosed = leaving && !room.players.length;
      telemetry.onPlayerRemoved(code, room, data.giftNumber, roomClosed, now);
      if (leaving) {
        if (room.players.length) save.run(JSON.stringify(room),now,code);
        else db.prepare('DELETE FROM rooms WHERE code=?').run(code);
        return json({left:true});
      }
    } else if (post && action==='pass') {
      const pass=issuePass(room,index,data.giftNumber,now);
      save.run(JSON.stringify(room),now,code);
      telemetry.onPassIssued(code, room, now);
      telemetry.touchPlayer(code, room, index, now);
      return json({pass});
    } else if (post && action==='next') {
      nextRound(room,index,data.round,now);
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
    const currentIndex = room.players.findIndex(p => p.token === actorToken);
    telemetry.touchPlayer(code, room, currentIndex >= 0 ? currentIndex : index, now);
    const state = snapshot(room, currentIndex >= 0 ? currentIndex : index);
    if (['127.0.0.1','::1','::ffff:127.0.0.1'].includes(req.socket.remoteAddress)) {
      const ip = Object.values(networkInterfaces()).flat().find(v => v.family === 'IPv4' && !v.internal);
      if (ip) state.lanOrigin = 'http://'+ip.address+':'+server.address().port;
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
