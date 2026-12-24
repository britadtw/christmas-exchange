import {canTrade,partySettings,openPartyRound,settleParty} from './party.mjs';
import {randomBytes, randomInt, randomUUID} from 'node:crypto';
import {avatars, games, trees} from './public/games.mjs';

export function demand(ok, message, status = 400) {
  if (!ok) throw Object.assign(new Error(message), {status});
}
function shuffle(items) {
  const result = [...items];
  for (let i = result.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [result[i], result[j]] = [result[j], result[i]];
  }
  return result;
}
function field(value, max) {
  demand(typeof value === 'string' && value.trim().length > 0 && value.trim().length <= max, '請填寫有效的暱稱和禮物提示');
  return value.trim();
}
function recoveryCode() {
  return randomBytes(10).toString('hex').toUpperCase();
}

// Older rooms numbered gifts by their original position.
export function upgradeRoom(room) {
  let changed = false;
  if (room.phase==='lobby' && !room.settings) {
    room.settings=partySettings({});
    changed = true;
  }
  if (room.nextGiftNumber === undefined) {
    room.players.forEach((player, i) => {
      player.giftNumber = i + 1;
      player.recoveryCode = recoveryCode();
    });
    room.nextGiftNumber = room.players.length + 1;
    changed = true;
  }
  room.players.forEach((player, i) => {
    if (!player.avatar) {
      player.avatar = avatars[(player.giftNumber ? player.giftNumber - 1 : i) % avatars.length];
      changed = true;
    }
  });
  return changed;
}

export function recover(room, code) {
  demand(typeof code === 'string', '請輸入復原碼');
  const normalized = code.replace(/[\s-]/g, '').toUpperCase();
  const player = room.players.find(p => p.recoveryCode === normalized || (p.pass?.code === normalized && p.pass.expires>Date.now()));
  demand(player, '復原碼與房間不符', 403);
  delete player.pass;
  delete player.joinKey; // the seat has moved; the old device must not be able to claim it back
  player.token = randomUUID();
  return player.token;
}

export function removePlayer(room, actor, giftNumber) {
  demand(room.phase === 'lobby', '遊戲開始後無法更動座位', 409);
  const target = room.players.findIndex(p => p.giftNumber === giftNumber);
  demand(target >= 0, '這個座位已退出', 409);
  demand(actor === 0 || actor === target, '只有主持人可以移除其他玩家', 403);
  room.players.splice(target, 1);
}
// Whether someone new can still sit down: 'open', 'started' or 'full'
export function door(room) {
  if (room.phase !== 'lobby') return 'started';
  return room.players.length < (room.settings?.capacity ?? 25) ? 'open' : 'full';
}
// A phone picks a random joinKey and repeats it until it hears back. If the seat was given out but the
// reply got lost, the same key returns that seat instead of leaving it empty with the name taken.
export function join(room, form) {
  const joinKey = typeof form.joinKey === 'string' && /^[a-f0-9]{32}$/.test(form.joinKey) ? form.joinKey : undefined;
  const seated = joinKey && room.players.find(p => p.joinKey === joinKey);
  const entry = door(room);
  if (seated && entry === 'started') return seated.token;
  demand(entry !== 'started', '這一場已經開始', 409);
  demand(seated || entry === 'open', '房間已滿', 409);
  const name = field(form.name, 16);
  demand(!room.players.some(p => p !== seated && p.name === name), '暱稱已有人使用，換一個試試', 409);
  if (seated) {
    seated.name = name;
    seated.hint = field(form.hint, 60);
    if (avatars.includes(form.avatar)) seated.avatar = form.avatar;
    return seated.token;
  }
  const giftNumber = room.nextGiftNumber++;
  const avatar = avatars.includes(form.avatar) ? form.avatar : avatars[(giftNumber - 1) % avatars.length];
  const player = {name, hint: field(form.hint, 60), avatar, giftNumber, recoveryCode: recoveryCode(), token: randomUUID(), joinKey};
  room.players.push(player);
  return player.token;
}
export function createRoom(form) {
  demand(Object.hasOwn(games, form.game), '請選擇遊戲');
  const room = {game:form.game, settings:partySettings(form), phase:'lobby', nextGiftNumber:1, players:[], round:0, offset:0, answers:{}, note:''};
  join(room, form);
  return room;
}
function openRound(room, now) {
  if (room.settings) return openPartyRound(room,now);
  room.round++;
  room.answers = {};
  room.deadline = now + (room.game === 'sleigh' ? 15000 : 30000);
  if (room.game === 'sleigh') {
    const n = room.players.length;
    const steps = Array.from({length:n - 1}, (_, i) => i + 1)
      .filter(step => room.round < 3 || (room.offset + step) % n !== 0);
    room.options = shuffle(steps).slice(0, 2);
  }
}
export function start(room, index, now) {
  demand(index === 0, '只有主持人可以開始', 403);
  demand(room.phase === 'lobby' && room.players.length >= 4, '需有 4～25 人在等待室才能開始', 409);
  room.phase = 'playing';
  if (!room.settings && room.game === 'code') room.secret = randomInt(1, 100);
  openRound(room, now);
}
function settle(room, now) {
  if (room.settings) {
    settleParty(room);
    if (room.phase === 'reveal') room.revealedAt = now;
    return;
  }
  const n = room.players.length;
  const values = Object.values(room.answers);
  if (room.game === 'sleigh') {
    const votes = [0, 0];
    for (const vote of values) votes[vote]++;
    const winner = votes[0] === votes[1] ? randomInt(2) : Number(votes[1] > votes[0]);
    const step = room.options[winner];
    room.offset = (room.offset + step) % n;
    room.note = '第 ' + room.round + ' 輪票數 ' + votes.join('：') + '，禮物順移 ' + step + ' 站。';
    if (room.round < 3) return openRound(room, now);
    room.result = room.players.map((_, i) => (i - room.offset + n) % n);
  } else {
    const tally = trees.map((_, i) => values.filter(v => v === i).length);
    const score = i => {
      const answer = room.answers[i];
      if (answer === undefined) return Infinity;
      return room.game === 'code' ? Math.abs(answer - room.secret) : tally[answer];
    };
    const order = shuffle(room.players.map((_, i) => i)).sort((a,b) => score(a) - score(b));
    room.result = Array(n);
    order.forEach((index, i) => {room.result[index] = order[(i + 1) % n];});
    room.note = room.game === 'code' ? '聖誕密碼是 ' + room.secret : trees.map((t,i) => t + ' ' + tally[i] + ' 人').join(' ／ ');
  }
  room.phase = 'done';
}
export function advance(room, now) {
  if (room.phase !== 'playing' || now < room.deadline) return false;
  settle(room, now);
  return true;
}
export function answer(room, index, form, now) {
  demand(room.phase === 'playing' && room.round === form.round && now < room.deadline, '這回合已結束', 409);
  let value=form.value;
  if(room.mission==='pass') value=form.seatNumber;
  else if(room.hunt && room.mission!=='quiz') value=form.giftNumber;
  const valid = room.task==='forecast' ? value>=0 && value<9 :
    ['repair','forgery','choir'].includes(room.task) ? value>=0 && value<3 :
    room.mission==='quiz' ? value>=0 && value<room.quiz.options.length :
    room.mission==='pass' ? room.players.some((p,i)=>p.giftNumber===value && canTrade(room.held,index,i)) :
    room.hunt ? room.players.some((p,i)=>i!==index && p.giftNumber===value) : room.game === 'code' ? value >= (room.settings ? 10 : 1) && value <= 99 : value >= 0 && value < (room.game === 'star' ? trees.length : (room.routes?.length ?? 2));
  demand(Number.isInteger(value) && valid, '請選擇有效答案');
  if (Object.hasOwn(room.answers, index)) return;
  room.answers[index] = value;
  if (Object.keys(room.answers).length === room.players.length) settle(room, now);
}
export function setWish(room, index, giftNumber) {
  demand(room.phase !== 'done', '本場已結束，無法更改心願', 409);
  if (giftNumber === null || giftNumber === 0) {
    delete room.players[index].wish;
    return;
  }
  const target = room.players.findIndex(p => p.giftNumber === giftNumber);
  demand(Number.isInteger(giftNumber) && target >= 0 && target !== index, '請選擇其他人的禮物');
  room.players[index].wish = giftNumber;
}
export function resetRoom(room, index, form = {}) {
  demand(index === 0, '只有主持人可以重新開局', 403);
  demand(room.phase === 'done', '遊戲結束後才能重新開局', 409);
  const nextGame = form.game ?? room.game;
  demand(Object.hasOwn(games, nextGame), '請選擇遊戲');
  const capacity = Math.max(room.players.length, Number(form.capacity ?? room.settings?.capacity ?? 25));
  room.settings = partySettings({
    capacity,
    seconds: form.seconds ?? room.settings?.seconds ?? 75,
    rounds: form.rounds ?? room.settings?.rounds ?? 3
  });
  room.game = nextGame;
  room.phase = 'lobby';
  room.round = 0;
  room.offset = 0;
  room.answers = {};
  room.note = '';
  for (const key of ['deadline','options','result','secret','task','seals','fake','targets','mission','quiz','hunt','previousHeld','bidCounts','priority','treeCounts','held','routes','clues','stars','gains','scores','order','riddleDeck','usedCodes','wishHits','wishes','revealedAt']) {
    delete room[key];
  }
  for (const p of room.players) {
    delete p.wish;
  }
}
// Between rounds, a host who has not been heard from for this long no longer holds up the party.
// The wait also runs from the reveal, so everyone has time to read the result.
export const HOST_AWAY_MS = 30000;
export function hostAway(room, hostSeenAt, now, limit = HOST_AWAY_MS) {
  return room.phase === 'reveal' && now - Math.max(hostSeenAt, room.revealedAt ?? 0) >= limit;
}
export function nextRound(room,index,round,now,away=false) {
  demand(room.phase==='reveal' && room.round===round,'本輪已翻頁',409);
  demand(index===0 || away,'請等主持人翻開下一輪',403);
  openPartyRound(room,now);
}
export function issuePass(room,index,giftNumber,now) {
  demand(index===0,'只有主持人能協助回席',403);
  const p=room.players.find(p=>p.giftNumber===giftNumber);
  demand(p && p!==room.players[0],'請選擇參加者');
  p.pass={code:randomBytes(6).toString('hex').toUpperCase(),expires:now+5*60000};
  return p.pass.code;
}
export function snapshot(room, index) {
  const {game,phase,round,offset,options,deadline,note,result} = room;
  return {game,phase,round,offset,options,deadline,note,result,me:index,serverTime:Date.now(),
    task:room.task,
    seals:room.task==='forgery'?room.seals:undefined,
    fake:room.task==='forgery' && room.phase!=='playing'?room.fake:undefined,
    secret:room.game==='code' && ['decode','forgery'].includes(room.task) && room.phase!=='playing'?room.secret:undefined,
    targets:room.targets,
    distance:room.game==='code' && (!room.task || room.task==='decode') && room.phase!=='playing' && room.answers[index]!==undefined ? Math.abs(room.answers[index]-room.secret) : undefined,
    mission:room.mission, quiz:room.mission==='quiz' ? {prompt:room.quiz.prompt,options:room.quiz.options,solution:room.phase==='playing'?undefined:room.quiz.solution} : undefined,
    hunt:room.hunt, previousHeld:room.previousHeld, bidCounts:room.bidCounts, priority:room.priority?.[index],
    treeCounts:room.treeCounts,settings:room.settings,held:room.held, routes:room.routes?.map(v=>({label:v.label,gift:v.next[index]})), clue:room.clues?.[index], stars:room.stars, ownAnswer:room.answers[index], gains:room.gains, scores:room.scores, order:room.order,
    wish:room.players[index].wish,
    wishHits:room.phase==='done'?room.wishHits:undefined,
    submitted:Object.hasOwn(room.answers,index),
    submittedPlayers:room.players.map((_,i)=>Object.hasOwn(room.answers,i)),
    count:Object.keys(room.answers).length,
    recoveryCode:room.players[index].recoveryCode,
    players:room.players.map(({name,hint,giftNumber,avatar}) => ({name,hint,giftNumber,avatar}))};
}
