import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createRoom, join, start, answer, advance, nextRound, resetRoom, setWish, snapshot} from '../game.mjs';

test('UI refreshes prize after missing a full game and preserves in-progress answers when changing wish', async t => {
  const elements = new Map();
  let roomHtml = '';
  let roomRewrites = 0;

  function makeEl(id) {
    const el = {
      id,
      hidden: false,
      disabled: false,
      readOnly: false,
      checked: false,
      value: id === 'vaultInput' ? '50' : '',
      textContent: '',
      className: '',
      dataset: {},
      style: {setProperty() {}},
      classList: {toggle() {}},
      elements: new Proxy({}, {get: (_, k) => getEl(k)}),
      focus() {},
      select() {},
      setSelectionRange() {},
      showModal() {},
      getContext: () => ({clearRect() {}, save() {}, translate() {}, rotate() {}, fillRect() {}, restore() {}}),
      closest: () => null,
      querySelector: sel => {
        if (id === 'room' && sel === '.wish-box') {
          const match = /<div class="wish-box">[\s\S]*?<\/div><\/div>/.exec(roomHtml);
          if (!match) return null;
          return {
            get outerHTML() { return match[0]; },
            set outerHTML(next) { roomHtml = roomHtml.replace(match[0], next); }
          };
        }
        return null;
      },
      querySelectorAll: () => []
    };
    if (id === 'room') {
      Object.defineProperty(el, 'innerHTML', {
        get: () => roomHtml,
        set: next => {
          roomHtml = next;
          roomRewrites++;
          if (elements.has('vaultInput')) elements.get('vaultInput').value = '50';
          if (elements.has('digitTen')) elements.get('digitTen').textContent = '5';
          if (elements.has('digitOne')) elements.get('digitOne').textContent = '0';
        }
      });
    } else {
      el.innerHTML = '';
    }
    return el;
  }

  function getEl(id) {
    if (!elements.has(id)) elements.set(id, makeEl(id));
    return elements.get(id);
  }

  const storage = new Map([['gift-ROOM29', 'guest-token'], ['gift-sound', 'off']]);
  const intervals = [];
  const listeners = new Map();
  let currentRoom;
  let viewerIndex = 1;

  globalThis.localStorage = {
    getItem: k => storage.get(k) ?? null,
    setItem: (k, v) => storage.set(k, String(v)),
    removeItem: k => storage.delete(k)
  };
  globalThis.location = {
    search: '?room=ROOM29',
    hostname: 'localhost',
    origin: 'http://localhost:3225'
  };
  globalThis.history = {replaceState() {}};
  globalThis.window = {
    scrollTo() {},
    confirm: () => true,
    matchMedia: () => ({matches: true})
  };
  globalThis.document = {
    hidden: false,
    getElementById: getEl,
    querySelectorAll: () => [],
    addEventListener: (type, fn) => listeners.set(type, fn)
  };
  globalThis.setInterval = fn => {
    intervals.push(fn);
    return intervals.length;
  };
  globalThis.fetch = async (url, opts = {}) => {
    if (url.endsWith('/wish')) {
      const body = JSON.parse(opts.body);
      setWish(currentRoom, viewerIndex, body.giftNumber);
    }
    const data = snapshot(currentRoom, viewerIndex);
    data.lanOrigin = 'http://192.168.1.88:3225';
    return {ok: true, status: 200, json: async () => data};
  };

  t.after(() => {
    for (const k of ['localStorage', 'location', 'history', 'window', 'document', 'fetch']) delete globalThis[k];
  });

  // Setup Game 1 finished ('done') where seat 1 missed round 3 and got gift #3 (index 2)
  currentRoom = createRoom({game: 'code', name: '主持', hint: '紅盒', rounds: 1});
  for (let i = 1; i < 4; i++) join(currentRoom, {name: '玩家' + i, hint: '禮物' + i});
  start(currentRoom, 0, 1000);
  answer(currentRoom, 0, {round: 1, value: currentRoom.secret}, 1001);
  advance(currentRoom, currentRoom.deadline);
  currentRoom.result = [1, 2, 3, 0]; // seat 1 -> gift index 2 (03 號)

  await import('../public/app.mjs');
  await new Promise(r => setTimeout(r, 20));
  assert.match(roomHtml, /去拿桌上的 03 號禮物！/);
  assert.ok(roomHtml.includes('href="https://portaly.cc/bradmakeitagain/support" target="_blank" rel="noopener noreferrer"'));

  // Seat 1 locks phone and misses an entire second game that ends with a different gift (#4, index 3)
  document.hidden = true;
  resetRoom(currentRoom, 0, {game: 'code', rounds: 1});
  start(currentRoom, 0, 50000);
  answer(currentRoom, 0, {round: 1, value: currentRoom.secret}, 50001);
  advance(currentRoom, currentRoom.deadline);
  currentRoom.result = [2, 3, 0, 1]; // seat 1 -> gift index 3 (04 號)

  document.hidden = false;
  listeners.get('visibilitychange')();
  await new Promise(r => setTimeout(r, 20));
  assert.match(roomHtml, /去拿桌上的 04 號禮物！/);
  assert.doesNotMatch(roomHtml, /去拿桌上的 03 號禮物！/);

  // Start Game 3 ('playing' decode round) and type an answer before changing wish
  resetRoom(currentRoom, 0, {game: 'code', rounds: 3});
  start(currentRoom, 0, 90000);
  listeners.get('visibilitychange')();
  await new Promise(r => setTimeout(r, 20));

  const rewritesBeforeWish = roomRewrites;
  assert.doesNotMatch(roomHtml, /portaly\.cc/);
  const vaultInput = getEl('vaultInput');
  vaultInput.value = '73';
  vaultInput.oninput();
  assert.equal(getEl('digitTen').textContent, 7);
  assert.equal(getEl('digitOne').textContent, 3);

  // Clicking a wish chip updates .wish-box without wiping #room or resetting #vaultInput
  getEl('room').onclick({
    target: {
      closest: sel => sel === '[data-wish]' ? {dataset: {wish: '4'}} : null
    }
  });
  await new Promise(r => setTimeout(r, 20));

  assert.equal(roomRewrites, rewritesBeforeWish);
  assert.equal(vaultInput.value, '73');
  assert.equal(getEl('digitTen').textContent, 7);
  assert.equal(getEl('digitOne').textContent, 3);
  assert.match(roomHtml, /目前已鎖定 04 號/);

  // A poll that never comes back neither freezes the countdown nor holds up the answer
  const tick = intervals[0];
  const calls = [];
  let postFailures = 1;
  const answered = globalThis.fetch;
  currentRoom.deadline = Date.now() + 60000;
  listeners.get('visibilitychange')();
  await new Promise(r => setTimeout(r, 20));
  globalThis.fetch = (url, opts) => new Promise((resolve, reject) => {
    calls.push(opts.method);
    opts.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
    if (opts.method === 'GET') return;
    if (postFailures-- > 0) return reject(new TypeError('Failed to fetch'));
    const {round, value} = JSON.parse(opts.body);
    answer(currentRoom, viewerIndex, {round, value}, Date.now());
    resolve(answered(url, opts));
  });
  tick();
  assert.deepEqual(calls, ['GET']);
  const realNow = Date.now;
  Date.now = () => realNow() + 20000;
  getEl('timerText').textContent = '';
  tick();
  Date.now = realNow;
  assert.match(getEl('timerText').textContent, /剩 (39|40) 秒/);
  assert.deepEqual(calls, ['GET'], 'the stuck poll is still the only request');

  getEl('guess').elements.value.value = '42';
  getEl('guess').onsubmit({preventDefault() {}});
  await new Promise(r => setTimeout(r, 80));
  assert.deepEqual(calls, ['GET', 'POST', 'POST'], 'the answer goes out at once and is sent again after a network failure');
  assert.equal(currentRoom.answers[viewerIndex], 42);
  assert.match(roomHtml, /已鎖定本輪選擇/);
  assert.doesNotMatch(getEl('error').textContent, /[A-Za-z]/);

  // Between rounds a guest gets the button only while the host is away
  globalThis.fetch = async () => ({ok: true, status: 200, json: async () => ({...snapshot(currentRoom, viewerIndex), hostAway: away})});
  let away = false;
  advance(currentRoom, currentRoom.deadline);
  tick();
  await new Promise(r => setTimeout(r, 20));
  assert.match(roomHtml, /等待主持人開啟下一輪/);
  assert.doesNotMatch(roomHtml, /data-next/);
  away = true;
  tick();
  await new Promise(r => setTimeout(r, 20));
  assert.match(roomHtml, /data-next/);

  // Replaying clears everyone's result, so the host is asked first
  const press = game => getEl('room').onclick({target: {closest: sel => sel === '[data-reset]' ? {dataset: {reset: game}} : null}});
  const sent = [], asked = [];
  globalThis.fetch = async (url, opts) => {
    sent.push([url, opts.body]);
    return {ok: true, status: 200, json: async () => snapshot(currentRoom, viewerIndex)};
  };
  window.confirm = message => { asked.push(message); return false; };
  press('star');
  await new Promise(r => setTimeout(r, 20));
  assert.equal(sent.length, 0, 'nothing is sent until the host agrees');
  assert.match(asked[0], /星星躲哪裡.*結果會馬上清掉/);
  window.confirm = () => true;
  press('star');
  await new Promise(r => setTimeout(r, 20));
  assert.deepEqual(sent, [['/api/rooms/ROOM29/reset', '{"game":"star"}']]);

  // A join whose reply is lost is sent again with the same key, and the key is dropped once seated
  globalThis.fetch = async () => ({ok: false, status: 401, json: async () => ({error: '請先加入房間'})});
  tick();
  await new Promise(r => setTimeout(r, 20));
  assert.equal(storage.has('gift-ROOM29'), false);
  const keys = [];
  const realFormData = globalThis.FormData;
  t.after(() => { globalThis.FormData = realFormData; });
  globalThis.FormData = class { *[Symbol.iterator]() { yield ['name', '阿凱']; yield ['hint', '藍盒']; } };
  globalThis.fetch = async (url, opts) => {
    if (opts.method === 'GET') return {ok: true, status: 200, json: async () => snapshot(currentRoom, viewerIndex)};
    assert.equal(url, '/api/rooms/ROOM29/join');
    keys.push(JSON.parse(opts.body).joinKey);
    if (keys.length === 1) throw new TypeError('Failed to fetch');
    return {ok: true, status: 200, json: async () => ({code: 'ROOM29', token: 'new-seat'})};
  };
  await getEl('entry').onsubmit({preventDefault() {}, target: getEl('entry')});
  assert.equal(keys.length, 2);
  assert.match(keys[0], /^[a-f0-9]{32}$/);
  assert.equal(keys[1], keys[0]);
  assert.equal(storage.get('gift-ROOM29'), 'new-seat');
  assert.equal(storage.has('gift-join-ROOM29'), false);

  // Rounds with one card per seat keep the button in view; from 9 people up the cards can be searched
  assert.match(readFileSync(new URL('../public/style.css', import.meta.url), 'utf8'), /\.pick-list \.sticky-submit \{\s*position: sticky;/);
  for (const [people, searchable] of [[8, false], [9, true]]) {
    currentRoom = createRoom({game: 'sleigh', name: '主持', hint: '紅盒'});
    for (let i = 1; i < people; i++) join(currentRoom, {name: i === 5 ? 'Momo "5"' : '玩家' + i, hint: '禮物' + i});
    start(currentRoom, 0, Date.now());
    for (const [form, mission] of [['huntForm'], ['passForm', 'pass']]) {
      while (currentRoom.mission === 'quiz' || (currentRoom.mission === 'pass') !== (mission === 'pass')) {
        advance(currentRoom, currentRoom.deadline);
        nextRound(currentRoom, 0, currentRoom.round, Date.now());
      }
      // A small stand-in for the form: the cards as rendered, and the search box
      const search = {value: '', blurred: 0, blur() { this.blurred++; }}, empty = {hidden: true};
      let cards = [];
      getEl(form).querySelector = sel => sel === '.no-match' ? empty : searchable ? search : null;
      getEl(form).querySelectorAll = () => cards;
      getEl(form).scrollIntoView = () => {};
      tick();
      tick();
      await new Promise(r => setTimeout(r, 20));
      assert.match(roomHtml, new RegExp('<form id="' + form + '" class="pick-list">'));
      assert.equal(roomHtml.includes('type="search"'), searchable);
      if (!searchable) continue;
      cards = [...roomHtml.matchAll(/data-find="([^"]*)"><input type="radio"/g)].map(([, find]) => {
        const radio = {checked: true};
        return {dataset: {find: find.replaceAll('&quot;', '"')}, hidden: false, radio, querySelector: () => radio};
      });
      assert.ok(cards.length >= people - 3);
      const shown = word => { search.value = word; search.oninput(); return cards.filter(c => !c.hidden); };
      assert.ok(shown(' momo "').every(c => c.dataset.find.includes('momo "5"')));
      assert.ok(cards.some(c => c.hidden) && cards.every(c => c.radio.checked === !c.hidden), 'a card out of sight cannot stay chosen');
      assert.equal(shown('沒有這個').length, 0);
      assert.equal(empty.hidden, false);
      assert.equal(shown('').length, cards.length);
      assert.equal(empty.hidden, true);
      let stopped = 0;
      search.onkeydown({key: 'Enter', isComposing: true, preventDefault: () => stopped++});
      search.onkeydown({key: 'Enter', preventDefault: () => stopped++});
      assert.deepEqual([stopped, search.blurred], [1, 1], 'the done key closes the keyboard without sending');
    }
  }

  // Entering a code: the server is asked before the join form asks for a name
  const asked2 = [];
  let reply;
  globalThis.fetch = async (url, opts) => {
    asked2.push(opts.method + ' ' + url);
    if (!reply) throw new TypeError('Failed to fetch');
    return {ok: reply[0] === 200, status: reply[0], json: async () => reply[1]};
  };
  const entry = getEl('entry'), guide = getEl('guide'), title = getEl('setupTitle');
  const lookup = async (code, answer) => {
    getEl('back').onclick();
    getEl('enter').onclick();
    asked2.length = 0;
    reply = answer;
    globalThis.FormData = class { *[Symbol.iterator]() { yield ['code', code]; } };
    await entry.onsubmit({preventDefault() {}, target: entry});
  };
  await lookup('abc234', [200, {door: 'open'}]);
  assert.deepEqual(asked2, ['GET /api/rooms/ABC234?door']);
  assert.match(title.textContent, /加入交換禮物房間/);
  assert.equal(guide.innerHTML, '');
  await lookup('abc234', [401, {error: '請先加入房間'}]);
  assert.match(title.textContent, /加入交換禮物房間/, 'a server without the check still lets people in');
  await lookup('ZZZZZ9', [404, {error: '找不到這個房間，請確認房號'}]);
  assert.match(title.textContent, /輸入房號/);
  assert.match(guide.innerHTML, /找不到房間「ZZZZZ9」/);
  assert.doesNotMatch(guide.innerHTML, /不會有 0/);
  assert.equal(entry.elements.code.readOnly, false);
  await lookup('ABC0O1', [404, {error: '找不到這個房間，請確認房號'}]);
  assert.match(guide.innerHTML, /不會有 0、O、1、I/);
  for (const [door, words] of [['started', /已經開始/], ['full', /已經滿了/]]) {
    await lookup('ABC234', [200, {door}]);
    assert.match(title.textContent, /回到原座位/);
    assert.match(guide.innerHTML, words);
    // A join that never heard back may already have a seat, so it keeps the form that can claim it
    storage.set('gift-join-ABC234', 'ab'.repeat(16));
    await lookup('ABC234', [200, {door}]);
    assert.match(title.textContent, /加入交換禮物房間/);
    storage.delete('gift-join-ABC234');
  }
  await lookup('ABC234', null);
  assert.match(title.textContent, /輸入房號/);
  assert.match(getEl('error').textContent, /連線不穩/);
  assert.match(getEl('submitEntry').textContent, /下一步/);
});
