import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {createInterface} from 'node:readline';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join as joinPath} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {createRoom, join, start, answer, advance, nextRound, resetRoom, hostAway, HOST_AWAY_MS} from '../game.mjs';

const DAY = 86400000;

async function startServer(t, env = {}) {
  const server = spawn(process.execPath, ['server.mjs'], {cwd: new URL('../', import.meta.url), env: {...process.env, HOST: '127.0.0.1', PORT: '0', ROOM_DB: ':memory:', ...env}, stdio: ['ignore', 'pipe', 'inherit']});
  t.after(async () => {
    if (server.exitCode === null && !server.signalCode) { const stopped = once(server, 'exit'); server.kill(); await stopped; }
  });
  const [line] = await Promise.race([once(createInterface({input: server.stdout}), 'line'), once(server, 'exit').then(() => { throw new Error('test server stopped'); })]);
  const origin = 'http://127.0.0.1:' + line.match(/localhost:(\d+)/)[1];
  return async (path, body, token) => {
    const res = await fetch(origin + path, {method: body ? 'POST' : 'GET', headers: {'Content-Type': 'application/json', Authorization: 'Bearer ' + (token || '')}, body: body && JSON.stringify(body)});
    return {status: res.status, data: await res.json()};
  };
}

function party(rounds = 3) {
  const room = createRoom({game: 'star', name: '主持', hint: '紅盒', rounds});
  for (let i = 1; i < 4; i++) join(room, {name: '玩家' + i, hint: '禮物' + i});
  return room;
}

test('rooms waiting to start are kept 14 days, played rooms 7 days, and opening one starts the count again', async t => {
  const dir = mkdtempSync(joinPath(tmpdir(), 'exchange-keep-test-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const dbFile = joinPath(dir, 'rooms.sqlite');
  const db = new DatabaseSync(dbFile);
  t.after(() => db.close());
  db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000');
  db.exec('CREATE TABLE rooms (code TEXT PRIMARY KEY, state TEXT NOT NULL, touched INTEGER NOT NULL)');
  const done = party(1);
  start(done, 0, 1000);
  advance(done, done.deadline);
  assert.equal(done.phase, 'done');
  const began = Date.now();
  const seeds = {WAKT23: [party(), 8], WAKT24: [party(), 15], PLAY23: [done, 8], PLAY24: [structuredClone(done), 6], FRESH2: [party(), .5]};
  for (const [code, [room, days]] of Object.entries(seeds)) db.prepare('INSERT INTO rooms VALUES (?,?,?)').run(code, JSON.stringify(room), began - days * DAY);
  const touched = code => db.prepare('SELECT touched FROM rooms WHERE code=?').get(code)?.touched;

  const request = await startServer(t, {ROOM_DB: dbFile});
  assert.deepEqual(db.prepare('SELECT code FROM rooms ORDER BY code').all().map(r => r.code), ['FRESH2', 'PLAY24', 'WAKT23']);

  // Someone without a seat cannot keep a room alive
  assert.equal((await request('/api/rooms/WAKT23')).status, 401);
  assert.ok(touched('WAKT23') < began);

  const lobby = await request('/api/rooms/WAKT23', null, seeds.WAKT23[0].players[1].token);
  assert.ok(touched('WAKT23') >= began);
  // The lobby promises a whole day it can keep: thirteen full days from now, Taipei time
  assert.equal(lobby.data.keepUntil, new Date(touched('WAKT23') + 13 * DAY + 8 * 3600000).toISOString().slice(0, 10));
  const played = await request('/api/rooms/PLAY24', null, seeds.PLAY24[0].players[2].token);
  assert.equal(played.data.keepUntil, undefined);
  assert.ok(touched('PLAY24') >= began);

  // Polling every second does not write every second
  const before = touched('FRESH2');
  await request('/api/rooms/FRESH2', null, seeds.FRESH2[0].players[0].token);
  assert.equal(touched('FRESH2'), before);
});

test('when the host stops responding anyone seated can turn to the next round, and nothing else', () => {
  const room = party();
  start(room, 0, 1000);
  for (let i = 0; i < 4; i++) answer(room, i, {round: 1, value: 0}, 2000);
  assert.equal(room.phase, 'reveal');

  assert.equal(hostAway(room, 2000, 2000 + HOST_AWAY_MS - 1), false);
  assert.equal(hostAway(room, 2000, 2000 + HOST_AWAY_MS), true);
  assert.equal(hostAway(room, 20000, 2000 + HOST_AWAY_MS), false, 'a host who is still here keeps control');
  // A host who left long ago still leaves everyone time to read the result
  assert.equal(hostAway(room, 0, 2000 + HOST_AWAY_MS - 1), false);

  assert.throws(() => nextRound(room, 1, 1, 3000), /主持人/);
  nextRound(room, 1, 1, 40000, true);
  assert.equal(room.round, 2);
  assert.throws(() => nextRound(room, 2, 1, 40000, true), /已翻頁/);
  assert.equal(hostAway(room, 0, 1e9), false, 'only between rounds');

  advance(room, room.deadline);
  nextRound(room, 0, 2, 200000);
  advance(room, room.deadline);
  assert.equal(room.phase, 'done');
  assert.throws(() => resetRoom(room, 1, {}), /主持人/);
  resetRoom(room, 0, {});
  assert.throws(() => start(room, 1, 300000), /主持人/);
  assert.equal(room.revealedAt, undefined);
});

test('over HTTP the next-round button passes to the guests only while the host is away', async t => {
  const request = await startServer(t, {HOST_AWAY_MS: '700'});
  const host = (await request('/api/rooms', {game: 'star', name: '主持', hint: '紅盒'})).data;
  const path = '/api/rooms/' + host.code;
  const guests = [];
  for (let i = 1; i < 4; i++) guests.push((await request(path + '/join', {name: '玩家' + i, hint: '禮物'})).data.token);
  await request(path + '/start', {}, host.token);
  for (const token of [host.token, ...guests]) await request(path + '/answer', {round: 1, value: 0}, token);

  assert.equal((await request(path, null, guests[0])).data.hostAway, false);
  assert.equal((await request(path + '/next', {round: 1}, guests[0])).status, 403);
  await new Promise(r => setTimeout(r, 800));
  assert.equal((await request(path, null, guests[0])).data.hostAway, true);
  // The host comes back: control returns
  assert.equal((await request(path, null, host.token)).data.hostAway, false);
  assert.equal((await request(path + '/next', {round: 1}, guests[0])).status, 403);
  await new Promise(r => setTimeout(r, 800));
  const next = await request(path + '/next', {round: 1}, guests[1]);
  assert.equal(next.status, 200);
  assert.equal(next.data.round, 2);
  assert.equal(next.data.hostAway, undefined);
  assert.equal((await request(path + '/next', {round: 1}, guests[2])).status, 409);
});
