import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {createInterface} from 'node:readline';
import {existsSync, mkdtempSync, readFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';

// SQLite keeps freed rows in the database file and old page copies in the write-ahead log unless told otherwise.
function leftovers(dbFile, markers) {
  const bytes = Buffer.concat(['', '-wal'].filter(suffix => existsSync(dbFile + suffix)).map(suffix => readFileSync(dbFile + suffix)));
  return markers.filter(marker => bytes.includes(marker));
}

test('expired rooms and players who leave leave no bytes in the database files while the server runs', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'exchange-erase-test-'));
  const dbFile = join(dir, 'rooms.sqlite');
  const seed = new DatabaseSync(dbFile);
  seed.exec('CREATE TABLE rooms (code TEXT PRIMARY KEY, state TEXT NOT NULL, touched INTEGER NOT NULL)');
  seed.prepare('INSERT INTO rooms VALUES (?,?,?)').run('OLD7D2', JSON.stringify({game: 'sleigh', phase: 'done', players: [{name: '八天前的小雪', hint: '八天前的圍巾'}]}), Date.now() - 8 * 86400000);
  seed.close();
  const server = spawn(process.execPath, ['server.mjs'], {cwd: new URL('../', import.meta.url), env: {...process.env, HOST: '127.0.0.1', PORT: '0', ROOM_DB: dbFile}, stdio: ['ignore', 'pipe', 'inherit']});
  t.after(async () => {
    if (server.exitCode === null && !server.signalCode) { const stopped = once(server, 'exit'); server.kill(); await stopped; }
    rmSync(dir, {recursive: true, force: true});
  });
  const [line] = await Promise.race([once(createInterface({input: server.stdout}), 'line'), once(server, 'exit').then(() => { throw new Error('test server stopped'); })]);
  const origin = 'http://127.0.0.1:' + line.match(/localhost:(\d+)/)[1];
  const request = async (path, body, token) => (await fetch(origin + path, {method: body ? 'POST' : 'GET', headers: {'Content-Type': 'application/json', Authorization: 'Bearer ' + (token || '')}, body: body && JSON.stringify(body)})).json();
  const seat = async (path, token) => { const s = await request(path, null, token); return s.players[s.me].giftNumber; };

  // Rooms untouched for seven days go away without waiting for someone to open a new room.
  assert.deepEqual(leftovers(dbFile, ['八天前的小雪', '八天前的圍巾']), []);

  const host = await request('/api/rooms', {game: 'sleigh', name: '主持人阿冬', hint: '主持人的熱可可'});
  const path = '/api/rooms/' + host.code;
  const leaver = await request(path + '/join', {name: '先走的小葉', hint: '先走的手套'});
  await request(path + '/remove', {giftNumber: await seat(path, leaver.token)}, leaver.token);
  const removed = await request(path + '/join', {name: '被移除的阿樹', hint: '被移除的蠟燭'});
  await request(path + '/remove', {giftNumber: await seat(path, removed.token)}, host.token);
  assert.deepEqual(leftovers(dbFile, ['先走的小葉', '先走的手套', '被移除的阿樹', '被移除的蠟燭']), []);
  assert.deepEqual(leftovers(dbFile, ['主持人阿冬']), ['主持人阿冬']);

  // The last player to leave closes the room.
  await request(path + '/remove', {giftNumber: await seat(path, host.token)}, host.token);
  assert.deepEqual(leftovers(dbFile, ['主持人阿冬', '主持人的熱可可']), []);
});
