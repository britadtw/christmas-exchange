import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {createInterface} from 'node:readline';

test('25 independent HTTP clients can join, vote and recover their own results', async t=>{
  const server=spawn(process.execPath,['server.mjs'],{cwd:new URL('../',import.meta.url),env:{...process.env,HOST:'127.0.0.1',PORT:'0',ROOM_DB:':memory:'},stdio:['ignore','pipe','inherit']});
  t.after(()=>server.kill());
  const lines=createInterface({input:server.stdout});
  const ready=once(lines,'line');
  const line=await Promise.race([ready,once(server,'exit').then(()=>{throw new Error('test server stopped');})]);
  const base=line[0].match(/http:\/\/localhost:(\d+)/)[1];
  const origin='http://127.0.0.1:'+base;
  const request=async(path,body,token)=>{
    const response=await fetch(origin+path,{method:body?'POST':'GET',headers:{'Content-Type':'application/json',Authorization:'Bearer '+(token||'')},body:body&&JSON.stringify(body)});
    return {status:response.status,data:await response.json()};
  };
  const health=await request('/api/health');
  assert.equal(health.status,200);
  assert.deepEqual(health.data,{ok:true});
  const host=await request('/api/rooms',{game:'sleigh',name:'host',hint:'red'});
  assert.match(host.data.code,/^(?=.*[A-Z])(?=.*[2-9])[A-Z2-9]{6}$/);
  const qr=await fetch(origin+'/qr?link='+encodeURIComponent(origin+'/?room='+host.data.code));
  assert.equal(qr.status,200);
  const path='/api/rooms/'+host.data.code;
  const hostLobby = await request(path,null,host.data.token);
  assert.deepEqual(await request(path+'?door'),{status:200,data:{door:'open'}});
  assert.equal((await request('/api/rooms/ZZZZZ9?door')).status,404);
  assert.equal((await request(path)).status,401);
  const temporary = await request(path+'/join',{name:'temporary',hint:'silver'});
  const temporaryView = await request(path,null,temporary.data.token);
  const removed = await request(path+'/remove',{giftNumber:temporaryView.data.players[1].giftNumber},host.data.token);
  assert.equal(removed.data.players.length,1);
  assert.equal(removed.data.lanOrigin,hostLobby.data.lanOrigin);
  assert.equal((await request(path,null,temporary.data.token)).status,401);
  assert.equal((await request(path+'/recover',{recoveryCode:temporaryView.data.recoveryCode})).status,403);
  const guests=await Promise.all(Array.from({length:24},(_,i)=>request(path+'/join',{name:'guest'+i,hint:'gold'})));
  assert.ok(guests.every(g=>g.status===200));
  assert.equal((await request(path+'/join',{name:'extra',hint:'big'})).status,409);
  assert.deepEqual(await request(path+'?door'),{status:200,data:{door:'full'}});
  const tokens=[host,...guests].map(g=>g.data.token);
  assert.equal((await request(path+'/start',{},tokens[2])).status,403);
  assert.equal((await request(path+'/start',{},tokens[0])).status,200);
  assert.deepEqual(await request(path+'?door'),{status:200,data:{door:'started'}});
  const roster=(await request(path,null,tokens[0])).data.players;
  for(let round=1;round<=3;round++){
    if(round>1) assert.equal((await request(path+'/next',{round:round-1},tokens[0])).status,200);
    const state=(await request(path,null,tokens[0])).data;
    const votes=await Promise.all(tokens.map((token,i)=>{
      const me=roster.findIndex(p=>p.name===(i===0?'host':'guest'+(i-1)));
      const seat=roster.find((_,j)=>j!==me && state.held[j]!==me && state.held[me]!==j);
      return request(path+'/answer',{round,value:0,seatNumber:seat?.giftNumber,giftNumber:roster[(me+1)%roster.length].giftNumber},token);
    }));
    assert.ok(votes.every(r=>r.status===200));
  }
  const final=await Promise.all(tokens.map(token=>request(path,null,token)));
  const restored = await request(path+'/recover',{recoveryCode:final[0].data.recoveryCode});
  assert.equal(restored.status,200);
  assert.equal((await request(path,null,tokens[0])).status,401);
  const reclaimed = await request(path,null,restored.data.token);
  assert.equal(reclaimed.data.me,0);
  assert.deepEqual(reclaimed.data.result,final[0].data.result);
  assert.equal(new Set(final.map(v=>v.data.result[v.data.me])).size,25);
  assert.ok(final.every(v=>v.data.phase==='done' && v.data.me!==v.data.result[v.data.me]));
});
