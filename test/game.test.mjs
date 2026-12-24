import test from 'node:test';
import assert from 'node:assert/strict';
import {createRoom,join,start,answer,advance,nextRound,resetRoom,setWish,snapshot} from '../game.mjs';
import {games} from '../public/games.mjs';

function makeRoom(game,n) {
  const room=createRoom({name:'主持',hint:'暖暖的',game});
  for(let i=1;i<n;i++) join(room,{name:'客人'+i,hint:'方的'});
  return room;
}
function validSeat(r,i) {
  return r.players.find((_,j)=>j!==i && r.held[i]!==j && r.held[j]!==i)?.giftNumber;
}
function validValue(r,i) {
  if(r.task==='decode') return 10 + (i * 7) % 90;
  if(r.task==='forecast') return ((i % 3) * 3) + ((i + 1) % 3);
  if(['forgery','repair','choir','harvest'].includes(r.task)) return i % 3;
  return i % 2;
}
for(const game of Object.keys(games)) {
  test(game+' supports every size from 4 through 25, with answers and timeouts',()=>{
    for(let n=4;n<=25;n++) for(const timeout of [true,false]) {
      const room=makeRoom(game,n);
      let now=1000;
      start(room,0,now);
      let rounds=0;
      while(room.phase!=='done'){
        if(room.phase==='reveal') nextRound(room,0,room.round,now);
        assert.ok(++rounds<=3);
        for(let i=0;i<(timeout?n-1:n);i++){
          answer(room,i,{round:room.round,value:validValue(room,i),seatNumber:validSeat(room,i),giftNumber:room.players[(i+1)%n].giftNumber},now);
        }
        if(timeout) {now=room.deadline;assert.ok(advance(room,now));}
      }
      assert.deepEqual([...room.result].sort((a,b)=>a-b),Array.from({length:n},(_,i)=>i));
      assert.ok(room.result.every((gift,i)=>gift!==i));
    }
  });
}
test('capacity, host, private state and stale votes',()=>{
  const r=makeRoom('sleigh',3);
  assert.throws(()=>start(r,0,0));join(r,{name:'四',hint:'甜'});
  assert.throws(()=>start(r,1,0));start(r,0,0);
  assert.throws(()=>join(r,{name:'晚了',hint:'小'}));
  answer(r,0,{round:1,giftNumber:2},1);answer(r,0,{round:1,giftNumber:3},2);
  assert.equal(r.answers[0],2);
  assert.ok(!JSON.stringify(snapshot(r,1)).includes(r.players[0].token));
  advance(r,r.deadline);assert.throws(()=>answer(r,1,{round:1,value:0},16000));
  assert.throws(()=>join(makeRoom('star',25),{name:'26',hint:'小'}));
});

test('joining again with the same key returns the same seat, also when the room is full or has started', async () => {
  const {recover, removePlayer} = await import('../game.mjs');
  const joinKey='a1'.repeat(16), form={name:'阿凱',hint:'藍盒',joinKey};
  const r=makeRoom('code',3);
  r.settings.capacity=4;
  const token=join(r,form);
  assert.equal(join(r,form),token);
  assert.equal(join(r,{...form,name:'阿凱凱',hint:'綠盒'}),token);
  assert.deepEqual(r.players.map(p=>p.giftNumber),[1,2,3,4]);
  assert.deepEqual([r.players[3].name,r.players[3].hint],['阿凱凱','綠盒']);
  assert.throws(()=>join(r,{...form,name:'客人1'}),{status:409});
  assert.throws(()=>join(r,{name:'阿凱凱',hint:'別人',joinKey:'b2'.repeat(16)}),{status:409});
  assert.ok(!JSON.stringify(r.players.map((_,i)=>snapshot(r,i))).includes(joinKey));

  start(r,0,0);
  assert.equal(join(r,form),token);
  assert.throws(()=>join(r,{name:'晚了',hint:'小',joinKey:'c3'.repeat(16)}),{status:409});
  // Once the seat has moved to another phone, the old key no longer opens it
  const moved=recover(r,r.players[3].recoveryCode);
  assert.throws(()=>join(r,form),{status:409});
  assert.equal(r.players[3].token,moved);

  // Pages opened before this change send no key; a malformed one is ignored
  const old=makeRoom('code',2);
  for(const bad of [undefined,'','x',joinKey.toUpperCase(),1,{},[joinKey]]) {
    join(old,{name:'同名',hint:'盒',joinKey:bad});
    assert.throws(()=>join(old,{name:'同名',hint:'盒',joinKey:bad}),{status:409});
    removePlayer(old,0,old.players.at(-1).giftNumber);
  }
  assert.equal(old.players.length,2);
});

test('removal preserves gift labels and reconnect preserves the original seat', async () => {
  const {removePlayer, recover, upgradeRoom} = await import('../game.mjs');
  const r = makeRoom('star',5);
  delete r.nextGiftNumber;
  for (const p of r.players) {
    delete p.giftNumber;
    delete p.recoveryCode;
  }
  assert.equal(upgradeRoom(r),true);
  assert.equal(upgradeRoom(r),false);
  const guest = r.players[1];
  assert.throws(()=>removePlayer(r,2,guest.giftNumber));
  removePlayer(r,0,guest.giftNumber);
  assert.throws(()=>recover(r,guest.recoveryCode));
  join(r,{name:'新客人',hint:'小巧'});
  assert.deepEqual(r.players.map(p=>p.giftNumber),[1,3,4,5,6]);
  removePlayer(r,0,1);
  r.settings.rounds=1;
  const host = r.players[0];
  start(r,0,1000);
  assert.throws(()=>removePlayer(r,0,host.giftNumber));
  answer(r,0,{round:1,value:1},1001);
  const priorToken = host.token;
  assert.equal(recover(r,host.recoveryCode.toLowerCase()),host.token);
  assert.notEqual(host.token,priorToken);
  const view = snapshot(r,0);
  assert.equal(view.submitted,true);
  assert.equal(view.players[0].giftNumber,3);
  assert.ok(!JSON.stringify(view).includes(r.players[1].recoveryCode));
  advance(r,r.deadline);
  assert.deepEqual(r.result.map(i=>r.players[i].giftNumber).sort((a,b)=>a-b),[3,4,5,6]);
});

test('room settings, targeted gifts and host handoff passes', async()=>{
  const {issuePass,recover}=await import('../game.mjs');
  const r=createRoom({game:'sleigh',name:'主持',hint:'鐘',seconds:'120',capacity:'4',rounds:'18'});
  for(let i=1;i<4;i++) join(r,{name:String(i),hint:'小'});
  assert.throws(()=>join(r,{name:'額外',hint:'小'}));
  assert.throws(()=>issuePass(r,1,3,Date.now()));
  const pass=issuePass(r,0,2,Date.now());
  assert.ok(!JSON.stringify(snapshot(r,0)).includes(pass));
  assert.equal(recover(r,pass),r.players[1].token);
  assert.throws(()=>recover(r,pass));
  start(r,0,1000);
  const seen=new Set();
  for(let round=1;round<=18;round++) {
    assert.equal(r.deadline,121000);
    const target=(round%3)+1;
    const before=[...r.held];
    assert.equal(r.mission,['hunt','pass','quiz'][(round-1)%3]);
    if(r.mission==='quiz') {
      if(round<=36) assert.ok(!seen.has(r.quiz.prompt));
      seen.add(r.quiz.prompt);
      assert.equal(snapshot(r,0).quiz.solution,undefined);
    }
    for(let i=0;i<4;i++) answer(r,i,{round,value:r.quiz?.options.indexOf(r.quiz.solution),seatNumber:validSeat(r,i),giftNumber:r.players[(i+target)%4].giftNumber},1000);
    if(r.mission==='quiz') assert.deepEqual(r.held,before);
    if(r.mission==='pass') assert.notDeepEqual(r.held,before);
    if(r.mission==='hunt') assert.deepEqual(r.held,[0,1,2,3].map(i=>(i+target)%4));
    if(round<18) {
      assert.throws(()=>nextRound(r,1,round,1000));
      nextRound(r,0,round,1000);
    }
  }
  assert.equal(r.phase,'done');
});

test('25 seats can target the farthest gift; collisions and timeouts produce coherent handoffs',()=>{
  const r=makeRoom('sleigh',25);
  r.settings.rounds=5;
  start(r,0,200);
  assert.throws(()=>answer(r,0,{round:1,giftNumber:1},201));
  assert.throws(()=>answer(r,0,{round:1,giftNumber:26},201));
  for(let i=0;i<24;i++) answer(r,i,{round:1,giftNumber:25},201);
  advance(r,r.deadline);
  const winner=r.held.indexOf(24);
  assert.ok(winner>=0 && winner<24);
  assert.equal(r.bidCounts[24],24);
  assert.equal(r.priority[winner],0);
  const missed=(winner+1)%24;
  assert.equal(r.priority[missed],1);
  for(let old=1;old<=2;old++){
    nextRound(r,0,old,old*1000);
    advance(r,r.deadline);
  }
  const previous=[...r.held];
  nextRound(r,0,3,100000);
  answer(r,winner,{round:4,giftNumber:25},100001);
  answer(r,missed,{round:4,giftNumber:25},100001);
  advance(r,r.deadline);
  assert.equal(r.held[missed],24);
  assert.deepEqual(r.previousHeld,previous);
  assert.equal(new Set(r.held).size,25);
  assert.ok(r.held.every((g,i)=>g!==i));
  nextRound(r,0,4,200000);
  advance(r,r.deadline);
  assert.equal(new Set(r.result).size,25);
  assert.ok(r.result.every((g,i)=>g!==i));
});

test('a lone non-bidder cannot end up holding their own gift',()=>{
  const r=makeRoom('sleigh',4);
  start(r,0,0);
  for(let i=0;i<3;i++) answer(r,i,{round:1,giftNumber:1+(i+1)%3},1);
  advance(r,r.deadline);
  assert.equal(new Set(r.held).size,4);
  assert.ok(r.held.every((g,i)=>g!==i));
  assert.equal(r.held.filter((g,i)=>r.players[g].giftNumber===r.answers[i]).length,2);
});

test('hunt fallback swap never lets a collision loser steal the winning gift',()=>{
  for(let trial=0;trial<40;trial++){
    const r=makeRoom('sleigh',4);
    start(r,0,0);
    r.priority=[1,0,0,0];
    // Seats 0 and 3 collide on gift #2 (index 1); seat 1 -> #3 (index 2); seat 2 -> #1 (index 0).
    // Gift #4 (index 3) is unbid, leaving collision loser seat 3 with its own gift before swap.
    answer(r,0,{round:1,giftNumber:2},1);
    answer(r,1,{round:1,giftNumber:3},1);
    answer(r,2,{round:1,giftNumber:1},1);
    answer(r,3,{round:1,giftNumber:2},1);
    assert.equal(r.held[0],1);
    assert.notEqual(r.held[3],1);
    assert.ok(r.held.every((g,i)=>g!==i));
    assert.equal(new Set(r.held).size,4);
    assert.equal(r.priority[0],0);
    assert.equal(r.priority[3],1);
  }
});

test('code and star tasks clean up round state, honor wish priority, and support room reset',()=>{
  const r=makeRoom('code',4);
  assert.throws(()=>setWish(r,0,1));
  setWish(r,0,4);
  setWish(r,1,4);
  setWish(r,2,1);
  start(r,0,1000);
  // Round 1: decode -> seat 0 guesses exact secret, others miss
  assert.equal(r.task,'decode');
  answer(r,0,{round:1,value:r.secret},1001);
  answer(r,1,{round:1,value:r.secret===99?80:99},1001);
  answer(r,2,{round:1,value:10},1001);
  answer(r,3,{round:1,value:10},1001);
  assert.equal(r.phase,'reveal');

  // Round 2: forgery -> seat 0 picks the fake seal
  nextRound(r,0,1,2000);
  assert.equal(r.task,'forgery');
  assert.equal(snapshot(r,0).seals.length,3);
  assert.equal(snapshot(r,0).fake,undefined);
  answer(r,0,{round:2,value:r.fake},2001);
  answer(r,1,{round:2,value:(r.fake+1)%3},2001);
  answer(r,2,{round:2,value:(r.fake+1)%3},2001);
  answer(r,3,{round:2,value:(r.fake+1)%3},2001);
  assert.equal(snapshot(r,0).fake,r.fake);

  // Round 3: repair -> no stale clues, workshops match targets
  nextRound(r,0,2,3000);
  assert.equal(r.task,'repair');
  assert.equal(snapshot(r,0).clue,undefined);
  let assigned=0;
  r.targets.forEach((need,workshop)=>{
    for(let k=0;k<need;k++) answer(r,assigned++,{round:3,value:workshop},3001);
  });
  assert.equal(r.phase,'done');
  // Seat 0 has top score and wished for gift #4 (index 3), so seat 0 wins gift 3!
  assert.equal(r.result[0],3);
  assert.equal(r.wishHits[0],true);
  assert.ok(r.result.every((g,i)=>g!==i));
  assert.equal(new Set(r.result).size,4);

  // Host resets room to star keeping all 4 seats
  assert.throws(()=>resetRoom(r,1,{game:'star'}));
  resetRoom(r,0,{game:'star',seconds:30,rounds:3});
  assert.equal(r.phase,'lobby');
  assert.equal(r.game,'star');
  assert.equal(r.players.length,4);
  assert.equal(r.players[0].wish,undefined);

  // Play star Round 1 (harvest), Round 2 (choir), Round 3 (forecast)
  start(r,0,5000);
  assert.equal(r.task,'harvest');
  for(let i=0;i<4;i++) answer(r,i,{round:1,value:i%3},5001);
  nextRound(r,0,1,6000);
  assert.equal(r.task,'choir');
  for(let i=0;i<4;i++) answer(r,i,{round:2,value:i%3},6001);
  nextRound(r,0,2,7000);
  assert.equal(r.task,'forecast');
  // Seat 0 goes to tree 2 and predicts tree 2; seats 1..3 go to tree 2 and predict tree 0
  answer(r,0,{round:3,value:2*3+2},7001);
  answer(r,1,{round:3,value:2*3+0},7001);
  answer(r,2,{round:3,value:2*3+0},7001);
  answer(r,3,{round:3,value:1*3+0},7001);
  assert.equal(r.phase,'done');
  assert.deepEqual(r.treeCounts,[0,1,3]);
  assert.ok(r.result.every((g,i)=>g!==i));
});
