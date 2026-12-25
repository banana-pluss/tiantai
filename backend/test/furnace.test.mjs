import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { setImmediate as tick } from 'node:timers/promises';
import { furnaceService, qualification } from '../src/furnace.js';
import { checkRoom, runFurnace } from '../src/furnace-room.js';
import { auctionBook } from '../src/furnace-auction.js';
import { freeRoom } from '../src/free-room.js';

const members = [1,2,3].map(userId => ({id:'a'+userId,userId,name:'n'+userId,username:'u'+userId}));
const valid = {id:'lobby',gameType:'lost_furnace',hasPassword:true,furnaceDifficulty:'hard',
  furnaceMode:'challenge',players:members.map(m=>({id:m.userId}))};
const fresh = {schedule:{isOpen:true},dailyRemaining:1,dailyLimit:1,level:100};
test('require positive room and account confirmation',()=>{
  checkRoom(valid,members);
  for (const change of [{furnaceMode:'assist'},{furnaceMode:'practice'},{furnaceMode:undefined},
      {furnaceDifficulty:'easy'},{furnaceAssistMode:true},{hasPassword:false},{players:[]}]) {
    assert.throws(()=>checkRoom({...valid,...change},members));
  }
  assert.equal(qualification(fresh,100).reason,'');
  for (const change of [{dailyRemaining:null},{schedule:{}},{dailyRemaining:0}])
    assert.ok(qualification({...fresh,...change},100).reason);
  assert.ok(qualification(fresh,99).reason);
});

const lot = lotId=>({lotId,itemName:'same name',quantity:1});
const snapshot = id=>({status:'active',currentLot:lot(id),currentBid:null});
test('durable once per lot, never chase, ignore late snapshots',async()=>{
  const bids=[];
  let history;
  const book=auctionBook({members,now:Date.now,save:async rows=>{history=rows;},send:b=>{
    assert.ok(history.find(r=>r.lotId===b.lotId)?.reserved);
    bids.push(b);
  }});
  await Promise.all([book.record('started',snapshot('a')),book.record('started',snapshot('a'))]);
  await book.record('error',{});
  await book.record('started',snapshot('a'));
  await book.record('started',{...snapshot('b'),currentBid:{userId:2,amount:1}});
  await book.record('started',snapshot('b'));
  await book.record('update',snapshot('c'));
  await book.record('closed',{lot:lot('c'),settlement:{sold:true,amount:1,winnerId:1}});
  await book.record('started',snapshot('c'));
  await book.record('finished',{});
  await book.record('started',snapshot('d'));
  assert.deepEqual(bids,[{lotId:'a',amount:1},{lotId:'c',amount:1}]);
  assert.ok(history[2].won);
  const failed=auctionBook({members,now:Date.now,save:async()=>{throw Error('storage')},send:b=>bids.push(b)});
  await assert.rejects(failed.record('started',snapshot('x')));
  assert.equal(bids.length,2);
});

for(const scenario of ['retained','removed','earlyDisconnect','noFollow','lostMember','wrongTeam','free2','free1'])
test('furnace lobby, follow, fights and auction: '+scenario,async t=>{
  const size=scenario==='free1'?1:scenario==='free2'?2:3;
  const bidder=size===3?1:2;
  const owned=members.slice(0,size);
  const party=size===3?undefined:freeRoom({ids:owned.map(m=>m.id),roomName:'周四',password:'thursday',bid:true},'furnace');
  const room={...valid,players:[],furnaceTeams:{red:[]}};
  const sockets=[],route=[],bids=[],saved={};
  const positions={},followState={},doorStatus={};
  const rooms=['R1','R6','R8'].map((id,i)=>{
    const x=100*(i+1);
    return {id,status:'open',points:[[x-10,0],[x+10,0],[x+10,20],[x-10,20]]};
  });
  let password,clock=0,detached=false,leaves=0;
  async function connect(m){
    const s=new EventEmitter();
    sockets.push(s);
    const host=sockets[0];
    s.connected=true;
    s.on('game_leave_room',()=>leaves++);
    s.disconnect=()=>{
      s.connected=false;
      s.emit('disconnect','io client disconnect');
      if(m.userId!==3 || !host.connected || scenario==='earlyDisconnect')return;
      assert.ok(followState[3]);
      assert.ok(followState[2]);
      assert.equal(route.length,0);
      detached=true;
      if(scenario==='removed'){
        room.players.pop();
        room.furnaceTeams.red.pop();
        host.emit('game_player_left',{roomId:room.id,playerId:3});
        host.emit('game_room_updated',{room:structuredClone(room)});
        host.emit('furnace_team_updated',{teams:structuredClone(room.furnaceTeams)});
      }
      if(scenario==='lostMember')sockets[1].disconnect();
      if(scenario==='wrongTeam')host.emit('game_player_left',{roomId:room.id,playerId:2});
    };
    s.on('game_create_room',p=>{
      assert.equal(m.userId,1);
      password=p.roomPassword;
      assert.ok(password);
      assert.equal(p.furnaceMode,'challenge');
      assert.equal(p.difficulty,'hard');
      room.players.push({id:m.userId,isHost:true});
      s.emit('game_room_created',{room:structuredClone(room)});
    });
    s.on('game_join_room',p=>{
      assert.equal(p.roomPassword,password);
      room.players.push({id:m.userId});
      s.emit('game_room_joined',{room:structuredClone(room)});
    });
    s.on('furnace_assign_team',p=>{
      assert.equal(p.team,'red');
      room.furnaceTeams.red.push({userId:p.targetUserId,isCaptain:p.isCaptain});
      host.emit('furnace_team_updated',{teams:structuredClone(room.furnaceTeams)});
    });
    s.on('game_player_ready',p=>host.emit('game_player_ready_changed',{playerId:p.userId,isReady:true}));
    s.on('game_start',()=>{
      for(const x of members)positions[x.userId]={x:0,y:10,roomId:'R0'};
      host.emit('furnace_prepare',{mode:'challenge',mapInstance:{rooms},teams:room.furnaceTeams,playerPositions:positions});
      for(const other of members.slice(size))followState[other.userId]=true;
      host.emit('furnace_follow_state',{followState});
    });
    s.on('furnace_toggle_follow',()=>{
      if(m.userId===3 && scenario==='earlyDisconnect')return s.disconnect();
      if(m.userId===3 && scenario==='noFollow')return;
      followState[m.userId]=true;
      host.emit('furnace_follow_state',{followState});
    });
    s.on('furnace_move',p=>{
      if(!party)assert.ok(detached && !sockets[2].connected && saved.fighterDetached);
      const r=rooms.find((_,i)=>p.x===(i+1)*100);
      if(r)host.emit('furnace_positions',{players:members.slice(0,party?3:2).map(x=>({...p,roomId:r.id,userId:x.userId}))});
    });
    s.on('furnace_start_battle',p=>{
      const key=p.targetRoomId;
      route.push(key);
      assert.equal(m.userId,1);
      host.emit('furnace_battle_started',{roomId:key,team:'red',membersInRoom:scenario==='removed'?[1,2]:[1,2,3]});
      doorStatus[key]=true;
      host.emit('furnace_battle_result',{targetRoomId:key,won:true,doorStatus});
      if(key==='R8')host.emit('furnace_complete',{mode:'challenge',auctionActive:true,
        rewards:[{userId:2,items:[{itemName:'ticket',quantity:150}]}]});
    });
    s.on('furnace_auction_sync',()=>{
      s.emit('furnace_auction_started',snapshot('a'));
      if(size===1)queueMicrotask(()=>s.emit('furnace_auction_finished',{closedLots:[
        {lot:lot('a'),settlement:{sold:true,winnerId:2,amount:1}}]}));
    });
    s.on('furnace_auction_bid',p=>{
      bids.push([m.userId,p.amount]);
      const close=id=>({lot:lot(id),settlement:{sold:true,winnerId:bidder,amount:1}});
      queueMicrotask(()=>{
        if(p.lotId==='a'){
          s.emit('furnace_auction_lot_closed',close('a'));
          s.emit('furnace_auction_started',snapshot('b'));
          s.emit('furnace_auction_started',snapshot('b'));
        }else s.emit('furnace_auction_finished',{closedLots:[close('a'),close('b')]});
      });
    });
    return s;
  }
  const task=runFurnace({members:owned,connect,party,recheck:async()=>assert.equal(owned.length,size),save:async p=>Object.assign(saved,p),
    signal:new AbortController().signal,now:()=>clock,delay:async ms=>{clock+=ms;await tick();}});
  if(party){
    await t.waitFor(()=>assert.equal(party.view().phase,'waiting'));
    assert.equal(password,'thursday');
    assert.equal(route.length,0);
    for(const m of members.slice(size))sockets[0].emit('game_player_joined',{
      roomId:room.id,player:{id:m.userId,username:m.username,isReady:true}});
    const p=party.view();
    party.control('begin-room',{partyId:p.id,rosterVersion:p.revision,confirm:true});
  }
  const failure={earlyDisconnect:/n3 连接断开/,noFollow:/跟随未确认/,lostMember:/n2 连接断开/,wrongTeam:/有人离开队伍/}[scenario];
  if(failure){
    await assert.rejects(task,failure);
    assert.deepEqual(route,[]);
    assert.deepEqual(bids,[]);
    assert.equal(leaves,0);
    return;
  }
  await task;
  assert.equal(leaves,0);
  assert.equal(detached,!party);
  assert.equal(sockets.length,size);
  assert.deepEqual(route,['R1','R6','R8']);
  assert.deepEqual(bids,size===1?[]:[[bidder,1],[bidder,1]]);
  assert.equal(saved.lots[0].bidder,size===1?'仅记录':'n'+bidder);
  assert.equal(saved.lots[0].won,size>1);
  assert.equal(saved.rewards[1].items[0].count,150);
  assert.ok(sockets.every(s=>!s.connected));
  assert.ok(!JSON.stringify(saved).includes(password));
});

test('skip exhausted captain, stop on exhausted shared fighter, persist and isolate runs',async()=>{
  const all=Array.from({length:7},(_,i)=>({id:'a'+i,userId:i+1,token:'private-token',name:'n'+i}));
  const user={id:'owner',enabled:true};
  let saved={owner:{members:all,captain:'a0',revision:'x',teams:[],history:[]}},runs=0;
  const config={storage:{globalDoc:()=>({readDocument:async()=>structuredClone(saved),
    writeDocument:async data=>{saved=structuredClone(data);}})},users:{findById:()=>user},
    networkForOwner:()=>({}),read:async({member:m})=>({...fresh,dailyRemaining:m.id==='a1'||m.id==='a0'&&runs?0:1}),
    room:async({save,members})=>{
      assert.deepEqual(members.map(m=>m.id),['a3','a4','a0']);
      runs++;
      await save({roomId:'r',lots:[{lotId:'test'}]});
    }};
  const service=await furnaceService(config);
  const teams=[1,3,5].map(i=>({name:'team'+i,members:['a'+i,'a'+(i+1)]}));
  assert.equal(service.view(user).fighter,'a0');
  await assert.rejects(service.operate(user,'save',{fighter:'a1',revision:'x',teams}),/兼任固定打手/);
  const v=await service.operate(user,'save',{fighter:'a0',revision:'x',teams});
  await assert.rejects(service.operate(user,'start',{revision:v.revision,bid:true}),/刷新页面/);
  await service.operate(user,'start',{revision:v.revision,bid:true,fighter:v.fighter});
  for(let i=0;i<50 && service.view(user).active;i++) await tick();
  assert.equal(runs,1);
  assert.deepEqual(service.view(user).history.map(h=>h.state),['stopped','done','skipped']);
  await service.stopAll();
  const restarted=await furnaceService(config);
  assert.equal(restarted.view(user).fighter,'a0');
  assert.equal(restarted.view(user).history[1].bidderIndex,0);
  assert.equal(restarted.view(user).history[1].lots[0].lotId,'test');
  assert.ok(!JSON.stringify(restarted.view(user)).includes('private-token'));
  assert.equal(restarted.view({id:'other'}).history.length,0);
  await restarted.stopAll();
});

test('legacy saved groups rotate captains and recheck the same fighter before each room',async t=>{
  const user={id:'owner',enabled:true};
  const roster=Array.from({length:7},(_,i)=>({id:'m'+i,userId:i+10,name:'player'+i}));
  const teams=[1,3,5].map(i=>({name:'team'+i,members:['m'+i,'m'+(i+1)]}));
  const previous={state:'done',ids:['m0','m1','m2'],lots:[{bidder:'player1',price:1,won:true}]};
  let data={owner:{members:roster,captain:'m0',revision:'old',teams,history:[previous]}};
  const calls=[],checks=[];
  const service=await furnaceService({
    storage:{globalDoc:()=>({readDocument:async()=>data,writeDocument:async d=>{data=d;}})},
    users:{findById:()=>user},networkForOwner:()=>({}),
    read:async({member})=>{
      if(member.id==='m0')checks.push(calls.length);
      return member.id==='m4'?{...fresh,dailyRemaining:0}:fresh;
    },
    room:async({members})=>calls.push(members.map(m=>m.id))
  });
  await service.operate(user,'start',{revision:'old',bid:true,fighter:'m0'});
  await t.waitFor(()=>assert.equal(service.view(user).active,false));
  assert.deepEqual(calls,[['m1','m2','m0'],['m5','m6','m0']]);
  assert.deepEqual(checks,[0,1,1,1,2]);
  assert.deepEqual(data.owner.history.map(h=>h.state),['done','skipped','done','done']);
  assert.deepEqual(data.owner.history.at(-1),previous);
  await service.stopAll();
});
