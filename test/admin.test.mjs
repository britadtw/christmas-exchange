import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {createInterface} from 'node:readline';
import {DatabaseSync} from 'node:sqlite';
import {createTelemetry, visitorNetwork} from '../telemetry.mjs';

async function startServer(t, extraEnv = {}) {
  const server = spawn(process.execPath, ['server.mjs'], {
    cwd: new URL('../', import.meta.url),
    env: {...process.env, HOST: '127.0.0.1', PORT: '0', ROOM_DB: ':memory:', ...extraEnv},
    stdio: ['ignore', 'pipe', 'inherit']
  });
  t.after(() => server.kill());
  const lines = createInterface({input: server.stdout});
  const line = await Promise.race([
    once(lines, 'line'),
    once(server, 'exit').then(() => { throw new Error('test server stopped'); })
  ]);
  const port = line[0].match(/http:\/\/localhost:(\d+)/)[1];
  return 'http://127.0.0.1:' + port;
}

test('one manual unit between rules and example, never on an invitation, game or admin page', async t => {
  const origin = await startServer(t, {ADMIN_PASSWORD: 'test-only', GA_MEASUREMENT_ID: ''});
  const guide = await (await fetch(origin + '/guide')).text();
  assert.equal(guide.match(/data-ad-slot=/g)?.length, 1);
  assert.match(guide, /星星躲哪裡[\s\S]*data-ad-slot="5729378243"[\s\S]*<h2>主持範例/);
  assert.match(guide, /IntersectionObserver/);
  for (const path of ['/', '/?room=ABC234', '/index.html', '/guide?room=ABC234', '/guide.html', '/admin']) {
    const response = await fetch(origin + path);
    if (path.includes('room=')) assert.equal(response.headers.get('x-robots-tag'), 'noindex');
    assert.doesNotMatch(await response.text(), /adsbygoogle|data-ad-slot|googlesyndication/, path);
  }
});

test('admin routes stay hidden (404) when ADMIN_PASSWORD is not configured', async t => {
  const origin = await startServer(t, {ADMIN_PASSWORD: '', GA_MEASUREMENT_ID: ''});

  const home = await fetch(origin + '/');
  assert.equal(home.status, 200);
  const homeHtml = await home.text();
  assert.doesNotMatch(homeHtml, /googletagmanager\.com/);

  for (const path of ['/admin', '/admin/', '/admin.mjs', '/admin.css', '/api/admin/session', '/api/admin/stats']) {
    const res = await fetch(origin + path);
    assert.equal(res.status, 404, `Expected 404 for ${path}`);
  }
  const loginRes = await fetch(origin + '/api/admin/login', {
    method: 'POST',
    headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({password: ''})
  });
  assert.equal(loginRes.status, 404);
});

test('admin auth, rate limit, bot filtering, privacy, and full party funnel telemetry', async t => {
  const secret = 'xmas-ops-2026';
  const origin = await startServer(t, {
    ADMIN_PASSWORD: secret,
    GA_MEASUREMENT_ID: 'G-TEST123456'
  });

  // 1. Optional GA4 tag injection + visitor/bot traffic tracking
  const visitor1 = await fetch(origin + '/', {
    headers: {
      'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Line/14.19.0',
      'X-Real-IP': '203.0.113.10'
    }
  });
  assert.equal(visitor1.status, 200);
  assert.match(await visitor1.text(), /G-TEST123456/);

  // Repeat view from same visitor -> increments PV, keeps UV = 1
  await fetch(origin + '/?room=ABC234', {
    headers: {
      'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Line/14.19.0',
      'X-Real-IP': '203.0.113.10'
    }
  });

  // Second unique visitor from Android Instagram
  await fetch(origin + '/', {
    headers: {
      'User-Agent': 'Mozilla/5.0 (Linux; Android 15) Instagram 358.0.0',
      'X-Real-IP': '203.0.113.22'
    }
  });

  // Monitoring bot hit -> counted as botHits, excluded from human PV/UV
  await fetch(origin + '/', {
    headers: {
      'User-Agent': 'Uptime-Kuma/1.23.15',
      'X-Real-IP': '198.51.100.7'
    }
  });

  // 2. Admin UI & authentication checks
  const adminPage = await fetch(origin + '/admin');
  assert.equal(adminPage.status, 200);
  assert.equal(adminPage.headers.get('x-robots-tag'), 'noindex, nofollow');

  const unauthStats = await fetch(origin + '/api/admin/stats');
  assert.equal(unauthStats.status, 401);

  // Brute-force protection per IP (5 wrong tries -> 6th returns 429)
  for (let i = 0; i < 5; i++) {
    const bad = await fetch(origin + '/api/admin/login', {
      method: 'POST',
      headers: {'Content-Type': 'application/json', 'X-Real-IP': '198.51.100.99'},
      body: JSON.stringify({password: 'wrong-' + i})
    });
    assert.equal(bad.status, 401);
  }
  const throttled = await fetch(origin + '/api/admin/login', {
    method: 'POST',
    headers: {'Content-Type': 'application/json', 'X-Real-IP': '198.51.100.99'},
    body: JSON.stringify({password: secret})
  });
  assert.equal(throttled.status, 429);

  // The password header shares that limit: no more tries there, and tries there count too
  const withHeader = (password, ip, path = 'stats') => fetch(origin + '/api/admin/' + path, {
    headers: {Authorization: 'Bearer ' + password, 'X-Real-IP': ip}
  });
  assert.equal((await withHeader(secret, '198.51.100.99')).status, 429);
  assert.deepEqual(await (await withHeader(secret, '198.51.100.99', 'session')).json(), {authenticated: false});
  for (let i = 0; i < 5; i++) assert.equal((await withHeader('wrong-' + i, '2001:db8:1:2::' + (i + 1))).status, 401);
  assert.equal((await withHeader(secret, '2001:db8:1:2:ffff::9')).status, 429);
  assert.equal((await withHeader(secret, '2001:db8:1:3::1')).status, 200);

  // Legitimate admin login from another IP
  const loginOk = await fetch(origin + '/api/admin/login', {
    method: 'POST',
    headers: {'Content-Type': 'application/json', 'X-Real-IP': '203.0.113.1'},
    body: JSON.stringify({password: secret})
  });
  assert.equal(loginOk.status, 200);
  const cookie = loginOk.headers.get('set-cookie').split(';')[0];
  assert.match(cookie, /^admin_session=[0-9a-f]{64}$/);

  // 3. Simulate a 4-player 1-round game + wish + replay + pass + 404 mistake
  const reqJson = async (path, body, token) => {
    const r = await fetch(origin + path, {
      method: body ? 'POST' : 'GET',
      headers: {
        'Content-Type': 'application/json',
        ...(token ? {Authorization: 'Bearer ' + token} : {})
      },
      body: body ? JSON.stringify(body) : undefined
    });
    return {status: r.status, data: await r.json()};
  };

  // Trigger a 404 mistyped room code to verify 4xx diagnostics
  assert.equal((await reqJson('/api/rooms/ZZZ999/join', {name: '迷路', hint: '餅乾'})).status, 404);

  const created = await reqJson('/api/rooms', {game: 'star', name: '主持', hint: '發光圍巾', rounds: 1});
  assert.equal(created.status, 200);
  const code = created.data.code;
  const roomPath = '/api/rooms/' + code;

  await fetch(origin + '/qr?link=' + encodeURIComponent(origin + '/?room=' + code), {
    headers: {'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0)'}
  });

  const g1 = await reqJson(roomPath + '/join', {name: '阿明', hint: '馬克杯'});
  const g2 = await reqJson(roomPath + '/join', {name: '小美', hint: '香氛蠟燭'});
  const g3 = await reqJson(roomPath + '/join', {name: '阿哲', hint: '桌遊'});
  const tokens = [created.data.token, g1.data.token, g2.data.token, g3.data.token];

  await reqJson(roomPath + '/wish', {giftNumber: 2}, tokens[0]);
  await reqJson(roomPath + '/pass', {giftNumber: 2}, tokens[0]);
  assert.equal((await reqJson(roomPath + '/start', {}, tokens[0])).status, 200);

  // Poll for all 4 players -> onlinePlayers = 4, deployStatus = 'busy'
  for (const tk of tokens) await reqJson(roomPath, null, tk);

  const midStatsRes = await fetch(origin + '/api/admin/stats', {headers: {Cookie: cookie}});
  assert.equal(midStatsRes.status, 200);
  const midStats = await midStatsRes.json();
  assert.equal(midStats.deployStatus.level, 'busy');
  assert.equal(midStats.realtime.onlinePlayers, 4);
  assert.equal(midStats.liveRooms.length, 1);
  // Ensure sensitive tokens / recovery codes are never exposed in admin stats
  const serialized = JSON.stringify(midStats.liveRooms[0]);
  assert.doesNotMatch(serialized, /recoveryCode|token/i);

  // Everyone submits early -> round settles & game finishes ('done')
  for (const tk of tokens) {
    assert.equal((await reqJson(roomPath + '/answer', {round: 1, value: 0}, tk)).status, 200);
  }

  // Host triggers replay ('reset') into 'code' game
  assert.equal((await reqJson(roomPath + '/reset', {game: 'code', rounds: 2}, tokens[0])).status, 200);

  // Verify stats via Bearer token auth as well
  const finalRes = await fetch(origin + '/api/admin/stats', {
    headers: {Authorization: 'Bearer ' + secret}
  });
  assert.equal(finalRes.status, 200);
  const stats = await finalRes.json();

  assert.equal(stats.today.pv, 3);
  assert.equal(stats.today.uv, 2);
  assert.equal(stats.today.invitePv, 1);
  assert.equal(stats.today.qrLoads, 1);
  assert.equal(stats.today.botHits, 1);
  assert.equal(stats.today.roomsCreated, 1);
  assert.equal(stats.today.gamesStarted, 1);
  assert.equal(stats.today.gamesFinished, 1);
  assert.equal(stats.today.replays, 1);
  assert.equal(stats.today.playersParticipated, 4);
  // Now room is back in lobby with online players -> caution, not busy
  assert.equal(stats.deployStatus.level, 'caution');

  const starStats = stats.games.find(g => g.game === 'star');
  assert.equal(starStats.started, 1);
  assert.equal(starStats.finished, 1);
  assert.equal(starStats.completionRate, 100);
  assert.equal(starStats.avgPlayers, 4);
  assert.equal(starStats.earlyRate, 100);
  assert.equal(starStats.wishes, 1);
  assert.equal(starStats.passes, 1);

  const codeStats = stats.games.find(g => g.game === 'code');
  assert.equal(codeStats.replays, 1);

  const sources = stats.dimensions30d.sources.map(s => s.label);
  assert.ok(sources.includes('LINE'));
  assert.ok(sources.includes('Instagram'));
  assert.ok(stats.system.clientErrors4xx.some(e => e.label.includes('404')));

  // Logout revokes cookie session immediately
  const logoutRes = await fetch(origin + '/api/admin/logout', {
    method: 'POST',
    headers: {'Content-Type': 'application/json', Cookie: cookie},
    body: '{}'
  });
  assert.equal(logoutRes.status, 200);
  const afterLogout = await fetch(origin + '/api/admin/stats', {headers: {Cookie: cookie}});
  assert.equal(afterLogout.status, 401);
});

test('password guesses: one limit per visitor, one for everyone, and signed-in admins stay in', () => {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE rooms (code TEXT PRIMARY KEY, state TEXT NOT NULL, touched INTEGER NOT NULL)');
  const telemetry = createTelemetry({db, adminPassword: 'right'});
  const from = (ip, headers = {}) => ({headers: {'cf-connecting-ip': ip, ...headers}, socket: {remoteAddress: '172.18.0.2'}});
  const guess = (ip, password, now) => telemetry.authorize(from(ip, {authorization: 'Bearer ' + password}), now).status;
  const minute = 60000;
  let now = 1000 * minute;

  const signedIn = {cookie: telemetry.login(from('203.0.113.1'), 'right', now).cookie.split(';')[0]};
  assert.equal(telemetry.authorize(from('203.0.113.1'), now).status, 401, 'no password offered is not a guess');
  for (let i = 0; i < 5; i++) assert.equal(guess('203.0.113.2', 'wrong', now), 401);
  assert.equal(guess('203.0.113.2', 'right', now), 429);
  assert.equal(telemetry.login(from('203.0.113.2'), 'right', now).status, 429);
  assert.equal(telemetry.authorize(from('203.0.113.2', {...signedIn, authorization: 'Bearer wrong'}), now).ok, true);
  assert.equal(guess('203.0.113.2', 'right', now + 9 * minute), 429);
  assert.equal(guess('203.0.113.2', 'right', now + 10 * minute), undefined);

  // The right password clears earlier typing mistakes
  now += 20 * minute;
  for (let round = 0; round < 3; round++) {
    for (let i = 0; i < 4; i++) assert.equal(guess('203.0.113.3', 'wrong', now), 401);
    assert.equal(guess('203.0.113.3', 'right', now), undefined);
  }

  // Changing address for every guess runs into the shared limit
  now += 20 * minute;
  let checked = 0;
  for (let i = 0; i < 300; i++) if (guess('2001:db8:' + i.toString(16) + '::1', 'wrong', now) === 401) checked++;
  assert.equal(checked, 100);
  assert.equal(telemetry.login(from('203.0.113.1'), 'right', now).status, 429);
  assert.equal(telemetry.authorize(from('203.0.113.1', signedIn), now).ok, true);
  assert.equal(telemetry.login(from('203.0.113.1'), 'right', now + 10 * minute).ok, true);

  assert.equal(visitorNetwork('::ffff:203.0.113.9'), '203.0.113.9');
  assert.equal(visitorNetwork('2001:DB8:1:2:3:4:5:6'), '2001:db8:1:2');
  assert.equal(visitorNetwork('2001:db8::6'), '2001:db8:0:0');
  db.close();
});

test('public pages are indexable with structured data while room invites stay out of search', async t => {
  const origin = await startServer(t, {ADMIN_PASSWORD: '', GA_MEASUREMENT_ID: '', PUBLIC_ORIGIN: 'https://gifts.example.tw/'});

  const home = await fetch(origin + '/');
  assert.equal(home.status, 200);
  assert.equal(home.headers.get('x-robots-tag'), null);
  const homeHtml = await home.text();
  assert.match(homeHtml, /<link rel="canonical" href="https:\/\/gifts\.example\.tw\/">/);
  assert.match(homeHtml, /<meta name="description" content="[^"]{40,}">/);
  assert.doesNotMatch(homeHtml, /__ORIGIN__|__GAMES__/);
  const ld = JSON.parse(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/.exec(homeHtml)[1]);
  const faq = ld['@graph'].find(node => node['@type'] === 'FAQPage');
  assert.ok(ld['@graph'].some(node => node['@type'] === 'WebApplication'));
  // Every structured answer must also be readable on the page itself.
  for (const item of faq.mainEntity) {
    assert.ok(homeHtml.includes('<summary>' + item.name + '</summary><p>' + item.acceptedAnswer.text + '</p>'), item.name);
  }

  const invite = await fetch(origin + '/?room=A8K3P9');
  assert.equal(invite.status, 200);
  assert.equal(invite.headers.get('x-robots-tag'), 'noindex');

  const guide = await fetch(origin + '/guide');
  assert.equal(guide.status, 200);
  const guideHtml = await guide.text();
  assert.match(guideHtml, /<link rel="canonical" href="https:\/\/gifts\.example\.tw\/guide">/);
  for (const title of ['禮物叛逃中', '聖誕密碼', '星星躲哪裡', '主持範例']) assert.ok(guideHtml.includes(title), title);
  assert.doesNotMatch(guideHtml, /__ORIGIN__|__GAMES__/);
  for (const block of guideHtml.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)) JSON.parse(block[1]);

  const robots = await (await fetch(origin + '/robots.txt')).text();
  assert.match(robots, /Disallow: \/admin/);
  assert.match(robots, /Sitemap: https:\/\/gifts\.example\.tw\/sitemap\.xml/);
  const sitemap = await (await fetch(origin + '/sitemap.xml')).text();
  assert.match(sitemap, /<loc>https:\/\/gifts\.example\.tw\/<\/loc>/);
  assert.match(sitemap, /<loc>https:\/\/gifts\.example\.tw\/guide<\/loc><lastmod>\d{4}-\d\d-\d\d<\/lastmod>/);
  assert.match(sitemap, /<loc>https:\/\/gifts\.example\.tw\/themes<\/loc>/);
  assert.equal(ld['@graph'].find(node => node['@type'] === 'WebSite').name, '禮物俱樂部');

  // The theme list promises 36 ideas; count what is really on the page.
  const themes = await fetch(origin + '/themes');
  assert.equal(themes.status, 200);
  assert.equal(themes.headers.get('x-robots-tag'), null);
  const themesHtml = await themes.text();
  const ideas = themesHtml.slice(themesHtml.indexOf('<h2>跟同事交換'), themesHtml.indexOf('<h2>預算怎麼訂'));
  assert.equal(ideas.match(/<li>/g).length, 36);
  assert.match(themesHtml, /<link rel="canonical" href="https:\/\/gifts\.example\.tw\/themes">/);
  assert.doesNotMatch(themesHtml, /__[A-Z]+__|adsbygoogle|data-ad-slot/);
  for (const html of [homeHtml, guideHtml]) assert.ok(html.includes('href="/themes"'));

  // HEAD answers like GET, static files can be cached, and unknown pages lead back home.
  for (const path of ['/', '/guide', '/themes', '/robots.txt', '/og.jpg']) assert.equal((await fetch(origin + path, {method: 'HEAD'})).status, 200, path);
  const style = await fetch(origin + /\/style\.css\?v=\w+/.exec(homeHtml)[0]);
  assert.match(style.headers.get('cache-control'), /immutable/);
  assert.equal((await fetch(origin + '/og.jpg', {headers: {'If-None-Match': (await fetch(origin + '/og.jpg')).headers.get('etag')}})).status, 304);
  assert.equal((await fetch(origin + '/favicon.ico')).headers.get('content-type'), 'image/x-icon');
  assert.match(await (await fetch(origin + '/indexnow.txt')).text(), /^[a-f0-9]{32}$/);
  const missing = await fetch(origin + '/nope');
  assert.equal(missing.status, 404);
  assert.match(await missing.text(), /name="robots" content="noindex"[\s\S]*href="\/"/);
  assert.doesNotMatch(sitemap, /room=/);
  const llms = await fetch(origin + '/llms.txt');
  assert.equal(llms.status, 200);
  assert.match(await llms.text(), /4～25 人/);
});
