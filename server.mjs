import http from 'node:http';
import {randomInt} from 'node:crypto';
import {networkInterfaces} from 'node:os';
import {readFileSync, mkdirSync} from 'node:fs';
import {dirname} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {renderBoutiqueQrSvg} from './qr.mjs';
import {answer, advance, createRoom, demand, join, issuePass, nextRound, recover, removePlayer, resetRoom, setWish, snapshot, start, upgradeRoom} from './game.mjs';

const alphabet='ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const dir = new URL('./data/', import.meta.url);
const dbPath = process.env.ROOM_DB || new URL('rooms.sqlite', dir).pathname;
if (dbPath !== ':memory:') mkdirSync(dirname(dbPath), {recursive:true});
const db = new DatabaseSync(dbPath);
db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;');
db.exec('CREATE TABLE IF NOT EXISTS rooms (code TEXT PRIMARY KEY, state TEXT NOT NULL, touched INTEGER NOT NULL)');
const ping = db.prepare('SELECT 1 AS ok');
const read = db.prepare('SELECT state FROM rooms WHERE code=?');
const insert = db.prepare('INSERT INTO rooms VALUES (?,?,?)');
const save = db.prepare('UPDATE rooms SET state=?, touched=? WHERE code=?');
const expire = db.prepare('DELETE FROM rooms WHERE touched < ?');
const types = {'index.html':'text/html', 'app.mjs':'text/javascript','games.mjs':'text/javascript','style.css':'text/css','reindeer.jpg':'image/jpeg'};
const assets = new Map(Object.entries(types).map(([file,type]) => [file,{type,body:readFileSync(new URL('./public/'+file,import.meta.url))}]));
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
  const send = (status,type,body) => {
    res.writeHead(status, {'Content-Type':type,'Cache-Control':'no-store','X-Content-Type-Options':'nosniff'});
    res.end(body);
  };
  const json = data => send(200,'application/json',JSON.stringify(data));
  try {
    const url = new URL(req.url,'http://localhost');
    const asset = assets.get(url.pathname === '/' ? 'index.html' : url.pathname.slice(1));
    if (asset && req.method === 'GET') return send(200,asset.type,asset.body);
    if (url.pathname === '/api/health' && req.method === 'GET') {
      ping.get();
      return json({ok:true});
    }
    if (url.pathname === '/qr' && req.method === 'GET') {
      const link = url.searchParams.get('link') || '';
      demand(/^https?:\/\/[^\s]+\/\?room=[A-Z0-9]{6}$/.test(link) && Buffer.byteLength(link) < 210, '邀請網址無效');
      return send(200,'image/svg+xml',renderBoutiqueQrSvg(link,{accent:'#153e38',fg:'#153e38',bg:'#ffffff'}));
    }
    const post = req.method === 'POST';
    const data = post ? await payload(req) : {};
    const now = Date.now();
    if (url.pathname === '/api/rooms' && post) {
      expire.run(now - 7 * 86400000);
      const room = createRoom(data);
      let code;
      do {code = Array.from({length:6},()=>alphabet[randomInt(alphabet.length)]).join('');} while (!/[A-Z]/.test(code) || !/[2-9]/.test(code) || read.get(code));
      insert.run(code,JSON.stringify(room),now);
      return json({code,token:room.players[0].token});
    }
    const match = /^\/api\/rooms\/([A-Z0-9]{6})(?:\/(join|recover|pass|next|remove|start|answer|wish|reset))?$/.exec(url.pathname);
    demand(match, '找不到頁面', 404);
    const [,code,action] = match;
    const row = read.get(code);
    demand(row, '找不到這個房間，請確認房號', 404);
    const room = JSON.parse(row.state);
    const upgraded = upgradeRoom(room);
    if (advance(room, now) || upgraded) save.run(JSON.stringify(room),now,code);
    if (post && (action === 'join' || action === 'recover')) {
      const token = action === 'join' ? join(room,data) : recover(room,data.recoveryCode);
      save.run(JSON.stringify(room),now,code);
      return json({code,token});
    }
    const index = room.players.findIndex(p => req.headers.authorization === 'Bearer '+p.token);
    demand(index >= 0, '請先加入房間', 401);
    if (post && action === 'remove') {
      const leaving = room.players[index].giftNumber === data.giftNumber;
      removePlayer(room,index,data.giftNumber);
      if (leaving) {
        if (room.players.length) save.run(JSON.stringify(room),now,code);
        else db.prepare('DELETE FROM rooms WHERE code=?').run(code);
        return json({left:true});
      }
    } else if (post && action==='pass') {
      const pass=issuePass(room,index,data.giftNumber,now);
      save.run(JSON.stringify(room),now,code);
      return json({pass});
    } else if (post && action==='next') nextRound(room,index,data.round,now);
    else if (post && action === 'start') start(room,index,now);
    else if (post && action === 'answer') answer(room,index,data,now);
    else if (post && action === 'wish') setWish(room,index,data.giftNumber);
    else if (post && action === 'reset') resetRoom(room,index,data);
    else demand(req.method === 'GET' && !action, '找不到操作', 404);
    if (post) save.run(JSON.stringify(room),now,code);
    const state = snapshot(room,index);
    if (['127.0.0.1','::1','::ffff:127.0.0.1'].includes(req.socket.remoteAddress)) {
      const ip = Object.values(networkInterfaces()).flat().find(v => v.family === 'IPv4' && !v.internal);
      if (ip) state.lanOrigin = 'http://'+ip.address+':'+server.address().port;
    }
    json(state);
  } catch (e) {
    if (!e.status) console.error(e);
    send(e.status || 500,'application/json',JSON.stringify({error:e.status ? e.message : '服務暫時無法使用'}));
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
