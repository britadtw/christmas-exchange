import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {createInterface} from 'node:readline';
import {DatabaseSync} from 'node:sqlite';
import {createTelemetry} from '../telemetry.mjs';

async function startServer(t, extraEnv = {}) {
  const server = spawn(process.execPath, ['--no-warnings', 'server.mjs'], {
    cwd: new URL('../', import.meta.url),
    env: {...process.env, HOST: '127.0.0.1', PORT: '0', ROOM_DB: ':memory:', GA_MEASUREMENT_ID: '', ADMIN_PASSWORD: '', ...extraEnv},
    stdio: ['ignore', 'pipe', 'inherit']
  });
  t.after(() => server.kill());
  const [line] = await once(createInterface({input: server.stdout}), 'line');
  return 'http://127.0.0.1:' + line.match(/http:\/\/localhost:(\d+)/)[1];
}
const caller = origin => async (path, {body, token, ip} = {}) => {
  const res = await fetch(origin + path, {
    method: body ? 'POST' : 'GET',
    headers: {'Content-Type': 'application/json', ...(token && {Authorization: 'Bearer ' + token}), ...(ip && {'CF-Connecting-IP': ip})},
    body: body && JSON.stringify(body)
  });
  const text = await res.text();
  return {status: res.status, bytes: text.length, data: JSON.parse(text)};
};

test('a phone that is up to date gets a few bytes, and any change brings the whole room again', async t => {
  const call = caller(await startServer(t));
  const {data: {code, token}} = await call('/api/rooms', {body: {game: 'star', name: '主持', hint: '發光圍巾'}});
  const path = '/api/rooms/' + code;
  const first = await call(path + '?seen=', {token});
  assert.match(first.data.seen, /^[0-9a-f]{16}$/);
  assert.equal(first.data.players.length, 1);
  const again = await call(path + '?seen=' + first.data.seen, {token});
  assert.deepEqual(Object.keys(again.data).sort(), ['same', 'serverTime']);
  assert.ok(again.bytes < 60);
  const {data: guest} = await call(path + '/join', {body: {name: '阿明', hint: '馬克杯'}});
  const changed = await call(path + '?seen=' + first.data.seen, {token});
  assert.equal(changed.data.players.length, 2);
  assert.notEqual(changed.data.seen, first.data.seen);
  // Someone else's version of the room is not mine
  assert.equal((await call(path + '?seen=' + changed.data.seen, {token: guest.token})).data.me, 1);
  // Pages opened before this change never ask, and must not find an extra field in the answer
  assert.equal('seen' in (await call(path, {token})).data, false);
});

test('one network cannot keep opening rooms, others still can', async t => {
  const call = caller(await startServer(t));
  const open = (ip, form = {}) => call('/api/rooms', {ip, body: {game: 'star', name: '主持', hint: '圍巾', ...form}});
  assert.equal((await open('203.0.113.5', {name: ''})).status, 400); // a form mistake is not counted
  const tries = await Promise.all(Array.from({length: 31}, () => open('203.0.113.5')));
  assert.equal(tries.filter(r => r.status === 200).length, 30);
  const refused = tries.find(r => r.status !== 200);
  assert.equal(refused.status, 429);
  assert.match(refused.data.error, /太多房間/);
  assert.equal((await open('203.0.113.6')).status, 200);
});

test('pages only allow the scripts written in them; the guide with the ad is left alone', async t => {
  const origin = await startServer(t, {ADMIN_PASSWORD: 'test-only'});
  for (const path of ['/', '/?room=ABC234', '/themes', '/guide?room=ABC234', '/admin']) {
    const res = await fetch(origin + path), policy = res.headers.get('content-security-policy');
    assert.match(policy, /default-src 'none'/, path);
    assert.doesNotMatch(policy, /script-src[^;]*'unsafe-inline'/, path);
    for (const [, code] of (await res.text()).matchAll(/<script>([\s\S]*?)<\/script>/g))
      assert.ok(policy.includes(createHash('sha256').update(code).digest('base64')), path);
  }
  assert.equal((await fetch(origin + '/guide')).headers.get('content-security-policy'), null);
});

test('one page view is one write, and a failed one leaves nothing half counted', () => {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE rooms (code TEXT PRIMARY KEY, state TEXT NOT NULL, touched INTEGER NOT NULL)');
  const telemetry = createTelemetry({db});
  const statements = [], exec = db.exec.bind(db);
  db.exec = sql => { statements.push(sql); return exec(sql); };
  const req = {headers: {'user-agent': 'Mozilla/5.0 (iPhone)'}, socket: {remoteAddress: '203.0.113.9'}};
  telemetry.recordPageView(req, new URL('http://localhost/'));
  assert.deepEqual(statements, ['BEGIN IMMEDIATE', 'COMMIT']);
  exec('DROP TABLE traffic_dim');
  assert.throws(() => telemetry.recordPageView(req, new URL('http://localhost/')));
  assert.equal(db.prepare('SELECT SUM(pv) AS n FROM traffic_daily').get().n, 1);
});
