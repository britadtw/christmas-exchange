import {randomInt} from 'node:crypto';
import {trees,workshops} from './public/games.mjs';

const pick = items => items[randomInt(items.length)];
function shuffled(items) {
  const copy = [...items];
  for (let i=copy.length-1;i>0;i--) {
    const j=randomInt(i+1);
    [copy[i],copy[j]]=[copy[j],copy[i]];
  }
  return copy;
}
export function partySettings(form) {
  const settings = {};
  for (const [key,fallback,min,max] of [['capacity',25,4,25],['seconds',75,30,180],['rounds',3,1,18]]) {
    const value = Number(form[key] ?? fallback);
    if (!Number.isInteger(value) || value<min || value>max) throw Object.assign(new Error('請確認房間人數、秒數與回合數'),{status:400});
    settings[key]=value;
  }
  return settings;
}
function routes(room) {
  const gifts=room.held, n=gifts.length, candidates=[];
  function add(label,map) {
    const next=gifts.map((_,i)=>gifts[map(i)]);
    if (room.round===room.settings.rounds && next.some((g,i)=>g===i)) return;
    if (candidates.some(route=>route.next.every((g,i)=>g===next[i]))) return;
    candidates.push({label,next});
  }
  add('鈴鐺迴轉 · 全隊倒序',i=>n-1-i);
  add('麋鹿結伴 · 鄰座兩兩交換',i=>i%2?i-1:Math.min(i+1,n-1));
  for (const step of shuffled(Array.from({length:n-1},(_,i)=>i+1))) {
    const back=n-step;
    add(step<=back?'順風快遞 · 向後傳 '+step+' 席':'逆風快遞 · 向前傳 '+back+' 席',i=>(i-step+n)%n);
  }
  for(let step=1;candidates.length<3 && step<n;step++) add('極光轉運 · 按原禮物號輪送 '+step+' 席',i=>gifts.indexOf((i+step)%n));
  return shuffled(candidates.slice(0,4)).slice(0,3);
}
// Award each requested gift to one bidder, then complete the exchange without
// self-gifts. The only impossible remainder is a single seat with its own gift.
function settleHunt(r) {
  const players=r.players, n=players.length;
  const recipients=Array(n).fill(-1);
  const priority=r.priority ?? Array(n).fill(0);
  const bids=players.map(p=>players.flatMap((_,i)=>r.answers[i]===p.giftNumber?[i]:[]));
  for (const [gift,bidders] of bids.entries()) {
    if (!bidders.length) continue;
    const best=Math.max(...bidders.map(i=>priority[i]));
    recipients[pick(bidders.filter(i=>priority[i]===best))]=gift;
  }
  const seats=shuffled(players.map((_,i)=>i).filter(i=>recipients[i]===-1));
  const spare=shuffled(players.map((_,i)=>i).filter(i=>!recipients.includes(i)));
  seats.forEach((seat,k)=>recipients[seat]=spare[k]);
  for (const seat of seats) {
    if (recipients[seat]!==seat) continue;
    let partners=seats.filter(i=>i!==seat);
    if (!partners.length) {
      const wanted=players.findIndex(p=>p.giftNumber===r.answers[seat]);
      partners=players.map((_,i)=>i).filter(i=>i!==seat && recipients[i]!==wanted);
    }
    const other=pick(partners);
    [recipients[seat],recipients[other]]=[recipients[other],recipients[seat]];
  }
  r.previousHeld=r.held;
  r.held=recipients;
  r.bidCounts=bids.map(list=>list.length);
  r.priority=recipients.map((gift,i)=>r.answers[i]!==undefined && r.answers[i]!==players[gift].giftNumber ? priority[i]+1 : 0);
  const hits=recipients.filter((gift,i)=>r.answers[i]===players[gift].giftNumber).length;
  r.note='這一輪共有 '+hits+' 人成功搶到點名的心願禮物！';
}
const riddles=[
  ['四盞彩燈輪流亮紅、金、綠、白。第十盞是什麼顏色？',['金','紅','白']],
  ['兩隻麋鹿各背三盒禮物，其中一隻卸下一盒。牠們共背著幾盒？',['五盒','四盒','三盒']],
  ['絲帶對折一次，從正中央剪一刀。攤開後有幾段？',['三段','兩段','四段']],
  ['禮物排成一列，你從左數第三、從右數第四。共有幾份？',['六份','七份','五份']],
  ['鈴聲每隔三秒響一次。從第一聲到第四聲經過幾秒？',['九秒','十二秒','六秒']],
  ['紅襪藏在金襪左邊，綠襪又在紅襪左邊。哪隻襪子在中間？',['紅襪','金襪','綠襪']],
  ['聖誕老人有七顆糖，給麋鹿三顆後自己又吃一顆，還剩幾顆？',['三顆','四顆','兩顆']],
  ['壁爐點著五根蠟燭，微風吹熄兩根，當下還亮著幾根？',['三根','兩根','五根']],
  ['圓桌邊每隔一公尺放一張椅子，繞完八公尺一圈共放幾張？',['八張','九張','七張']],
  ['小精靈每兩分鐘包好一盒禮物，包好六盒需要幾分鐘？',['十二分鐘','十分鐘','八分鐘']],
  ['雪橇賽跑中，你追過了第二名的馴鹿，現在你是第幾名？',['第二名','第一名','第三名']],
  ['三雙聖誕手套混在禮物袋裡，總共有幾隻手套？',['六隻','三隻','十二隻']]
];
function openMission(r) {
  r.mission=['hunt','pass','quiz'][(r.round-1)%3];
  if(r.mission!=='quiz') {
    r.quiz=undefined;
    return;
  }
  r.riddleDeck ??= shuffled(riddles);
  if(!r.riddleDeck.length) r.riddleDeck=shuffled(riddles);
  const [prompt,choices]=r.riddleDeck.pop();
  r.quiz={prompt,options:shuffled(choices),solution:choices[0]};
}
export function canTrade(held,a,b) {
  return a!==b && held[a]!==b && held[b]!==a;
}
function settleTrades(r) {
  r.previousHeld=[...r.held];
  const free=new Set(shuffled(r.players.map((_,i)=>i)));
  const isPass=r.mission==='pass';
  if(!isPass) {
    for(const i of free) if(r.quiz.options[r.answers[i]]===r.quiz.solution) free.delete(i);
  }
  let pairs=0;
  for(const i of free) {
    let other;
    if(isPass) other=r.players.findIndex(p=>p.giftNumber===r.answers[i]);
    else other=[...free].find(j=>canTrade(r.held,i,j));
    if(!free.has(other) || !canTrade(r.held,i,other)) continue;
    [r.held[i],r.held[other]]=[r.held[other],r.held[i]];
    free.delete(i);
    free.delete(other);
    pairs++;
  }
  r.note=(isPass?'秘密郵差投遞完成！':'謎底是「'+r.quiz.solution+'」！')+'這輪共有 '+pairs+' 組成功交換禮物，其餘座位保留原禮物。';
}
function settleScoreExchange(r) {
  const n=r.players.length;
  r.order=shuffled(r.players.map((_,i)=>i)).sort((a,b)=>r.scores[b]-r.scores[a]);
  const wishOf=i=>r.players[i]?.wish ?? r.wishes?.[i];
  const hasWishes=r.players.some((_,i)=>wishOf(i)!==undefined);
  if(!hasWishes) {
    r.result=Array(n);
    r.order.forEach((i,k)=>{r.result[i]=r.order[(k+1)%n];});
    r.wishHits=Array(n).fill(false);
    return;
  }
  const recipients=Array(n).fill(-1);
  const claimed=new Set();
  for(const seat of r.order) {
    const wanted=r.players.findIndex(p=>p.giftNumber===wishOf(seat));
    if(wanted>=0 && wanted!==seat && !claimed.has(wanted)) {
      recipients[seat]=wanted;
      claimed.add(wanted);
    }
  }
  const unfilled=r.order.filter(i=>recipients[i]===-1);
  const spare=shuffled(r.order.filter(g=>!claimed.has(g)));
  unfilled.forEach((seat,k)=>{recipients[seat]=spare[k];});
  for(const seat of unfilled) {
    if(recipients[seat]!==seat) continue;
    const pool=unfilled.filter(i=>i!==seat);
    const other=pool.length ? pick(pool) : [...r.order].reverse().find(i=>i!==seat);
    [recipients[seat],recipients[other]]=[recipients[other],recipients[seat]];
  }
  r.result=recipients;
  r.wishHits=recipients.map((gift,i)=>wishOf(i)!==undefined && r.players[gift].giftNumber===wishOf(i));
}
export function openPartyRound(r,now) {
  const n=r.players.length;
  r.scores ??= Array(n).fill(0);
  r.held ??= r.players.map((_,i)=>i);
  r.round++;
  r.phase='playing';
  r.answers={};
  r.clues=undefined;
  r.seals=undefined;
  r.targets=undefined;
  r.treeCounts=undefined;
  r.gains=undefined;
  r.deadline=now+r.settings.seconds*1000;
  if(r.game==='sleigh') {
    if (r.routes) r.routes=routes(r);
    else {r.hunt=true;openMission(r);}
    return;
  }
  r.task=(r.game==='code'?['decode','forgery','repair']:['harvest','choir','forecast'])[(r.round-1)%3];
  if(r.task==='repair' || r.task==='choir') {
    const a=randomInt(1,n-1), b=randomInt(1,n-a);
    r.targets=shuffled([a,b,n-a-b]);
  }
  if(r.task==='decode' || r.task==='forgery') {
    r.usedCodes ??= [];
    if(r.usedCodes.length>=80) r.usedCodes=[];
    do {r.secret=randomInt(10,100);} while(r.usedCodes.includes(r.secret));
    r.usedCodes.push(r.secret);
    const a=Math.floor(r.secret/10), b=r.secret%10;
    const clues=shuffled(['十位數是 '+a,'個位數是 '+b,'兩個數字相加是 '+(a+b),'十位數減個位數等於 '+(a-b)]);
    r.clues=r.players.map((_,i)=>clues[i%clues.length]);
    if(r.task==='forgery') {
      const numbers=[a,b,a+b];
      r.fake=randomInt(3);
      if(r.fake===0) numbers[0]=a===9?8:a+1;
      else if(r.fake===1) numbers[1]=(b+1)%10;
      else numbers[2]=a+b>=18?a+b-1:a+b+1;
      r.seals=['十位數是 ','個位數是 ','兩位數字相加是 '].map((label,i)=>label+numbers[i]);
    }
  }
  if(r.game==='star') r.stars=shuffled([n+randomInt(3),2*n+randomInt(3),3*n+randomInt(3)]);
}
export function settleParty(r) {
  const votes=Object.values(r.answers);
  const tally=[0,1,2].map(i=>votes.filter(v=>(r.task==='forecast'?Math.floor(v/3):v)===i).length);
  if(r.game==='star' || r.task==='repair') r.treeCounts=tally;
  if(r.mission==='pass' || r.mission==='quiz') settleTrades(r);
  else if(r.hunt) settleHunt(r);
  else if(r.game==='sleigh') {
    const winners=r.routes.filter((_,i)=>tally[i]===Math.max(...tally));
    const winner=pick(winners);
    r.held=winner.next;
    r.note=r.routes.map((v,i)=>v.label+' '+tally[i]+' 票').join(' ／ ')+'。'+(winners.length>1?'平票抽出':'車隊採用')+'「'+winner.label+'」。';
  } else {
    r.gains=r.players.map((_,i)=>{
      const v=r.answers[i];
      if(v===undefined) return 0;
      if(r.task==='forgery') return v===r.fake?10:0;
      if(r.task==='repair') return (tally[v]===r.targets[v]?6:0)+(tally.every((x,i)=>x===r.targets[i])?4:0);
      if(r.task==='choir') return [8,3][Math.abs(tally[v]-r.targets[v])] ?? 0;
      if(r.task==='forecast') {
        const landed=Math.floor(v/3), predicted=v%3;
        return Math.floor(r.stars[landed]/tally[landed])+(tally[predicted]===Math.max(...tally)?5:0);
      }
      return r.game==='code'?Math.max(0,10-Math.abs(r.secret-v)):Math.floor(r.stars[v]/tally[v]);
    });
    r.gains.forEach((v,i)=>r.scores[i]+=v);
    r.note=r.game==='code'?'貨艙開鎖！本輪密碼是 '+r.secret+'。':trees.map((t,i)=>t+' '+tally[i]+' 人（每人 '+(tally[i]?Math.floor(r.stars[i]/tally[i]):0)+' 顆星）').join(' ／ ');
  }
  if(r.task==='forgery') r.note='識破謊言！假封條是「'+r.seals[r.fake]+'」，真正的貨艙密碼是 '+r.secret+'。';
  if(r.task==='repair' || r.task==='choir') {
    const names=r.task==='repair'?workshops:trees;
    const perfect=tally.every((x,i)=>x===r.targets[i]);
    r.note=(perfect && r.task==='repair'?'🎉 三站人數完美命中！':'')+names.map((name,i)=>name+' 實到 '+tally[i]+'／需 '+r.targets[i]+' 人').join(' · ');
  }
  if(r.task==='forecast') {
    const hot=trees.filter((_,i)=>tally[i]===Math.max(...tally) && tally[i]>0);
    r.note+='。最熱門：'+(hot.length?hot.join('、')+'！':'無人到場。');
  }
  if(r.round<r.settings.rounds){r.phase='reveal';return;}
  if(r.game==='sleigh') r.result=r.held;
  else settleScoreExchange(r);
  r.phase='done';
}
