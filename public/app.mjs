import {avatars, games, tasks, trees, workshops} from './games.mjs';

const byId = id => document.getElementById(id);
const html = text => String(text ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const num = giftNumber => String(giftNumber).padStart(2, '0');

let roomCode = new URLSearchParams(location.search).get('room')?.toUpperCase() || '';
let token = localStorage.getItem('gift-' + roomCode);
let mode, game = 'sleigh', state, stamp = '', prevWish, busy = false, clockOffset = 0;
let prevStageKey = '', lastTickSec = -1, clueMasked = false, toastTimer;
let soundOn = localStorage.getItem('gift-sound') !== 'off';

/* Lightweight Web Audio Party Synth */
let audioCtx;
function sfx(kind) {
  if (!soundOn) return;
  try {
    audioCtx ??= new (window.AudioContext || window.webkitAudioContext)();
    if (audioCtx.state === 'suspended') audioCtx.resume();
    const now = audioCtx.currentTime;
    const notes = {
      tap: [[587.3, 0, .06, 'triangle', .12]],
      lock: [[523.3, 0, .08, 'triangle', .16], [659.3, .07, .09, 'triangle', .16], [784.0, .14, .16, 'triangle', .18]],
      tick: [[880, 0, .04, 'sine', .07]],
      start: [[523.3, 0, .09, 'triangle', .16], [659.3, .09, .09, 'triangle', .16], [784.0, .18, .12, 'triangle', .18], [1046.5, .28, .22, 'triangle', .2]],
      reveal: [[659.3, 0, .1, 'triangle', .15], [784.0, .09, .12, 'triangle', .16], [987.8, .19, .22, 'triangle', .18]],
      win: [[523.3, 0, .1, 'triangle', .18], [659.3, .09, .1, 'triangle', .18], [784.0, .18, .1, 'triangle', .18], [1046.5, .28, .35, 'triangle', .22]]
    }[kind] || [];
    for (const [freq, offset, dur, type, vol] of notes) {
      const osc = audioCtx.createOscillator();
      const gain = audioCtx.createGain();
      osc.type = type;
      osc.frequency.setValueAtTime(freq, now + offset);
      gain.gain.setValueAtTime(vol, now + offset);
      gain.gain.exponentialRampToValueAtTime(.001, now + offset + dur);
      osc.connect(gain).connect(audioCtx.destination);
      osc.start(now + offset);
      osc.stop(now + offset + dur + .02);
    }
    if (navigator.vibrate && (kind === 'lock' || kind === 'win')) navigator.vibrate(kind === 'win' ? [40, 30, 70] : 25);
  } catch {}
}

function updateSoundBtn() {
  const btn = byId('soundToggle');
  if (btn) btn.textContent = soundOn ? '🔊 音效' : '🔇 靜音';
}
byId('soundToggle').onclick = () => {
  soundOn = !soundOn;
  localStorage.setItem('gift-sound', soundOn ? 'on' : 'off');
  updateSoundBtn();
  if (soundOn) sfx('tap');
};
updateSoundBtn();

/* Festive Confetti Burst */
let confettiFrame;
function launchConfetti() {
  if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;
  const canvas = byId('confetti');
  if (!canvas) return;
  const ctx = canvas.getContext('2d');
  canvas.width = window.innerWidth;
  canvas.height = window.innerHeight;
  const colors = ['#c93827', '#e09f24', '#1f7a65', '#ff6b57', '#ffd166', '#2a9d8f'];
  const pieces = Array.from({length: 90}, () => ({
    x: canvas.width * (.2 + Math.random() * .6),
    y: canvas.height * .28,
    vx: (Math.random() - .5) * 13,
    vy: -Math.random() * 12 - 4,
    size: 6 + Math.random() * 6,
    rot: Math.random() * 6.28,
    vr: (Math.random() - .5) * .25,
    color: colors[Math.floor(Math.random() * colors.length)]
  }));
  cancelAnimationFrame(confettiFrame);
  let ticks = 0;
  function step() {
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    let alive = false;
    for (const p of pieces) {
      p.x += p.vx;
      p.y += p.vy;
      p.vy += .32;
      p.vx *= .99;
      p.rot += p.vr;
      if (p.y < canvas.height + 20) alive = true;
      ctx.save();
      ctx.translate(p.x, p.y);
      ctx.rotate(p.rot);
      ctx.fillStyle = p.color;
      ctx.fillRect(-p.size / 2, -p.size / 3, p.size, p.size * .66);
      ctx.restore();
    }
    if (alive && ++ticks < 160) confettiFrame = requestAnimationFrame(step);
    else ctx.clearRect(0, 0, canvas.width, canvas.height);
  }
  step();
}

function showToast(message) {
  const toast = byId('toast');
  byId('error').textContent = message;
  if (!message) {
    toast.hidden = true;
    return;
  }
  toast.textContent = '⚠️ ' + message;
  toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { toast.hidden = true; }, 4200);
}

function show(id) {
  for (const section of ['welcome', 'setup', 'room']) byId(section).hidden = section !== id;
  showToast('');
}

/* Avatar Picker in Setup */
function renderAvatarPicker(selected = '🦌') {
  const picker = byId('avatarPicker');
  const input = byId('entry').elements.avatar;
  input.value = selected;
  picker.innerHTML = avatars.map(a =>
    '<button type="button" class="avatar-option" role="radio" aria-checked="' + (a === selected) + '" data-avatar="' + a + '">' + a + '</button>'
  ).join('');
}
byId('avatarPicker').onclick = e => {
  const btn = e.target.closest('[data-avatar]');
  if (!btn) return;
  sfx('tap');
  renderAvatarPicker(btn.dataset.avatar);
};

function stepCards(id) {
  return '<div class="step-cards">' + games[id].steps.map(([title, desc]) =>
    '<div class="step-card"><strong>' + html(title) + '</strong><span>' + html(desc) + '</span></div>'
  ).join('') + '</div>';
}

function setup(next, selected = game, note = '') {
  mode = next;
  game = selected;
  show('setup');
  const form = byId('entry');
  const titles = {
    lookup: '🔑 輸入房號加入派對',
    join: '🎉 加入交換禮物房間',
    recover: '🔄 換手機回到原座位',
    create: games[game].icon + ' 開房玩「' + games[game].title + '」'
  };
  const labels = {
    lookup: '下一步 →',
    join: '🎁 帶著禮物入座！',
    recover: '✨ 恢復我的座位',
    create: '🎄 建立派對房間！'
  };
  byId('setupTitle').textContent = titles[mode];
  byId('settings').hidden = mode !== 'create';
  byId('settings').disabled = mode !== 'create';
  byId('guide').innerHTML = mode === 'create' ? stepCards(game) + guide(game, false)
    : note ? '<p class="entry-note" role="alert">' + html(note) + '</p>' : '';

  const showProfile = ['create', 'join'].includes(mode);
  byId('avatarField').hidden = !showProfile;
  if (showProfile) renderAvatarPicker(avatars[Math.floor(Math.random() * avatars.length)]);

  for (const input of form.querySelectorAll('input:not(fieldset input):not([type="hidden"])')) {
    const visible = input.name === 'code' ? mode !== 'create'
      : input.name === 'recoveryCode' ? mode === 'recover'
      : showProfile;
    input.disabled = !visible;
    input.required = visible;
    input.closest('label').hidden = !visible;
  }
  form.elements.code.value = roomCode;
  form.elements.code.readOnly = mode !== 'lookup';
  form.elements.recoveryCode.value = '';
  byId('submitEntry').textContent = labels[mode];
  byId('switchEntry').hidden = !['join', 'recover'].includes(mode);
  byId('switchEntry').textContent = mode === 'join' ? '📱 換手機？使用回席碼或私人復原碼' : '🙋 改以新玩家身分加入';
  window.scrollTo({top: 0, behavior: 'smooth'});
  form.querySelector('input:not(:disabled):not([readonly]):not([type="hidden"])')?.focus();
}

/* Home Catalog Cards */
byId('catalog').innerHTML = Object.entries(games).map(([id, g]) =>
  '<button class="card" data-game="' + id + '">' +
    '<div class="card-top"><span class="card-icon" aria-hidden="true">' + g.icon + '</span><span class="tag">' + html(g.label) + '</span></div>' +
    '<div><strong>' + html(g.title) + '</strong><div class="card-tagline">' + html(g.tagline) + '</div></div>' +
    '<span class="card-desc">' + html(g.description) + '</span>' +
    '<span class="card-cta">點擊開房當主持人 ↗</span>' +
  '</button>'
).join('');

byId('catalog').onclick = e => {
  const card = e.target.closest('[data-game]');
  if (card) { sfx('tap'); setup('create', card.dataset.game); }
};
byId('back').onclick = () => {
  if (busy) return;
  roomCode = ''; token = null; state = null; stamp = ''; prevWish = undefined; prevStageKey = '';
  history.replaceState(null, '', '/');
  show('welcome');
};
byId('create').onclick = () => { sfx('tap'); setup('create', 'sleigh'); };
byId('enter').onclick = () => { sfx('tap'); setup('lookup'); };
byId('switchEntry').onclick = () => {
  sfx('tap');
  if (mode === 'join') return setup('recover');
  setup('join');
  knock();
};

// Errors from the game carry a status. Without one, the request never got a usable answer.
async function api(path, body, {timeout, controller = new AbortController()} = {}) {
  const timer = timeout && setTimeout(() => controller.abort(), timeout);
  let res, data;
  try {
    res = await fetch(path, {
      method: body ? 'POST' : 'GET',
      headers: {'Content-Type': 'application/json', Authorization: 'Bearer ' + (token || '')},
      body: body && JSON.stringify(body),
      signal: controller.signal
    });
    data = await res.json();
  } catch {
    throw new Error('連線不穩，請再試一次');
  } finally { clearTimeout(timer); }
  if (!res.ok) throw Object.assign(new Error(data.error), {status: res.status});
  return data;
}

function displayError(e) {
  showToast(e.message || '連線中斷，請重試');
}

// Kept until the seat is ours, even across a reload, so trying again never takes a second seat.
function joinKey() {
  const name = 'gift-join-' + roomCode;
  let key = localStorage.getItem(name);
  if (!key) {
    key = Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, '0')).join('');
    localStorage.setItem(name, key);
  }
  return key;
}

// Is there such a room, and can someone new still sit down? 'open', 'started', 'full' or 'missing'
async function askDoor(code) {
  if (!/^[A-Z0-9]{6}$/.test(code)) return 'missing';
  try {
    return (await api('/api/rooms/' + code + '?door', null, {timeout: actTimeout})).door;
  } catch (e) {
    if (e.status === 404) return 'missing';
    if (e.status === 401) return 'open'; // a server without this check: the room is there
    throw e;
  }
}

function enterBy(door) {
  if (door === 'missing') {
    setup('lookup', game, '找不到房間「' + roomCode.slice(0, 12) + '」。請跟主持人核對房號，房間也可能已經關閉。' +
      (/[01OI]/.test(roomCode) ? '房號裡不會有 0、O、1、I，可能是看錯了。' : ''));
    byId('entry').elements.code.select();
  } else if (door === 'open' || localStorage.getItem('gift-join-' + roomCode)) {
    // An unfinished join may already have a seat here, and only the join form can claim it
    if (mode !== 'join') setup('join');
  } else {
    setup('recover', game, (door === 'full' ? '這個房間已經滿了，要有人退出才能加入。' : '這一場已經開始，要等主持人開下一局才能加入。') +
      '如果你已經有座位、只是換了手機，請輸入回席碼或復原碼。');
  }
}

// The join form is already on screen; replace it only if it cannot be used.
async function knock() {
  const code = roomCode;
  const door = await askDoor(code).catch(() => 'open'); // offline: joining will say so
  if (!busy && !token && mode === 'join' && roomCode === code) enterBy(door);
}

byId('entry').onsubmit = async event => {
  event.preventDefault();
  if (busy) return;
  busy = true;
  const form = Object.fromEntries(new FormData(event.target));
  try {
    if (mode === 'lookup') {
      roomCode = form.code.toUpperCase();
      token = localStorage.getItem('gift-' + roomCode);
      if (!token) {
        const button = byId('submitEntry'), label = button.textContent;
        button.textContent = '🔎 確認房號中…';
        try { return enterBy(await askDoor(roomCode)); }
        finally { if (mode === 'lookup') button.textContent = label; }
      }
      history.replaceState(null, '', '/?room=' + roomCode);
      show('room');
    } else {
      const path = mode === 'create' ? '/api/rooms' : '/api/rooms/' + roomCode + '/' + mode;
      const data = mode === 'join' ? await send('join', {...form, joinKey: joinKey()}) : await api(path, {...form, game});
      roomCode = data.code;
      token = data.token;
      localStorage.setItem('gift-' + roomCode, token);
      localStorage.removeItem('gift-join-' + roomCode);
      history.replaceState(null, '', '/?room=' + roomCode);
      sfx('lock');
      show('room');
    }
  } catch (e) {
    if (e.status === 404 && mode !== 'create') enterBy('missing');
    else displayError(e);
  }
  finally { busy = false; }
  if (token) await refresh();
};

function invite(s) {
  const origin = ['localhost', '127.0.0.1', '[::1]'].includes(location.hostname) && s.lanOrigin ? s.lanOrigin : location.origin;
  return origin + '/?room=' + roomCode;
}

function guide(id, open = false) {
  return '<details class="guide" ' + (open ? 'open' : '') + '><summary>📖 查看「' + html(games[id].title) + '」詳細規則</summary><ol>' +
    games[id].rules.map(t => '<li>' + html(t) + '</li>').join('') + '</ol></details>';
}

function scene(s) {
  const key = s.mission === 'pass' ? 'pass' : s.mission === 'quiz' ? 'quiz' : s.game;
  const icons = {
    sleigh: ['🛷', '🎁', '🦌'],
    pass: ['🧝', '💌', '🦌'],
    quiz: ['🔔', '❓', '🛡️'],
    decode: ['🕵️', '🔐', '🗝️'],
    forgery: ['🕯️', '🩸', '🔍'],
    repair: ['🗝️', '⚙️', '🔔'],
    harvest: ['🎄', '⭐', '🌲'],
    choir: ['🎶', '🎄', '🎺'],
    forecast: ['🌲', '🔮', '🌟']
  };
  const activeKey = s.phase === 'done' ? 'done' : (s.task || key);
  const pieces = activeKey === 'done' ? ['🎊', '🎁', '🎉'] : (icons[activeKey] || icons[s.game]);
  const badge = s.phase === 'done' ? 'GRAND FINALE · 交換揭曉'
    : s.phase === 'reveal' ? 'ROUND ' + s.round + ' · 本輪開獎'
    : 'ROUND ' + s.round + ' / ' + (s.settings?.rounds ?? 3);
  return '<div class="scene ' + key + ' ' + s.phase + '" aria-hidden="true">' +
    '<div class="flakes">✦　 ·　 ❄　　 ✧　　 ❄　 ·　 ✦</div>' +
    '<div class="pieces">' + pieces.map(v => '<span>' + v + '</span>').join('') + '</div>' +
    '<div class="scene-badge">' + badge + '</div>' +
  '</div>';
}

function unitOf(s) {
  return s.game === 'star' ? '顆星' : '分';
}

function choiceLabel(s, ans) {
  if (ans === undefined) return '未作答';
  if (s.mission === 'quiz') return '「' + (s.quiz?.options[ans] ?? '') + '」';
  if (s.mission === 'pass') return '寄給 ' + num(ans) + ' 席';
  if (s.hunt) return '點名搶 ' + num(ans) + ' 號禮物';
  if (s.task === 'forgery') return '抓假封條「' + (s.seals?.[ans] ?? ('封條 ' + (ans + 1))) + '」';
  if (s.task === 'repair') return '支援「' + workshops[ans] + '」';
  if (s.task === 'forecast') return '躲進' + trees[Math.floor(ans / 3)] + ' · 預言' + trees[ans % 3] + '最擠';
  if (s.game === 'star') return '前往「' + trees[ans] + '」';
  if (s.game === 'code') return '密碼 ' + ans;
  if (s.game === 'sleigh' && s.routes?.[ans]) return s.routes[ans].label;
  return String(ans);
}

/* Interactive Wishlist Bar for Score/Star Games */
function wishWidget(s) {
  if (!s.settings || s.game === 'sleigh' || s.phase === 'done') return '';
  const current = s.players.find(p => p.giftNumber === s.wish);
  const chips = s.players.map((p, i) => {
    if (i === s.me) return '';
    const active = p.giftNumber === s.wish;
    return '<button type="button" class="wish-chip ' + (active ? 'active' : '') + '" data-wish="' + (active ? 0 : p.giftNumber) + '">' +
      '🎁 ' + num(p.giftNumber) + ' 號 · ' + html(p.hint) + (active ? ' ✓' : '') +
    '</button>';
  }).join('');
  return '<div class="wish-box">' +
    '<div class="wish-head">' +
      '<div><strong>💖 鎖定心願禮物</strong> <small>' + (current ? '目前已鎖定 ' + num(current.giftNumber) + ' 號（再點一次可取消）' : '衝高排名就能優先抱走你鎖定的禮物！') + '</small></div>' +
    '</div>' +
    '<div class="wish-chips">' + chips + '</div>' +
  '</div>';
}

/* Interactive Controls per Task / Mission */
// One card per seat makes a long page, so the button stays in view and big parties get a search box.
function pickForm(s, id, cards, submit, searchLabel, placeholder) {
  return '<form id="' + id + '" class="pick-list">' +
    (s.players.length > 8 ? '<label>🔍 ' + searchLabel + '<input type="search" autocomplete="off" enterkeyhint="done" placeholder="' + placeholder + '"></label>' : '') +
    '<div class="choice-grid">' + cards + '</div>' +
    '<p class="no-match" hidden>找不到相符的卡片，換個關鍵字試試！</p>' +
    '<button class="btn-lg btn-red full-btn sticky-submit">' + submit + '</button>' +
  '</form>';
}
const findText = (...words) => ' data-find="' + html(words.join(' ').toLowerCase()) + '"';

function huntChoices(s) {
  const cards = s.players.map((p, i) => {
    if (i === s.me) return '';
    const holder = s.held.indexOf(i);
    const holderPlayer = s.players[holder];
    return '<label class="choice-card"' + findText(num(p.giftNumber), p.hint, p.name) + '><input type="radio" name="gift" value="' + p.giftNumber + '" required>' +
      '<span class="card-ribbon">🎁 ' + num(p.giftNumber) + ' 號禮物</span>' +
      '<strong>「' + html(p.hint) + '」</strong>' +
      '<small>目前在 ' + num(holderPlayer.giftNumber) + ' 席 · ' + html(holderPlayer.name) + (holder === s.me ? '（你手上！）' : '') + '</small>' +
    '</label>';
  }).join('');
  return pickForm(s, 'huntForm', cards, '🎁 確認鎖定搶這份禮物！', '搜尋禮物號碼或關鍵字', '輸入號碼或提示關鍵字');
}

function passChoices(s) {
  const cards = s.players.map((p, i) => {
    if (i === s.me || s.held[i] === s.me || s.held[s.me] === i) return '';
    const incoming = s.players[s.held[i]];
    return '<label class="choice-card"' + findText(num(p.giftNumber), p.name, num(incoming.giftNumber), incoming.hint) + '><input type="radio" name="seat" value="' + p.giftNumber + '" required>' +
      '<span class="card-ribbon">💌 寄給 ' + num(p.giftNumber) + ' 席</span>' +
      '<strong>' + html(p.avatar || '🦌') + ' ' + html(p.name) + '</strong>' +
      '<small>互換可拿到 🎁 ' + num(incoming.giftNumber) + ' 號 · ' + html(incoming.hint) + '</small>' +
    '</label>';
  }).join('');
  return pickForm(s, 'passForm', cards, '💌 派出秘密郵差交換！', '搜尋暱稱、座位或禮物', '輸入暱稱、號碼或提示關鍵字');
}

function quizChoices(s) {
  const badges = ['A', 'B', 'C'];
  const cards = s.quiz.options.map((v, i) =>
    '<label class="choice-card"><input type="radio" name="choice" value="' + i + '" required>' +
      '<span class="card-ribbon">選項 ' + badges[i] + '</span>' +
      '<strong>' + html(v) + '</strong>' +
    '</label>'
  ).join('');
  return '<form id="choiceForm"><div class="choice-grid">' + cards + '</div>' +
    '<button class="btn-lg btn-gold full-btn sticky-submit">🔔 敲響答案守住禮物！</button></form>';
}

function decodeVault() {
  return '<form id="guess" class="vault-box">' +
    '<div><strong>🔐 轉動貨艙雙輪密碼鎖（10 ～ 99）</strong></div>' +
    '<div class="vault-wheels">' +
      '<div class="wheel-col">' +
        '<button type="button" class="wheel-step" data-wheel="ten" data-dir="1" aria-label="十位數加一">▲</button>' +
        '<div class="wheel-digit" id="digitTen">5</div>' +
        '<button type="button" class="wheel-step" data-wheel="ten" data-dir="-1" aria-label="十位數減一">▼</button>' +
        '<small>十位數</small>' +
      '</div>' +
      '<div class="wheel-col">' +
        '<button type="button" class="wheel-step" data-wheel="one" data-dir="1" aria-label="個位數加一">▲</button>' +
        '<div class="wheel-digit" id="digitOne">0</div>' +
        '<button type="button" class="wheel-step" data-wheel="one" data-dir="-1" aria-label="個位數減一">▼</button>' +
        '<small>個位數</small>' +
      '</div>' +
    '</div>' +
    '<label class="vault-direct">或直接輸入兩位數密碼<input required id="vaultInput" name="value" type="number" inputmode="numeric" min="10" max="99" value="50"></label>' +
    '<button class="btn-lg btn-gold full-btn">🔓 送出密碼解鎖！</button>' +
  '</form>';
}

function forgeryChoices(s) {
  const names = ['封條甲', '封條乙', '封條丙'];
  const cards = (s.seals || []).map((seal, i) =>
    '<label class="choice-card"><input type="radio" name="choice" value="' + i + '" required>' +
      '<span class="seal-badge">🩸 ' + names[i] + '</span>' +
      '<strong>「' + html(seal) + '」</strong>' +
      '<small>這張封條在說謊嗎？</small>' +
    '</label>'
  ).join('');
  return '<form id="choiceForm"><div class="choice-grid">' + cards + '</div>' +
    '<button class="btn-lg btn-red full-btn sticky-submit">🕵️ 指認這張是假封條！</button></form>';
}

function repairChoices(s) {
  const icons = ['🗝️', '⚙️', '🔔'];
  const cards = workshops.map((name, i) => {
    const need = s.targets?.[i] ?? 1;
    const dots = '🟡'.repeat(Math.min(need, 8)) + (need > 8 ? ' ×' + need : '');
    return '<label class="choice-card"><input type="radio" name="choice" value="' + i + '" required>' +
      '<span class="card-ribbon">👥 需湊滿 ' + need + ' 人</span>' +
      '<strong>' + icons[i] + ' ' + html(name) + '工坊</strong>' +
      '<small>' + dots + ' · 剛好 ' + need + ' 人得 6 分</small>' +
    '</label>';
  }).join('');
  return '<form id="choiceForm"><div class="choice-grid">' + cards + '</div>' +
    '<button class="btn-lg btn-red full-btn sticky-submit">🔨 前往支援這座工坊！</button></form>';
}

function starTreeChoices(s) {
  const treeArt = ['🎄', '🌲', '🏔️🎄'];
  const isChoir = s.task === 'choir';
  const cards = trees.map((name, i) => {
    const badge = isChoir
      ? '<span class="choir-pill">🎵 需湊齊 ' + s.targets[i] + ' 人合唱</span>'
      : '<span class="star-count-pill">⭐ 掛著 ' + s.stars[i] + ' 顆星</span>';
    const sub = isChoir
      ? '剛好 ' + s.targets[i] + ' 人各得 8 顆星 · 差 1 人得 3 顆星'
      : '前往同一棵樹的人平分 ' + s.stars[i] + ' 顆星';
    return '<label class="choice-card" style="text-align:center"><input type="radio" name="choice" value="' + i + '" required>' +
      '<div class="tree-visual" aria-hidden="true">' + treeArt[i] + '</div>' +
      badge +
      '<strong style="align-self:center">' + html(name) + '</strong>' +
      '<small>' + sub + '</small>' +
    '</label>';
  }).join('');
  return '<form id="choiceForm"><div class="choice-grid">' + cards + '</div>' +
    '<button class="btn-lg btn-gold full-btn sticky-submit">' + (isChoir ? '🎵 加入這棵樹的合唱隊！' : '🌟 躲進這棵樹分星星！') + '</button></form>';
}

function forecastChoices(s) {
  const treeArt = ['🎄', '🌲', '🏔️🎄'];
  const step1 = trees.map((name, i) =>
    '<label class="choice-card" style="text-align:center"><input type="radio" name="landed" value="' + i + '" required>' +
      '<div class="tree-visual" aria-hidden="true">' + treeArt[i] + '</div>' +
      '<span class="star-count-pill">⭐ ' + s.stars[i] + ' 顆星</span>' +
      '<strong style="align-self:center">' + html(name) + '</strong>' +
      '<small>實際前往平分星星</small>' +
    '</label>'
  ).join('');
  const step2 = trees.map((name, i) =>
    '<label class="choice-card" style="text-align:center"><input type="radio" name="predicted" value="' + i + '" required>' +
      '<span class="card-ribbon" style="align-self:center">🔮 預言熱門</span>' +
      '<strong style="align-self:center">猜「' + html(name) + '」最擠</strong>' +
      '<small>猜中最多人選額外 +5 顆星</small>' +
    '</label>'
  ).join('');
  return '<form id="forecastForm">' +
    '<div class="forecast-step"><h4>🌲 第一步：今晚你要躲進哪棵樹分星星？</h4><div class="choice-grid">' + step1 + '</div></div>' +
    '<div class="forecast-step"><h4>🔮 第二步：預言全場最多人會擠去哪棵樹？</h4><div class="choice-grid">' + step2 + '</div></div>' +
    '<button class="btn-lg btn-gold full-btn sticky-submit">✨ 鎖定落腳樹與人潮預言！</button>' +
  '</form>';
}

/* Sleigh Physical Delivery / Shield Reveal */
function huntDelivery(s) {
  const gift = s.held[s.me], source = s.previousHeld.indexOf(gift);
  const oldGift = s.previousHeld[s.me], destination = s.held.indexOf(oldGift);
  const seat = i => (s.players[i].avatar || '🦌') + ' ' + num(s.players[i].giftNumber) + ' 席 · ' + html(s.players[i].name);
  const wanted = s.players.findIndex(p => p.giftNumber === s.ownAnswer);
  const received = num(s.players[gift].giftNumber) + ' 號';
  const still = source === s.me;

  let outcome = '本輪未出手，雪橇已幫你安排配對！';
  if (s.mission === 'pass') {
    outcome = s.ownAnswer === undefined
      ? '這輪沒有指定收件人，依現場隨機配對結果為準。'
      : '你想寄給 ' + seat(wanted) + ' ── ' + (wanted === destination ? '🎉 郵差成功送達互換！' : (still ? '對方已先與別人交換，你保留手上的禮物！' : '抽籤順序後改與其他座位完成交接！'));
  } else if (s.mission === 'quiz') {
    const guess = s.quiz.options[s.ownAnswer];
    if (guess === s.quiz.solution) outcome = '🎉 答對了！你成功鎖住手上的寶物！';
    else if (still) outcome = (guess ? '你選了「' + html(guess) + '」（未答中）' : '本輪未作答') + '，但因避開原主限制無對象可換，幸運保住手上的禮物！';
    else outcome = (guess ? '你選了「' + html(guess) + '」（未答中）' : '本輪未作答') + '，雪橇已安排與其他未答對者大風吹交換！';
  } else if (wanted >= 0) {
    outcome = '你點名搶 ' + num(s.ownAnswer) + ' 號（共 ' + s.bidCounts[wanted] + ' 人爭奪）── ' +
      (wanted === gift ? '🏆 被你搶到手啦！' : '這份被 ' + seat(s.held.indexOf(wanted)) + ' 抱走了！');
  }

  const visual = still
    ? '<div class="stay-shield"><span class="shield-icon">🛡️</span><div><div>禮物留守！<b>🎁 ' + received + '</b> 繼續留在你面前</div><small>提示：「' + html(s.players[gift].hint) + '」</small></div></div>'
    : '<div class="gift-trip">' +
        '<div class="trip-node"><small>禮物來源</small><div>' + seat(source) + '</div></div>' +
        '<div class="rail"><b>🎁 ' + received + '</b></div>' +
        '<div class="trip-node"><small>送到你手上</small><div>' + seat(s.me) + '</div></div>' +
      '</div>' +
      '<p>👉 <b>現場交接動作：</b>請從 <b>' + seat(source) + '</b> 接過 <b>🎁 ' + received + '</b>，並把你原本拿著的 <b>' + num(s.players[oldGift].giftNumber) + ' 號</b> 遞給 <b>' + seat(destination) + '</b>。</p>';

  const pity = s.priority && (!s.mission || s.mission === 'hunt') && s.phase !== 'done'
    ? '<p class="badge gold">🔥 搶禮連槓補償：已累積 ' + s.priority + ' 層優先權，下次撞單優先得手！</p>'
    : '';
  return '<p class="hunt-outcome">' + outcome + '</p>' + visual + pity;
}

function partyPanel(s) {
  const me = s.players[s.me];
  const interactive = s.phase === 'playing';
  const activeKey = s.mission || s.task;
  const [taskTag, defaultHeading, defaultDesc] = tasks[activeKey] || [games[s.game].label, games[s.game].title, games[s.game].description];

  let content = '';
  if (interactive) {
    content += '<div class="timer-wrap">' +
      '<div class="timer-meta"><span id="submitCountText">✅ 已出牌 ' + s.count + ' / ' + s.players.length + ' 人</span><span class="timer-pill" id="timerText">⏱️ 計算中…</span></div>' +
      '<div class="timer-track"><div class="timer-fill" id="timerFill"></div></div>' +
    '</div>';
  }
  content += scene(s);
  content += '<div class="stage-header"><span class="badge red">第 ' + s.round + ' / ' + s.settings.rounds + ' 輪</span><span class="badge pine">' + html(taskTag) + '</span></div>';

  if (interactive) {
    const heading = s.mission === 'quiz' ? s.quiz.prompt : defaultHeading;
    content += '<h3>' + html(heading) + '</h3><p class="task-desc">' + html(defaultDesc) + '</p>';

    if (s.hunt) {
      const heldGift = s.players[s.held[s.me]];
      content += '<p class="badge gold">🪑 你在 ' + num(me.giftNumber) + ' 席 · 目前手上是 🎁 ' + num(heldGift.giftNumber) + ' 號（' + html(heldGift.hint) + '）</p>';
    }
    if (s.clue) {
      content += '<div class="clue-ticket ' + (clueMasked ? 'masked' : '') + '" id="clueTicket">' +
        '<div><small>🕵️ 你的專屬可靠線索</small><br><strong>' + html(s.clue) + '</strong></div>' +
        '<button type="button" class="pill-btn" data-toggle-clue>' + (clueMasked ? '👁️ 顯示線索' : '🙈 遮住防偷看') + '</button>' +
      '</div>';
    }

    if (s.submitted) {
      content += '<div class="locked-banner"><span>✅</span><div><div>已鎖定本輪選擇：<b>' + html(choiceLabel(s, s.ownAnswer)) + '</b></div><small>等待其他朋友完成出牌，全員送出會自動開獎！</small></div></div>';
    } else if (s.mission === 'pass') content += passChoices(s);
    else if (s.mission === 'quiz') content += quizChoices(s);
    else if (s.hunt) content += huntChoices(s);
    else if (s.task === 'forgery') content += forgeryChoices(s);
    else if (s.task === 'repair') content += repairChoices(s);
    else if (s.game === 'code') content += decodeVault();
    else if (s.task === 'forecast') content += forecastChoices(s);
    else if (s.game === 'star') content += starTreeChoices(s);
    else {
      const choices = s.routes || [];
      content += '<form id="choiceForm"><div class="choice-grid">' + choices.map((r, i) =>
        '<label class="choice-card"><input type="radio" name="choice" value="' + i + '" required>' +
          '<strong>' + html(r.label) + '</strong>' +
          '<small>你將拿到 ' + num(s.players[r.gift].giftNumber) + ' 號 · ' + html(s.players[r.gift].hint) + '</small>' +
        '</label>'
      ).join('') + '</div><button class="btn-lg btn-red full-btn">確認路線</button></form>';
    }
  } else {
    content += '<h3>' + (s.phase === 'done' ? '🎊 最終回合結算' : '📣 第 ' + s.round + ' 輪開獎！') + '</h3>';
    content += '<p class="hunt-outcome">' + html(s.note) + '</p>';

    if (s.hunt) {
      content += huntDelivery(s);
    } else if (s.game === 'sleigh') {
      const gift = s.players[s.held[s.me]];
      content += '<div class="stay-shield"><span class="shield-icon">🛷</span><div>雪橇送來 <b>🎁 ' + num(gift.giftNumber) + ' 號</b>（' + html(gift.hint) + '）</div></div>';
    } else {
      const unit = unitOf(s);
      content += '<div class="locked-banner"><span>' + (s.gains[s.me] > 0 ? '🌟' : '💨') + '</span><div>' +
        '<div><b>' + html(me.name) + '</b> · ' + (s.ownAnswer === undefined ? '本輪未作答' : '本輪選擇：' + html(choiceLabel(s, s.ownAnswer))) + '</div>' +
        '<div>本輪進帳 <b>+' + s.gains[s.me] + ' ' + unit + '</b>　／　目前累積 <b>' + s.scores[s.me] + ' ' + unit + '</b></div>' +
      '</div></div>';
    }

    if (s.game === 'code' && (!s.task || s.task === 'decode') && s.ownAnswer !== undefined && s.distance !== undefined) {
      content += '<p>' + (s.distance === 0 ? '🎯 神準命中密碼！直接拿滿 10 分！' : '📏 你的猜測與真正密碼相差 <b>' + s.distance + '</b>。') + '</p>';
    }
    if (s.task === 'forgery' && s.seals) {
      content += '<div class="choice-grid">' + s.seals.map((seal, i) =>
        '<div class="choice-card" style="cursor:default;border-color:' + (i === s.fake ? 'var(--red)' : '#5ca381') + '">' +
          '<span class="badge ' + (i === s.fake ? 'red' : 'pine') + '">' + (i === s.fake ? '❌ 說謊假封條' : '✅ 真實情報') + '</span>' +
          '<strong>「' + html(seal) + '」</strong>' +
        '</div>'
      ).join('') + '</div>';
    }
    if ((s.game === 'star' || s.task === 'repair') && s.treeCounts) {
      const labels = s.task === 'repair' ? workshops : trees;
      content += '<div class="forest">' + labels.map((label, i) => {
        const count = s.treeCounts[i];
        const targetText = (s.task === 'repair' || s.task === 'choir') && s.targets ? ' / 需 ' + s.targets[i] + ' 人' : ' 人';
        return '<div class="forest-row"><span>' + html(label) + '</span><div class="forest-bar"><i style="--share:' + Math.round(100 * count / s.players.length) + '%"></i></div><b>' + count + targetText + '</b></div>';
      }).join('') + '</div>';
    }

    if (s.phase === 'reveal') {
      content += s.me === 0
        ? '<button class="btn-lg btn-red full-btn" data-next>🚀 大家都準備好了，進入下一輪 →</button>'
        : s.hostAway
          ? '<p>主持人暫時沒有回應。大家都看完結果後，由你幫忙翻頁也可以。</p><button class="btn-lg btn-red full-btn" data-next>🚀 幫大家進入下一輪 →</button>'
          : '<p class="badge pine">⏳ 等待主持人開啟下一輪…</p>';
    }
    if (s.order) {
      const unit = unitOf(s);
      const medals = ['👑', '🥈', '🥉'];
      content += '<h4>🏆 最終積分榜與禮物配對（同分抽籤）</h4><ol class="leaderboard">' + s.order.map((idx, rank) => {
        const p = s.players[idx];
        const prizeGift = s.players[s.result[idx]];
        const hitWish = s.wishHits?.[idx];
        return '<li class="' + (idx === s.me ? 'me-row' : '') + '">' +
          '<span>' + (medals[rank] || '#' + (rank + 1)) + ' ' + html(p.avatar || '🦌') + ' <b>' + html(p.name) + '</b> · ' + s.scores[idx] + ' ' + unit + '</span>' +
          '<span>領 🎁 ' + num(prizeGift.giftNumber) + ' 號' + (hitWish ? ' 🎯心願達成' : '') + '</span>' +
        '</li>';
      }).join('') + '</ol>';
    }
  }
  return '<div class="panel stage">' + content + '</div>';
}

function finalPrizeCard(s) {
  const gift = s.result[s.me];
  const donor = s.players[gift];
  const hitWish = s.wishHits?.[s.me];
  const headline = s.game === 'sleigh'
    ? '拆開手上的 ' + num(donor.giftNumber) + ' 號禮物！'
    : '去拿桌上的 ' + num(donor.giftNumber) + ' 號禮物！';
  const otherGames = Object.keys(games).filter(id => id !== s.game);
  const replay = s.me === 0
    ? '<div class="replay-box">' +
        '<div><strong>🎉 還想再玩一場嗎？</strong><br><small>不用重掃 QR Code，全體原座位直接開新局。大家都領到禮物再按，這一局的結果會清掉。</small></div>' +
        '<div class="replay-actions">' +
          '<button type="button" class="btn-red" data-reset="' + s.game + '">🔄 再玩一局「' + html(games[s.game].title) + '」</button>' +
          otherGames.map(id => '<button type="button" class="secondary" data-reset="' + id + '">' + games[id].icon + ' 換玩「' + html(games[id].title) + '」</button>').join('') +
        '</div>' +
      '</div>'
    : '<p class="badge pine">💡 主持人可隨時開啟下一場，無須重新掃碼！</p>';

  return '<div class="panel prize">' +
    '<div class="prize-medal" aria-hidden="true">🎁</div><br>' +
    '<span class="badge ' + (hitWish ? 'gold' : 'red') + '">' + (hitWish ? '🎯 高分心願達成！搶下鎖定好禮' : '🎄 你的聖誕交換結果出爐') + '</span>' +
    '<h2 class="result">' + headline + '</h2>' +
    '<div class="prize-from"><span>來自 ' + html(donor.avatar || '🦌') + ' <b>' + html(donor.name) + '</b></span><span>·</span><span>「' + html(donor.hint) + '」</span></div>' +
  '</div>' + replay;
}

function roster(s) {
  const unit = unitOf(s);
  return '<div class="roster-head"><h3>👥 派對座位名單（' + s.players.length + ' 人）</h3></div>' +
    '<ul class="names">' + s.players.map((p, i) => {
      const gift = s.phase === 'done' ? s.result[i] : s.held ? s.held[i] : i;
      const statusHtml = s.phase === 'playing'
        ? '<span class="status-chip ' + (s.submittedPlayers?.[i] ? 'done' : 'wait') + '" data-seat-status="' + i + '">' + (s.submittedPlayers?.[i] ? '✅ 已鎖定' : '💭 思考中') + '</span>'
        : (s.scores && s.game !== 'sleigh' ? '<span class="status-chip score">⭐ ' + s.scores[i] + ' ' + unit + '</span>' : '');
      const giftLine = s.phase === 'lobby'
        ? '帶來 🎁 ' + num(p.giftNumber) + ' 號 · ' + html(p.hint)
        : (s.phase === 'done' ? '🎉 抽中 ' : (s.game === 'sleigh' ? '目前拿著 ' : '帶來 ')) + '🎁 ' + num(s.players[gift].giftNumber) + ' 號 · ' + html(s.players[gift].hint);
      const actions = (s.me === 0 && i !== 0 ? '<button type="button" class="back" data-pass="' + p.giftNumber + '">🎫 協助換機</button>' : '') +
        (s.phase === 'lobby' && (s.me === 0 || s.me === i) ? '<button type="button" class="back" data-remove="' + p.giftNumber + '">' + (i === s.me ? '🚪 退出房間' : '✕ 移除座位') + '</button>' : '');
      return '<li class="' + (i === s.me ? 'is-me' : '') + '">' +
        '<div class="seat-top">' +
          '<div class="seat-name"><span class="seat-avatar">' + html(p.avatar || '🦌') + '</span><span>' + num(p.giftNumber) + ' 席 · ' + html(p.name) + (i === s.me ? '（你）' : '') + '</span></div>' +
          statusHtml +
        '</div>' +
        '<small>' + giftLine + '</small>' +
        (actions ? '<div class="seat-actions">' + actions + '</div>' : '') +
      '</li>';
    }).join('') + '</ul>';
}

function bindSearch(form) {
  const search = form.querySelector('input[type="search"]');
  if (!search) return;
  search.oninput = () => {
    const wanted = search.value.trim().toLowerCase();
    let matches = 0;
    for (const card of form.querySelectorAll('.choice-card')) {
      card.hidden = !card.dataset.find.includes(wanted);
      if (card.hidden) card.querySelector('input').checked = false;
      else matches++;
    }
    form.querySelector('.no-match').hidden = matches > 0;
    form.scrollIntoView({block: 'start'}); // or the few cards left could sit behind the button
  };
  // The keyboard's done key only closes the keyboard; it must not send the choice
  search.onkeydown = e => {
    if (e.key !== 'Enter' || e.isComposing || e.keyCode === 229) return;
    e.preventDefault();
    search.blur();
  };
}

function bindInteractiveForms(s) {
  const hunt = byId('huntForm');
  if (hunt) {
    hunt.onchange = () => sfx('tap');
    hunt.onsubmit = e => {
      e.preventDefault();
      act('answer', {giftNumber: Number(hunt.elements.gift.value), round: s.round});
    };
    bindSearch(hunt);
  }

  const passForm = byId('passForm');
  if (passForm) {
    passForm.onchange = () => sfx('tap');
    passForm.onsubmit = e => {
      e.preventDefault();
      act('answer', {seatNumber: Number(passForm.elements.seat.value), round: s.round});
    };
    bindSearch(passForm);
  }

  const choiceForm = byId('choiceForm');
  if (choiceForm) {
    choiceForm.onchange = () => sfx('tap');
    choiceForm.onsubmit = e => {
      e.preventDefault();
      act('answer', {value: Number(choiceForm.elements.choice.value), round: s.round});
    };
  }

  const forecastForm = byId('forecastForm');
  if (forecastForm) {
    forecastForm.onchange = () => sfx('tap');
    forecastForm.onsubmit = e => {
      e.preventDefault();
      const landed = Number(forecastForm.elements.landed.value);
      const predicted = Number(forecastForm.elements.predicted.value);
      act('answer', {value: landed * 3 + predicted, round: s.round});
    };
  }

  const guess = byId('guess');
  if (guess) {
    const input = byId('vaultInput');
    const syncDigits = val => {
      const clamped = Math.max(10, Math.min(99, Number(val) || 50));
      byId('digitTen').textContent = Math.floor(clamped / 10);
      byId('digitOne').textContent = clamped % 10;
    };
    if (input) input.oninput = () => syncDigits(input.value);
    guess.onclick = e => {
      const wheel = e.target.closest('[data-wheel]');
      if (!wheel || !input) return;
      sfx('tap');
      const cur = Math.max(10, Math.min(99, Number(input.value) || 50));
      let ten = Math.floor(cur / 10), one = cur % 10;
      const dir = Number(wheel.dataset.dir);
      if (wheel.dataset.wheel === 'ten') ten = ((ten - 1 + dir + 9) % 9) + 1;
      else one = (one + dir + 10) % 10;
      input.value = String(ten * 10 + one);
      syncDigits(input.value);
    };
    guess.onsubmit = e => {
      e.preventDefault();
      act('answer', {value: Number(guess.elements.value.value), round: s.round});
    };
  }
}

function updateLiveProgress(s) {
  if (s.phase !== 'playing') return;
  const remainMs = Math.max(0, s.deadline - Date.now() - clockOffset);
  const remainSec = Math.ceil(remainMs / 1000);
  const totalSec = s.settings?.seconds ?? 75;
  const pct = Math.max(0, Math.min(100, (remainMs / (totalSec * 1000)) * 100));

  const fill = byId('timerFill');
  const timerText = byId('timerText');
  const countText = byId('submitCountText');
  const level = remainSec <= 10 ? 'urgent' : remainSec <= 20 ? 'warn' : '';

  if (fill) {
    fill.style.setProperty('--pct', pct.toFixed(1) + '%');
    fill.className = 'timer-fill' + (level ? ' ' + level : '');
  }
  if (timerText) {
    timerText.textContent = '⏱️ 剩 ' + remainSec + ' 秒';
    timerText.className = 'timer-pill' + (level ? ' ' + level : '');
  }
  if (countText) {
    countText.textContent = '✅ 已出牌 ' + s.count + ' / ' + s.players.length + ' 人';
  }
  if (remainSec > 0 && remainSec <= 5 && remainSec !== lastTickSec && !s.submitted) {
    lastTickSec = remainSec;
    sfx('tick');
  }
  if (s.submittedPlayers) {
    for (const el of document.querySelectorAll('[data-seat-status]')) {
      const idx = Number(el.dataset.seatStatus);
      const done = s.submittedPlayers[idx];
      el.textContent = done ? '✅ 已鎖定' : '💭 思考中';
      el.className = 'status-chip ' + (done ? 'done' : 'wait');
    }
  }
}

// Reloading the results page must not count the same game twice.
function countedFinish(done) {
  const name = 'gift-finish-' + roomCode;
  try {
    const before = sessionStorage.getItem(name);
    if (done) sessionStorage.setItem(name, '1');
    else if (before) sessionStorage.removeItem(name);
    return !!before;
  } catch { return false; }
}

function draw(s) {
  state = s;
  clockOffset = s.serverTime - Date.now();

  const stageKey = [s.game, s.phase, s.round, s.deadline].join(':');
  if (prevStageKey && prevStageKey !== stageKey) {
    window.scrollTo({top: 0, behavior: 'smooth'});
    clueMasked = false;
    lastTickSec = -1;
    if (s.phase === 'playing') sfx('start');
    else if (s.phase === 'reveal') sfx('reveal');
    else if (s.phase === 'done') { sfx('win'); launchConfetti(); }
  }
  if (s.phase !== 'done') countedFinish(false);
  else if (prevStageKey !== stageKey && !countedFinish(true)) document.dispatchEvent?.(new Event('brad:finish'));
  prevStageKey = stageKey;

  const {serverTime, count, submittedPlayers, wish, seen, ...view} = s;
  const key = JSON.stringify({...view, lanOrigin: s.phase === 'lobby' ? s.lanOrigin : undefined});

  if (stamp !== key) {
    stamp = key;
    prevWish = wish;
    const header = '<div class="room-top">' +
      '<div><small>房號 ' + roomCode + '　·　' + s.players.length + ' / ' + (s.settings?.capacity ?? 25) + ' 人</small><h2>' + games[s.game].icon + ' ' + html(games[s.game].title) + '</h2></div>' +
      (s.settings ? '<div class="room-meta"><span class="badge gold">⏱️ 每輪 ' + s.settings.seconds + ' 秒</span><span class="badge pine">🔄 共 ' + s.settings.rounds + ' 輪</span></div>' : '') +
    '</div>';

    let content;
    if (s.phase === 'lobby') {
      const url = invite(s);
      const need = Math.max(0, 4 - s.players.length);
      content = stepCards(s.game) +
        '<div class="sticker-callout">' +
          '<span class="sticker-tag">🎁 ' + num(s.players[s.me].giftNumber) + ' 號</span>' +
          '<div><strong>請把「' + num(s.players[s.me].giftNumber) + ' 號」寫或貼在你的禮物上！</strong><br><small>貼好後把禮物放到派對桌上，準備開玩。</small></div>' +
        '</div>' +
        '<div class="panel invite">' +
          '<img alt="加入房間的 QR Code" src="/qr?link=' + encodeURIComponent(url) + '">' +
          '<div class="invite-body">' +
            '<small>📱 朋友掃碼或輸入六碼房號加入</small>' +
            '<div class="number">' + roomCode + '</div>' +
            '<div class="invite-row">' +
              '<input id="inviteUrl" aria-label="房間邀請網址" readonly value="' + html(url) + '">' +
              '<button type="button" class="secondary" data-copy-invite>📋 複製邀請連結</button>' +
            '</div>' +
            '<div role="status" id="copyStatus"></div>' +
            (s.keepUntil ? '<small>🗓️ 房間至少保留到 ' + s.keepUntil.split('-').slice(1).map(Number).join(' 月 ') + ' 日，期間有人回來就會自動延長</small>' : '') +
          '</div>' +
        '</div>' +
        wishWidget(s) +
        '<div class="lobby-start-bar">' +
          '<div><strong>' + (need ? '⏳ 滿 4 人即可開局（還差 ' + need + ' 人）' : '🎉 人數已達標，隨時可以開始！') + '</strong></div>' +
          (s.me === 0
            ? '<button class="btn-lg btn-red" data-start ' + (need ? 'disabled' : '') + '>' + (need ? '還差 ' + need + ' 位朋友' : '🚀 全員就緒，開始遊戲！') + '</button>'
            : '<span class="badge pine">等待主持人按開始…</span>') +
        '</div>' +
        guide(s.game, false);
    } else if (s.settings && s.phase !== 'done') {
      content = partyPanel(s) + wishWidget(s) + guide(s.game, false);
    } else if (s.phase === 'playing') {
      const options = s.game === 'sleigh' ? s.options.map(step => '順移 ' + step + ' 站') : trees;
      const prompt = s.game === 'code' ? '聖誕密碼是幾號？' : s.game === 'star' ? '你想躲在哪棵樹？' : '這輪禮物往哪走？';
      const control = s.game === 'code'
        ? decodeVault()
        : '<form id="choiceForm"><div class="choice-grid">' + options.map((v, i) => '<label class="choice-card"><input type="radio" name="choice" value="' + i + '" required><strong>' + html(v) + '</strong></label>').join('') + '</div><button class="btn-lg btn-red full-btn">送出選擇</button></form>';
      content = '<div class="panel stage"><h3>' + prompt + '</h3>' + (s.submitted ? '<b>✅ 已收到你的選擇</b>' : control) + '</div>';
    } else {
      content = finalPrizeCard(s) + (s.settings ? partyPanel(s) : '<p>' + html(s.note) + '</p>') +
        '<a class="action-link secondary" href="/">← 回遊戲大廳</a>' +
        '<nav class="creator-links" aria-label="作者與支持">' +
          '<a href="https://portaly.cc/bradmakeitagain" target="_blank" rel="noopener noreferrer">Brad 又做了個東西</a>' +
          '<a href="https://portaly.cc/bradmakeitagain/support" target="_blank" rel="noopener noreferrer">☕ 請 Brad 喝杯咖啡</a>' +
        '</nav>';
    }

    byId('room').innerHTML = header + content + roster(s) +
      '<details class="recovery-box"><summary>🔐 查看私人復原碼（換手機或斷線備用）</summary>' +
        '<p>若中途換手機或清除瀏覽器資料，輸入房號與下方復原碼即可接回原座位；也可直接請主持人點「協助換機」。</p>' +
        '<code>' + html(s.recoveryCode.match(/.{1,4}/g).join('-')) + '</code>' +
      '</details>';

    bindInteractiveForms(s);
  } else if (prevWish !== wish) {
    prevWish = wish;
    const wishBox = byId('room').querySelector('.wish-box');
    if (wishBox) wishBox.outerHTML = wishWidget(s);
  }

  updateLiveProgress(s);
}

// One stuck request must not hold up the next one, or an answer waiting to be sent.
const pollTimeout = 5000, actTimeout = 6000;
let poll, pollOffline = false;
async function refresh() {
  if (!token || busy) return;
  busy = true;
  const controller = poll = new AbortController();
  try {
    const had = state;
    let latest = await api('/api/rooms/' + roomCode + '?seen=' + (had?.seen || ''), null, {timeout: pollTimeout, controller});
    if (latest.same) latest = {...had, serverTime: latest.serverTime}; // nothing new since the last answer
    if (pollOffline) showToast('');
    pollOffline = false;
    draw(latest);
  } catch (e) {
    if (controller.replaced) return;
    pollOffline = !e.status;
    if (e.status === 401 || e.status === 404) forgetSeat();
    if (e.status === 401) setup('join');
    if (e.status === 404) enterBy('missing');
    else displayError(e.status ? e : new Error('連線中斷，正在重新連線…'));
  } finally { busy = false; }
  if (!token && mode === 'join') knock(); // the seat is gone; the game may have started without us
}

function forgetSeat() {
  if (localStorage.getItem('gift-' + roomCode) === token) localStorage.removeItem('gift-' + roomCode);
  token = null;
  state = null;
  stamp = '';
  prevWish = undefined;
  prevStageKey = '';
}

let acting = false;
async function act(action, data) {
  if (acting) return;
  acting = true;
  if (poll) { poll.replaced = true; poll.abort(); }
  while (busy) await new Promise(resolve => setTimeout(resolve, 30));
  busy = true;
  let outdated = false;
  try {
    const updated = await send(action, data);
    if (action === 'answer' || action === 'wish') sfx('lock');
    if (action === 'pass') {
      byId('ticketFor').textContent = '請當面交給 ' + num(data.giftNumber) + ' 號禮物的主人：';
      byId('ticketCode').textContent = updated.pass.match(/.{4}/g).join('-');
      byId('ticket').showModal();
    } else if (updated.left) {
      forgetSeat();
      roomCode = '';
      history.replaceState(null, '', '/');
      show('welcome');
    } else {
      showToast('');
      draw(updated);
    }
  } catch (e) {
    outdated = e.outdated;
    if (!outdated) displayError(e);
  } finally {
    busy = false;
    acting = false;
  }
  if (outdated) await refresh();
}

// The server keeps the first answer of a round and gives the same seat to the same joinKey, so sending these again is safe.
async function send(action, data) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await api('/api/rooms/' + roomCode + '/' + action, data, {timeout: actTimeout});
    } catch (e) {
      // Already done: an earlier try got through, or someone else turned the page first
      if (e.status === 409 && (action === 'next' || attempt > 1)) e.outdated = true;
      if (e.status || !['answer', 'join'].includes(action) || attempt === 3) throw e;
      showToast(action === 'join' ? '連線不穩，正在重新加入…' : '連線不穩，正在重新送出…');
    }
  }
}

async function copyInvite() {
  const field = byId('inviteUrl');
  const status = byId('copyStatus');
  sfx('tap');
  try {
    await navigator.clipboard.writeText(field.value);
    status.textContent = '✅ 已複製房間邀請連結！快貼到群組吧';
    return;
  } catch {}
  field.focus();
  field.select();
  field.setSelectionRange(0, field.value.length);
  let copied = false;
  try { copied = document.execCommand('copy'); } catch {}
  status.textContent = copied ? '✅ 已複製房間邀請連結！' : '請手動複製上方已選取的網址';
}

byId('room').onclick = e => {
  if (e.target.closest('[data-copy-invite]')) return copyInvite();
  if (e.target.closest('[data-toggle-clue]')) {
    clueMasked = !clueMasked;
    const ticket = byId('clueTicket');
    const btn = e.target.closest('[data-toggle-clue]');
    if (ticket) ticket.classList.toggle('masked', clueMasked);
    if (btn) btn.textContent = clueMasked ? '👁️ 顯示線索' : '🙈 遮住防偷看';
    return;
  }
  const wishBtn = e.target.closest('[data-wish]');
  if (wishBtn) return act('wish', {giftNumber: Number(wishBtn.dataset.wish)});

  const resetBtn = e.target.closest('[data-reset]');
  if (resetBtn) {
    const next = resetBtn.dataset.reset;
    const message = '開新的一局「' + games[next].title + '」？所有人手機上的結果會馬上清掉，請先確認大家都領到禮物了。';
    if (window.confirm(message)) act('reset', {game: next});
    return;
  }

  const pass = e.target.closest('[data-pass]');
  if (pass) return act('pass', {giftNumber: Number(pass.dataset.pass)});

  if (e.target.closest('[data-next]')) return act('next', {round: state.round});

  const remove = e.target.closest('[data-remove]');
  if (remove) {
    const giftNumber = Number(remove.dataset.remove);
    const player = state.players.find(p => p.giftNumber === giftNumber);
    if (!player) return;
    let message = '將 ' + player.name + '（' + num(giftNumber) + ' 號）和這份禮物移出本場交換？';
    if (state.me === 0 && player === state.players[0]) message += state.players[1] ? ' 下一位玩家將接任主持人。' : ' 房間將關閉。';
    if (window.confirm(message)) act('remove', {giftNumber});
    return;
  }
  if (e.target.closest('[data-start]')) act('start', {});
};

if (token && roomCode) { show('room'); refresh(); }
else if (roomCode) { setup('join'); knock(); }
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && !acting && token) refresh();
});
let pollTicks = 0;
setInterval(() => {
  pollTicks++;
  // Keep the countdown moving even when no answer comes back from the server
  if (state && !document.hidden) updateLiveProgress(state);
  if (!acting && !document.hidden && token && (state?.phase !== 'done' || pollTicks % 2 === 0)) refresh();
}, 1000);
