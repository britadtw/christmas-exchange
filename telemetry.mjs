import {createHash, randomBytes, timingSafeEqual} from 'node:crypto';
import {statSync} from 'node:fs';
import {isIPv6} from 'node:net';

const TZ_OFFSET_MS = 8 * 3600000; // Asia/Taipei (UTC+8)
const ONLINE_WINDOW_MS = 12000;
const SESSION_TTL_MS = 7 * 86400000;
const LOGIN_WINDOW_MS = 10 * 60000;
const LOGIN_MAX_ATTEMPTS = 5; // wrong passwords per visitor and window
const LOGIN_MAX_TOTAL = 100; // and from everyone together, so changing address does not buy more

const BOT_RE = /bot|spider|crawler|slurp|uptimerobot|uptime-kuma|host-health|curl\/|wget\/|python-requests|go-http-client|headlesschrome|lighthouse|facebookexternalhit|facebot|twitterbot|telegrambot|discordbot|whatsapp|line-poker|preview/i;

export function taipeiDay(ms) {
  return new Date(ms + TZ_OFFSET_MS).toISOString().slice(0, 10);
}

export function hourBucket(ms) {
  return Math.floor(ms / 3600000) * 3600000;
}

function isTrustedProxy(remoteAddress = '') {
  return (
    remoteAddress === '127.0.0.1' ||
    remoteAddress === '::1' ||
    remoteAddress === '::ffff:127.0.0.1' ||
    /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(remoteAddress.replace(/^::ffff:/, ''))
  );
}

export function clientIp(req) {
  const remote = req.socket?.remoteAddress || '';
  if (!isTrustedProxy(remote)) return remote || '0.0.0.0';
  const cf = req.headers['cf-connecting-ip'];
  if (typeof cf === 'string' && cf.trim()) return cf.trim();
  const real = req.headers['x-real-ip'];
  if (typeof real === 'string' && real.trim()) return real.trim();
  const xff = req.headers['x-forwarded-for'];
  if (typeof xff === 'string' && xff.trim()) return xff.split(',')[0].trim();
  return remote || '0.0.0.0';
}

// One visitor = one IPv4 address, or one IPv6 /64 (a single home can use every address inside it).
export function visitorNetwork(address) {
  const ip = String(address || '').trim().toLowerCase();
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(ip);
  if (mapped) return mapped[1];
  if (!isIPv6(ip)) return ip || 'unknown';
  const [head, tail] = ip.split('%')[0].split('::');
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const groups = tail === undefined ? left : [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill('0'), ...right];
  return groups.slice(0, 4).map(g => parseInt(g, 16).toString(16)).join(':');
}

export function classifyVisit(req, url) {
  const ua = String(req.headers['user-agent'] || '');
  if (!ua || BOT_RE.test(ua)) return {isBot: true, device: 'Bot', source: 'Bot', entry: 'bot'};

  const device = /iPhone|iPad|iPod/i.test(ua)
    ? 'iOS'
    : /Android/i.test(ua)
      ? 'Android'
      : /Macintosh|Windows NT|Linux x86_64|CrOS/i.test(ua)
        ? 'Desktop'
        : 'Other';

  const hasInvite = Boolean(url.searchParams.get('room'));
  const entry = hasInvite ? '邀請連結 (?room=)' : url.pathname === '/guide' ? '玩法說明 (/guide)' : '首頁大廳 (/)';

  const utm = (url.searchParams.get('utm_source') || '').trim().replace(/[^\w.\-\u4e00-\u9fff ]/g, '').slice(0, 28);
  let source = '';
  if (utm) {
    source = 'UTM: ' + utm;
  } else {
    let refHost = '';
    const rawRef = String(req.headers.referer || req.headers.referrer || '');
    if (rawRef) {
      try {
        refHost = new URL(rawRef).hostname.toLowerCase().replace(/^www\./, '');
      } catch {}
    }
    const ownHost = String(req.headers.host || '').split(':')[0].toLowerCase().replace(/^www\./, '');
    if (refHost && refHost === ownHost) refHost = '';

    if (refHost.includes('line.me') || /\bLine\//i.test(ua)) source = 'LINE';
    else if (refHost.includes('instagram.com') || /Instagram/i.test(ua)) source = 'Instagram';
    else if (refHost.includes('threads.net') || refHost.includes('threads.com') || /Barcelona/i.test(ua)) source = 'Threads';
    else if (refHost.includes('facebook.com') || refHost.includes('fb.com') || /FBAN|FBAV/i.test(ua)) source = 'Facebook';
    else if (refHost.includes('google.')) source = 'Google 搜尋';
    else if (refHost.includes('bing.com') || refHost.includes('duckduckgo.com') || refHost.includes('yahoo.')) source = '其他搜尋引擎';
    else if (refHost.includes('github.com')) source = 'GitHub';
    else if (refHost === 't.co' || refHost.includes('twitter.com') || refHost.includes('x.com')) source = 'X (Twitter)';
    else if (refHost.includes('dcard.tw')) source = 'Dcard';
    else if (refHost.includes('ptt.cc')) source = 'PTT';
    else if (refHost) source = refHost.slice(0, 32);
    else source = hasInvite ? '掃碼 / 邀請直連' : '直接開啟 / 書籤';
  }

  return {isBot: false, device, source, entry, hasInvite};
}

function parseCookies(header = '') {
  const out = {};
  for (const part of String(header).split(';')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    out[part.slice(0, eq).trim()] = part.slice(eq + 1).trim();
  }
  return out;
}

function digestSecret(text) {
  return createHash('sha256').update('christmas-exchange-admin:' + text).digest();
}

function percentile95(samples) {
  if (!samples.length) return 0;
  const sorted = [...samples].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95));
  return Math.round(sorted[idx] * 10) / 10;
}

export function createTelemetry({db, dbPath = ':memory:', adminPassword = ''}) {
  const configuredPassword = String(adminPassword || '').trim();
  const passwordDigest = configuredPassword ? digestSecret(configuredPassword) : null;
  const startedAt = Date.now();

  db.exec(`
    CREATE TABLE IF NOT EXISTS daily_salts (
      day TEXT PRIMARY KEY,
      salt TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS traffic_hourly (
      hour INTEGER PRIMARY KEY,
      pv INTEGER NOT NULL DEFAULT 0,
      uv INTEGER NOT NULL DEFAULT 0,
      invite_pv INTEGER NOT NULL DEFAULT 0,
      qr_loads INTEGER NOT NULL DEFAULT 0,
      bot_hits INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS traffic_daily (
      day TEXT PRIMARY KEY,
      pv INTEGER NOT NULL DEFAULT 0,
      uv INTEGER NOT NULL DEFAULT 0,
      invite_pv INTEGER NOT NULL DEFAULT 0,
      qr_loads INTEGER NOT NULL DEFAULT 0,
      bot_hits INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS traffic_visitors (
      bucket TEXT NOT NULL,
      hash TEXT NOT NULL,
      PRIMARY KEY (bucket, hash)
    );
    CREATE TABLE IF NOT EXISTS traffic_dim (
      day TEXT NOT NULL,
      kind TEXT NOT NULL,
      label TEXT NOT NULL,
      hits INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (day, kind, label)
    );
    CREATE TABLE IF NOT EXISTS party_sessions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      code TEXT NOT NULL,
      session_seq INTEGER NOT NULL DEFAULT 1,
      game TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      started_at INTEGER,
      finished_at INTEGER,
      updated_at INTEGER NOT NULL,
      phase TEXT NOT NULL,
      player_count INTEGER NOT NULL DEFAULT 1,
      peak_players INTEGER NOT NULL DEFAULT 1,
      capacity INTEGER NOT NULL DEFAULT 25,
      rounds_total INTEGER NOT NULL DEFAULT 3,
      seconds_per_round INTEGER NOT NULL DEFAULT 75,
      rounds_completed INTEGER NOT NULL DEFAULT 0,
      early_settles INTEGER NOT NULL DEFAULT 0,
      timeout_settles INTEGER NOT NULL DEFAULT 0,
      recover_count INTEGER NOT NULL DEFAULT 0,
      pass_count INTEGER NOT NULL DEFAULT 0,
      wish_count INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_party_sessions_created ON party_sessions(created_at);
    CREATE INDEX IF NOT EXISTS idx_party_sessions_code ON party_sessions(code, id DESC);
  `);

  const stmts = {
    getSalt: db.prepare('SELECT salt FROM daily_salts WHERE day = ?'),
    insertSalt: db.prepare('INSERT OR IGNORE INTO daily_salts (day, salt) VALUES (?, ?)'),
    pruneSalts: db.prepare('DELETE FROM daily_salts WHERE day < ?'),
    pruneVisitors: db.prepare('DELETE FROM traffic_visitors WHERE bucket LIKE \'d:%\' AND bucket < ?'),
    pruneHourVisitors: db.prepare('DELETE FROM traffic_visitors WHERE bucket LIKE \'h:%\' AND CAST(SUBSTR(bucket, 3) AS INTEGER) < ?'),
    insertVisitor: db.prepare('INSERT OR IGNORE INTO traffic_visitors (bucket, hash) VALUES (?, ?)'),
    upsertHourly: db.prepare(`
      INSERT INTO traffic_hourly (hour, pv, uv, invite_pv, qr_loads, bot_hits)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(hour) DO UPDATE SET
        pv = pv + excluded.pv,
        uv = uv + excluded.uv,
        invite_pv = invite_pv + excluded.invite_pv,
        qr_loads = qr_loads + excluded.qr_loads,
        bot_hits = bot_hits + excluded.bot_hits
    `),
    upsertDaily: db.prepare(`
      INSERT INTO traffic_daily (day, pv, uv, invite_pv, qr_loads, bot_hits)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(day) DO UPDATE SET
        pv = pv + excluded.pv,
        uv = uv + excluded.uv,
        invite_pv = invite_pv + excluded.invite_pv,
        qr_loads = qr_loads + excluded.qr_loads,
        bot_hits = bot_hits + excluded.bot_hits
    `),
    upsertDim: db.prepare(`
      INSERT INTO traffic_dim (day, kind, label, hits)
      VALUES (?, ?, ?, 1)
      ON CONFLICT(day, kind, label) DO UPDATE SET hits = hits + 1
    `),
    latestSession: db.prepare('SELECT * FROM party_sessions WHERE code = ? ORDER BY id DESC LIMIT 1'),
    insertSession: db.prepare(`
      INSERT INTO party_sessions (
        code, session_seq, game, created_at, started_at, finished_at, updated_at,
        phase, player_count, peak_players, capacity, rounds_total, seconds_per_round
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `),
    updatePlayers: db.prepare(`
      UPDATE party_sessions
      SET player_count = ?, peak_players = MAX(peak_players, ?), phase = ?, updated_at = ?
      WHERE id = ?
    `),
    updateStart: db.prepare(`
      UPDATE party_sessions
      SET started_at = COALESCE(started_at, ?),
          phase = ?,
          player_count = ?,
          peak_players = MAX(peak_players, ?),
          updated_at = ?
      WHERE id = ?
    `),
    updateSettle: db.prepare(`
      UPDATE party_sessions
      SET rounds_completed = rounds_completed + 1,
          early_settles = early_settles + ?,
          timeout_settles = timeout_settles + ?,
          phase = ?,
          finished_at = CASE WHEN ? = 'done' THEN COALESCE(finished_at, ?) ELSE finished_at END,
          updated_at = ?
      WHERE id = ?
    `),
    updatePhase: db.prepare('UPDATE party_sessions SET phase = ?, updated_at = ? WHERE id = ?'),
    incRecover: db.prepare('UPDATE party_sessions SET recover_count = recover_count + 1, updated_at = ? WHERE id = ?'),
    incPass: db.prepare('UPDATE party_sessions SET pass_count = pass_count + 1, updated_at = ? WHERE id = ?'),
    incWish: db.prepare('UPDATE party_sessions SET wish_count = wish_count + 1, updated_at = ? WHERE id = ?'),
    listRooms: db.prepare('SELECT code, state, touched FROM rooms ORDER BY touched DESC'),
    hourlyRange: db.prepare('SELECT * FROM traffic_hourly WHERE hour >= ? ORDER BY hour ASC'),
    dailyRange: db.prepare('SELECT * FROM traffic_daily WHERE day >= ? ORDER BY day ASC'),
    allTrafficTotals: db.prepare(`
      SELECT COALESCE(SUM(pv),0) AS pv, COALESCE(SUM(uv),0) AS uv,
             COALESCE(SUM(invite_pv),0) AS invitePv, COALESCE(SUM(qr_loads),0) AS qrLoads,
             COALESCE(SUM(bot_hits),0) AS botHits
      FROM traffic_daily
    `),
    rangeTrafficTotals: db.prepare(`
      SELECT COALESCE(SUM(pv),0) AS pv, COALESCE(SUM(uv),0) AS uv,
             COALESCE(SUM(invite_pv),0) AS invitePv, COALESCE(SUM(qr_loads),0) AS qrLoads,
             COALESCE(SUM(bot_hits),0) AS botHits
      FROM traffic_daily WHERE day >= ?
    `),
    dimsSince: db.prepare(`
      SELECT kind, label, SUM(hits) AS hits
      FROM traffic_dim
      WHERE day >= ?
      GROUP BY kind, label
      ORDER BY hits DESC
    `),
    sessionsSince: db.prepare('SELECT * FROM party_sessions WHERE created_at >= ?'),
    allSessions: db.prepare('SELECT * FROM party_sessions')
  };

  // Backfill any pre-existing rooms not yet tracked in party_sessions
  for (const row of stmts.listRooms.all()) {
    if (stmts.latestSession.get(row.code)) continue;
    try {
      const room = JSON.parse(row.state);
      const count = Array.isArray(room.players) ? room.players.length : 1;
      const started = room.phase && room.phase !== 'lobby' ? row.touched : null;
      const finished = room.phase === 'done' ? row.touched : null;
      stmts.insertSession.run(
        row.code,
        1,
        room.game || 'sleigh',
        row.touched,
        started,
        finished,
        row.touched,
        room.phase || 'lobby',
        count,
        count,
        room.settings?.capacity ?? 25,
        room.settings?.rounds ?? 3,
        room.settings?.seconds ?? 75
      );
    } catch {}
  }

  // In-memory structures (no disk writes on 1s room polling)
  const presence = new Map(); // code -> Map<giftNumber, lastSeenMs>
  const minuteMetrics = new Map(); // minuteEpoch -> { requests, pollRequests, actionRequests, errors4xx, errors5xx, durations: [] }
  const clientErrorCounts = new Map(); // "status message" -> count
  const recentServerErrors = []; // [{ at, method, path, message }]
  const adminSessions = new Map(); // token -> expiresAt
  const loginFailures = new Map(); // visitor network -> wrong passwords in this window
  let loginTotal = 0, loginResetAt = 0;
  let lastPruneDay = '';

  function saltForDay(day, now) {
    let row = stmts.getSalt.get(day);
    if (!row) {
      const generated = randomBytes(16).toString('hex');
      stmts.insertSalt.run(day, generated);
      row = stmts.getSalt.get(day);
    }
    if (lastPruneDay !== day) {
      lastPruneDay = day;
      const twoDaysAgo = taipeiDay(now - 2 * 86400000);
      const keepVisitorsSince = 'd:' + taipeiDay(now - 35 * 86400000);
      stmts.pruneSalts.run(twoDaysAgo);
      stmts.pruneVisitors.run(keepVisitorsSince);
      stmts.pruneHourVisitors.run(now - 48 * 3600000);
    }
    return row.salt;
  }

  function ensureSessionRow(code, room, now) {
    let cur = stmts.latestSession.get(code);
    if (!cur) {
      const count = room.players?.length || 1;
      stmts.insertSession.run(
        code,
        1,
        room.game || 'sleigh',
        now,
        room.phase !== 'lobby' ? now : null,
        room.phase === 'done' ? now : null,
        now,
        room.phase || 'lobby',
        count,
        count,
        room.settings?.capacity ?? 25,
        room.settings?.rounds ?? 3,
        room.settings?.seconds ?? 75
      );
      cur = stmts.latestSession.get(code);
    }
    return cur;
  }

  function recordRequestMetric(kind, status, durationMs, method, pathname, errorMessage, now = Date.now()) {
    const minute = Math.floor(now / 60000) * 60000;
    let bucket = minuteMetrics.get(minute);
    if (!bucket) {
      bucket = {requests: 0, pollRequests: 0, actionRequests: 0, errors4xx: 0, errors5xx: 0, durations: []};
      minuteMetrics.set(minute, bucket);
      if (minuteMetrics.size > 75) {
        const cutoff = minute - 65 * 60000;
        for (const k of minuteMetrics.keys()) if (k < cutoff) minuteMetrics.delete(k);
      }
    }
    bucket.requests++;
    if (kind === 'poll') bucket.pollRequests++;
    else if (kind === 'action') bucket.actionRequests++;
    if (bucket.durations.length < 600) bucket.durations.push(durationMs);

    if (status >= 400 && status < 500 && kind !== 'admin') {
      bucket.errors4xx++;
      const key = status + ' · ' + (errorMessage || '請求無效');
      clientErrorCounts.set(key, (clientErrorCounts.get(key) || 0) + 1);
    } else if (status >= 500) {
      bucket.errors5xx++;
      recentServerErrors.unshift({
        at: now,
        method,
        path: pathname,
        message: String(errorMessage || 'Internal Server Error').slice(0, 200)
      });
      if (recentServerErrors.length > 25) recentServerErrors.length = 25;
    }
  }

  // One write to disk instead of one for every counter.
  function together(work) {
    db.exec('BEGIN IMMEDIATE');
    try {
      work();
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
  }

  const recordPageView = (req, url, now = Date.now()) => together(() => countPageView(req, url, now));
  const recordQrLoad = (req, now = Date.now()) => together(() => countQrLoad(req, now));

  function countPageView(req, url, now) {
    const day = taipeiDay(now);
    const hour = hourBucket(now);
    const info = classifyVisit(req, url);
    if (info.isBot) {
      stmts.upsertHourly.run(hour, 0, 0, 0, 0, 1);
      stmts.upsertDaily.run(day, 0, 0, 0, 0, 1);
      return;
    }
    const salt = saltForDay(day, now);
    const ip = clientIp(req);
    const ua = String(req.headers['user-agent'] || '');
    const hash = createHash('sha256').update(salt + '|' + ip + '|' + ua).digest('hex').slice(0, 16);
    const isNewDayUv = stmts.insertVisitor.run('d:' + day, hash).changes > 0 ? 1 : 0;
    const isNewHourUv = stmts.insertVisitor.run('h:' + hour, hash).changes > 0 ? 1 : 0;
    const invitePv = info.hasInvite ? 1 : 0;

    stmts.upsertHourly.run(hour, 1, isNewHourUv, invitePv, 0, 0);
    stmts.upsertDaily.run(day, 1, isNewDayUv, invitePv, 0, 0);
    stmts.upsertDim.run(day, 'source', info.source);
    stmts.upsertDim.run(day, 'device', info.device);
    stmts.upsertDim.run(day, 'entry', info.entry);
  }

  function countQrLoad(req, now) {
    const ua = String(req.headers['user-agent'] || '');
    if (BOT_RE.test(ua)) return;
    const day = taipeiDay(now);
    const hour = hourBucket(now);
    stmts.upsertHourly.run(hour, 0, 0, 0, 1, 0);
    stmts.upsertDaily.run(day, 0, 0, 0, 1, 0);
  }

  function lastSeen(code, giftNumber) {
    return presence.get(code)?.get(giftNumber) || 0;
  }

  function touchPlayer(code, room, playerIndex, now = Date.now()) {
    const player = room.players?.[playerIndex];
    if (!player) return;
    let map = presence.get(code);
    if (!map) {
      map = new Map();
      presence.set(code, map);
    }
    map.set(player.giftNumber, now);
    if (presence.size > 500) {
      for (const [k, seats] of presence) {
        for (const [g, seen] of seats) if (now - seen > 3600000) seats.delete(g);
        if (!seats.size) presence.delete(k);
      }
    }
  }

  function onRoomCreated(code, room, now = Date.now()) {
    const count = room.players.length;
    stmts.insertSession.run(
      code,
      1,
      room.game,
      now,
      null,
      null,
      now,
      room.phase,
      count,
      count,
      room.settings?.capacity ?? 25,
      room.settings?.rounds ?? 3,
      room.settings?.seconds ?? 75
    );
    touchPlayer(code, room, 0, now);
  }

  function onRoomJoined(code, room, now = Date.now()) {
    const cur = ensureSessionRow(code, room, now);
    const count = room.players.length;
    stmts.updatePlayers.run(count, count, room.phase, now, cur.id);
    touchPlayer(code, room, count - 1, now);
  }

  function onPlayerRemoved(code, room, removedGiftNumber, roomClosed, now = Date.now()) {
    const seats = presence.get(code);
    if (seats) {
      seats.delete(removedGiftNumber);
      if (roomClosed) presence.delete(code);
    }
    const cur = stmts.latestSession.get(code);
    if (!cur) return;
    const count = roomClosed ? 0 : room.players.length;
    stmts.updatePlayers.run(count, count, roomClosed ? 'closed' : room.phase, now, cur.id);
  }

  function onGameStarted(code, room, now = Date.now()) {
    const cur = ensureSessionRow(code, room, now);
    const count = room.players.length;
    stmts.updateStart.run(now, room.phase, count, count, now, cur.id);
  }

  function onRoundSettled(code, room, mode, now = Date.now()) {
    const cur = ensureSessionRow(code, room, now);
    stmts.updateSettle.run(
      mode === 'early' ? 1 : 0,
      mode === 'timeout' ? 1 : 0,
      room.phase,
      room.phase,
      now,
      now,
      cur.id
    );
  }

  function onPhaseUpdated(code, room, now = Date.now()) {
    const cur = ensureSessionRow(code, room, now);
    stmts.updatePhase.run(room.phase, now, cur.id);
  }

  function onRoomReset(code, room, now = Date.now()) {
    const prev = stmts.latestSession.get(code);
    const nextSeq = (prev?.session_seq || 1) + 1;
    const count = room.players.length;
    stmts.insertSession.run(
      code,
      nextSeq,
      room.game,
      now,
      null,
      null,
      now,
      room.phase,
      count,
      count,
      room.settings?.capacity ?? 25,
      room.settings?.rounds ?? 3,
      room.settings?.seconds ?? 75
    );
  }

  function onRoomRecovered(code, room, now = Date.now()) {
    const cur = ensureSessionRow(code, room, now);
    stmts.incRecover.run(now, cur.id);
  }

  function onPassIssued(code, room, now = Date.now()) {
    const cur = ensureSessionRow(code, room, now);
    stmts.incPass.run(now, cur.id);
  }

  function onWishSet(code, room, now = Date.now()) {
    const cur = ensureSessionRow(code, room, now);
    stmts.incWish.run(now, cur.id);
  }

  // Admin authentication helpers
  function isConfigured() {
    return Boolean(passwordDigest);
  }

  function checkPassword(candidate) {
    if (!passwordDigest || typeof candidate !== 'string' || !candidate) return false;
    return timingSafeEqual(digestSecret(candidate), passwordDigest);
  }

  // Every way of offering the password goes through here, so all of them share one limit.
  // Once over the limit even the right password is refused, or the reply would confirm a guess.
  function tryPassword(req, candidate, now) {
    if (now >= loginResetAt) {
      loginFailures.clear();
      loginTotal = 0;
    }
    const visitor = visitorNetwork(clientIp(req));
    const failed = loginFailures.get(visitor) || 0;
    if (failed >= LOGIN_MAX_ATTEMPTS || loginTotal >= LOGIN_MAX_TOTAL) {
      return {ok: false, status: 429, error: `嘗試次數過多，請於 ${Math.ceil((loginResetAt - now) / 1000)} 秒後再試`};
    }
    if (checkPassword(candidate)) {
      loginFailures.delete(visitor);
      return {ok: true};
    }
    if (!loginTotal) loginResetAt = now + LOGIN_WINDOW_MS;
    loginTotal++;
    loginFailures.set(visitor, failed + 1);
    return {ok: false, status: 401, error: '管理員密碼錯誤'};
  }

  function hasSession(req, now) {
    const token = parseCookies(req.headers.cookie).admin_session;
    const exp = token && adminSessions.get(token);
    if (!exp) return false;
    if (exp > now) return true;
    adminSessions.delete(token);
    return false;
  }

  // Someone already signed in is never held up by wrong guesses made elsewhere.
  function authorize(req, now = Date.now()) {
    if (!passwordDigest) return {ok: false, status: 404, error: '找不到頁面'};
    if (hasSession(req, now)) return {ok: true};
    const auth = String(req.headers.authorization || '');
    if (auth.startsWith('Bearer ')) return tryPassword(req, auth.slice(7).trim(), now);
    return {ok: false, status: 401, error: '請先登入管理後台'};
  }

  function login(req, password, now = Date.now()) {
    if (!passwordDigest) return {ok: false, status: 404, error: '找不到頁面'};
    const result = tryPassword(req, String(password || ''), now);
    if (!result.ok) return result;
    for (const [t, exp] of adminSessions) if (exp <= now) adminSessions.delete(t);
    const sessionToken = randomBytes(32).toString('hex');
    adminSessions.set(sessionToken, now + SESSION_TTL_MS);
    const isSecure = req.headers['x-forwarded-proto'] === 'https' || process.env.NODE_ENV === 'production';
    const cookie = `admin_session=${sessionToken}; HttpOnly; Path=/; Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}; SameSite=Strict${isSecure ? '; Secure' : ''}`;
    return {ok: true, cookie};
  }

  function logout(req) {
    const cookies = parseCookies(req.headers.cookie);
    if (cookies.admin_session) adminSessions.delete(cookies.admin_session);
    return 'admin_session=; HttpOnly; Path=/; Max-Age=0; SameSite=Strict';
  }

  function summarizeSessions(rows) {
    let roomsCreated = 0;
    let gamesStarted = 0;
    let gamesFinished = 0;
    let replays = 0;
    let playersParticipated = 0;
    for (const r of rows) {
      if (r.session_seq === 1) roomsCreated++;
      else replays++;
      if (r.started_at) {
        gamesStarted++;
        playersParticipated += r.peak_players || r.player_count || 0;
      }
      if (r.finished_at || r.phase === 'done') gamesFinished++;
    }
    return {
      totalSessions: rows.length,
      roomsCreated,
      gamesStarted,
      gamesFinished,
      replays,
      playersParticipated
    };
  }

  function dbFileBytes() {
    if (!dbPath || dbPath === ':memory:') return 0;
    let total = 0;
    for (const suffix of ['', '-wal', '-shm']) {
      try {
        total += statSync(dbPath + suffix).size;
      } catch {}
    }
    return total;
  }

  function getDashboardStats(now = Date.now()) {
    const todayStr = taipeiDay(now);
    const day7Str = taipeiDay(now - 6 * 86400000);
    const day30Str = taipeiDay(now - 29 * 86400000);
    const todayStartMs = Date.parse(todayStr + 'T00:00:00+08:00');
    const day7StartMs = Date.parse(day7Str + 'T00:00:00+08:00');
    const day30StartMs = Date.parse(day30Str + 'T00:00:00+08:00');

    // Live rooms & presence
    const roomRows = stmts.listRooms.all();
    const onlinePlayerSet = new Set();
    let activeRoomsCount = 0;
    let playingOnlineRooms = 0;
    let lobbyOnlineRooms = 0;

    const liveRooms = roomRows.map(row => {
      let room;
      try {
        room = JSON.parse(row.state);
      } catch {
        return null;
      }
      const seatMap = presence.get(row.code);
      const players = Array.isArray(room.players) ? room.players : [];
      let onlineCount = 0;
      const seats = players.map((p, idx) => {
        const lastSeen = seatMap?.get(p.giftNumber) || 0;
        const online = now - lastSeen <= ONLINE_WINDOW_MS;
        if (online) {
          onlineCount++;
          onlinePlayerSet.add(row.code + ':' + p.giftNumber);
        }
        return {
          giftNumber: p.giftNumber ?? idx + 1,
          avatar: p.avatar || '🎁',
          online,
          submitted: Boolean(room.answers && Object.hasOwn(room.answers, idx))
        };
      });
      if (onlineCount > 0) {
        activeRoomsCount++;
        if (room.phase === 'playing' || room.phase === 'reveal') playingOnlineRooms++;
        else if (room.phase === 'lobby') lobbyOnlineRooms++;
      } else if ((room.phase === 'playing' || room.phase === 'reveal') && now - row.touched <= 60000) {
        playingOnlineRooms++;
      }
      const remainingSec = room.phase === 'playing' && room.deadline ? Math.max(0, Math.ceil((room.deadline - now) / 1000)) : null;
      return {
        code: row.code,
        game: room.game || 'sleigh',
        phase: room.phase || 'lobby',
        round: room.round || 0,
        roundsTotal: room.settings?.rounds ?? 3,
        secondsPerRound: room.settings?.seconds ?? 75,
        capacity: room.settings?.capacity ?? 25,
        task: room.task || room.mission || null,
        playerCount: players.length,
        onlineCount,
        submittedCount: room.answers ? Object.keys(room.answers).length : 0,
        remainingSec,
        touchedAt: row.touched,
        idleSec: Math.max(0, Math.floor((now - row.touched) / 1000)),
        seats
      };
    }).filter(Boolean);

    liveRooms.sort((a, b) => (b.onlineCount - a.onlineCount) || (b.touchedAt - a.touchedAt));

    let deployStatus;
    if (playingOnlineRooms > 0) {
      deployStatus = {
        level: 'busy',
        label: `派對進行中（${playingOnlineRooms} 房遊戲中）`,
        detail: '目前有玩家正在回合中，建議等該場結算後再重啟或部署容器。',
        playingRooms: playingOnlineRooms,
        lobbyOnlineRooms
      };
    } else if (lobbyOnlineRooms > 0) {
      deployStatus = {
        level: 'caution',
        label: `等待室集結中（${lobbyOnlineRooms} 房有人在線）`,
        detail: '尚未正式開局，房間資料已存於 SQLite，重啟僅會造成約 2 秒短暫重連。',
        playingRooms: 0,
        lobbyOnlineRooms
      };
    } else {
      deployStatus = {
        level: 'safe',
        label: '可安全部署 / 重啟',
        detail: '目前無進行中或等待集結的在線房間，隨時可推版更新。',
        playingRooms: 0,
        lobbyOnlineRooms: 0
      };
    }

    // Rolling 60m & 5m API metrics
    const curMin = Math.floor(now / 60000) * 60000;
    let req60m = 0, poll60m = 0, action60m = 0, err4xx60m = 0, err5xx60m = 0, req5m = 0;
    const durations60m = [];
    for (const [m, b] of minuteMetrics) {
      if (m < curMin - 59 * 60000) continue;
      req60m += b.requests;
      poll60m += b.pollRequests;
      action60m += b.actionRequests;
      err4xx60m += b.errors4xx;
      err5xx60m += b.errors5xx;
      if (m >= curMin - 4 * 60000) req5m += b.requests;
      for (const d of b.durations) durations60m.push(d);
    }
    const avgLatencyMs = durations60m.length
      ? Math.round((durations60m.reduce((s, v) => s + v, 0) / durations60m.length) * 10) / 10
      : 0;
    const p95LatencyMs = percentile95(durations60m);
    const activeWindowMin = Math.max(1, Math.min(5, Math.ceil((now - startedAt) / 60000)));
    const rpm = Math.round((req5m / activeWindowMin) * 10) / 10;

    // Sessions & traffic aggregates
    const allSessions = stmts.allSessions.all();
    const sessionsToday = allSessions.filter(r => r.created_at >= todayStartMs);
    const sessions7d = allSessions.filter(r => r.created_at >= day7StartMs);
    const sessions30d = allSessions.filter(r => r.created_at >= day30StartMs);

    const todayTraffic = stmts.rangeTrafficTotals.get(todayStr);
    const traffic7d = stmts.rangeTrafficTotals.get(day7Str);
    const traffic30d = stmts.rangeTrafficTotals.get(day30Str);
    const allTraffic = stmts.allTrafficTotals.get();

    const summaryToday = summarizeSessions(sessionsToday);
    const summary7d = summarizeSessions(sessions7d);
    const summary30d = summarizeSessions(sessions30d);
    const summaryAll = summarizeSessions(allSessions);

    // 24h hourly series
    const startHour = hourBucket(now) - 23 * 3600000;
    const hourlyMap = new Map(stmts.hourlyRange.all(startHour).map(r => [r.hour, r]));
    const hourlySessions = new Map();
    for (const s of allSessions) {
      if (s.created_at >= startHour) {
        const h = hourBucket(s.created_at);
        const cur = hourlySessions.get(h) || {roomsCreated: 0, gamesStarted: 0, gamesFinished: 0};
        cur.roomsCreated++;
        hourlySessions.set(h, cur);
      }
      if (s.started_at && s.started_at >= startHour) {
        const h = hourBucket(s.started_at);
        const cur = hourlySessions.get(h) || {roomsCreated: 0, gamesStarted: 0, gamesFinished: 0};
        cur.gamesStarted++;
        hourlySessions.set(h, cur);
      }
      if (s.finished_at && s.finished_at >= startHour) {
        const h = hourBucket(s.finished_at);
        const cur = hourlySessions.get(h) || {roomsCreated: 0, gamesStarted: 0, gamesFinished: 0};
        cur.gamesFinished++;
        hourlySessions.set(h, cur);
      }
    }
    const hourly24h = Array.from({length: 24}, (_, i) => {
      const h = startHour + i * 3600000;
      const t = hourlyMap.get(h);
      const s = hourlySessions.get(h);
      return {
        hour: h,
        pv: t?.pv || 0,
        uv: t?.uv || 0,
        invitePv: t?.invite_pv || 0,
        qrLoads: t?.qr_loads || 0,
        botHits: t?.bot_hits || 0,
        roomsCreated: s?.roomsCreated || 0,
        gamesStarted: s?.gamesStarted || 0,
        gamesFinished: s?.gamesFinished || 0
      };
    });

    // 30d daily series
    const dailyMap = new Map(stmts.dailyRange.all(day30Str).map(r => [r.day, r]));
    const dailySessions = new Map();
    for (const s of sessions30d) {
      const d = taipeiDay(s.created_at);
      const cur = dailySessions.get(d) || {roomsCreated: 0, gamesStarted: 0, gamesFinished: 0, playersParticipated: 0};
      cur.roomsCreated++;
      if (s.started_at) {
        cur.gamesStarted++;
        cur.playersParticipated += s.peak_players || s.player_count || 0;
      }
      if (s.finished_at || s.phase === 'done') cur.gamesFinished++;
      dailySessions.set(d, cur);
    }
    const daily30d = Array.from({length: 30}, (_, i) => {
      const d = taipeiDay(now - (29 - i) * 86400000);
      const t = dailyMap.get(d);
      const s = dailySessions.get(d);
      return {
        day: d,
        pv: t?.pv || 0,
        uv: t?.uv || 0,
        invitePv: t?.invite_pv || 0,
        qrLoads: t?.qr_loads || 0,
        botHits: t?.bot_hits || 0,
        roomsCreated: s?.roomsCreated || 0,
        gamesStarted: s?.gamesStarted || 0,
        gamesFinished: s?.gamesFinished || 0,
        playersParticipated: s?.playersParticipated || 0
      };
    });

    // Sources, entries, devices (last 30 days)
    const dims = {source: [], device: [], entry: []};
    for (const row of stmts.dimsSince.all(day30Str)) {
      if (dims[row.kind]) dims[row.kind].push({label: row.label, hits: row.hits});
    }

    // Per-game breakdown
    const gameStats = {};
    for (const key of ['sleigh', 'code', 'star']) {
      gameStats[key] = {
        game: key,
        sessions: 0,
        started: 0,
        finished: 0,
        replays: 0,
        completionRate: 0,
        avgPlayers: 0,
        maxPlayers: 0,
        startedPlayersSum: 0,
        earlySettles: 0,
        timeoutSettles: 0,
        earlyRate: 0,
        wishes: 0,
        recovers: 0,
        passes: 0
      };
    }
    for (const s of allSessions) {
      const g = gameStats[s.game];
      if (!g) continue;
      g.sessions++;
      if (s.session_seq > 1) g.replays++;
      if (s.started_at) {
        g.started++;
        const p = s.peak_players || s.player_count || 0;
        g.startedPlayersSum += p;
        if (p > g.maxPlayers) g.maxPlayers = p;
      }
      if (s.finished_at || s.phase === 'done') g.finished++;
      g.earlySettles += s.early_settles || 0;
      g.timeoutSettles += s.timeout_settles || 0;
      g.wishes += s.wish_count || 0;
      g.recovers += s.recover_count || 0;
      g.passes += s.pass_count || 0;
    }
    for (const g of Object.values(gameStats)) {
      g.completionRate = g.started ? Math.round((g.finished / g.started) * 1000) / 10 : 0;
      g.avgPlayers = g.started ? Math.round((g.startedPlayersSum / g.started) * 10) / 10 : 0;
      const totalRounds = g.earlySettles + g.timeoutSettles;
      g.earlyRate = totalRounds ? Math.round((g.earlySettles / totalRounds) * 1000) / 10 : 0;
      delete g.startedPlayersSum;
    }

    const mem = process.memoryUsage();
    const top4xx = [...clientErrorCounts.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 8)
      .map(([label, count]) => ({label, count}));

    return {
      serverTime: now,
      uptimeSec: Math.floor((now - startedAt) / 1000),
      deployStatus,
      realtime: {
        onlinePlayers: onlinePlayerSet.size,
        activeRooms: activeRoomsCount,
        storedRooms: liveRooms.length,
        rpm,
        avgLatencyMs,
        p95LatencyMs,
        errors5xx60m: err5xx60m
      },
      today: {...todayTraffic, ...summaryToday},
      allTime: {...allTraffic, ...summaryAll},
      funnels: {
        today: {...todayTraffic, ...summaryToday},
        days7: {...traffic7d, ...summary7d},
        days30: {...traffic30d, ...summary30d},
        allTime: {...allTraffic, ...summaryAll}
      },
      liveRooms,
      series: {hourly24h, daily30d},
      dimensions30d: {
        sources: dims.source.slice(0, 10),
        devices: dims.device,
        entries: dims.entry
      },
      games: Object.values(gameStats),
      system: {
        nodeVersion: process.version,
        rssBytes: mem.rss,
        heapUsedBytes: mem.heapUsed,
        dbSizeBytes: dbFileBytes(),
        storedRooms: liveRooms.length,
        totalSessionsRecorded: allSessions.length,
        requests60m: req60m,
        pollRequests60m: poll60m,
        actionRequests60m: action60m,
        errors4xx60m: err4xx60m,
        errors5xx60m: err5xx60m,
        avgLatencyMs,
        p95LatencyMs,
        clientErrors4xx: top4xx,
        recentServerErrors
      }
    };
  }

  return {
    isConfigured,
    authorize,
    login,
    logout,
    recordRequestMetric,
    recordPageView,
    recordQrLoad,
    touchPlayer,
    lastSeen,
    onRoomCreated,
    onRoomJoined,
    onPlayerRemoved,
    onGameStarted,
    onRoundSettled,
    onPhaseUpdated,
    onRoomReset,
    onRoomRecovered,
    onPassIssued,
    onWishSet,
    getDashboardStats
  };
}
