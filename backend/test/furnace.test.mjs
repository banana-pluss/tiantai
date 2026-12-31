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

function simulateRoom(scenario, members, {persist,signal=new AbortController().signal,
    settlement={auctionActive:true},leave,checkFighter=async()=>{},finish,beforeBossAck,beforeComplete,onSync,create,join,waiting=false,allowIncomplete=false,partyOverride,exitLobby}={}){
  const [leader,member,fighter]=members.map(m=>m.userId);
  const size=scenario==='free1'?1:scenario==='free2'?2:3;
  const owned=members.slice(0,size);
  const party=partyOverride??(scenario.startsWith('free')?freeRoom({ids:owned.map(m=>m.id),roomName:'周四',password:'thursday',bid:true},'furnace'):undefined);
  const bidder=party?member:leader;
  const room={...valid,players:[],furnaceTeams:{red:[]}};
  const sockets=[],route=[],bids=[],saved={},sequence=[];
  const positions={},followState={},doorStatus={};
  const rooms=['R1','R6','R8'].map((id,i)=>{
    const x=100*(i+1);
    return {id,status:'open',points:[[x-10,0],[x+10,0],[x+10,20],[x-10,20]]};
  });
  const leaves=[],fighterExits=[];
  let password,clock=0,detached=false,moves=0,syncs=0;
  async function connect(m){
    const s=new EventEmitter();
    sockets.push(s);
    const host=sockets[0];
    s.connected=true;
    s.on('game_leave_room',p=>{
      assert.equal(s.connected,true);
      assert.deepEqual(p,{roomId:room.id,userId:m.userId});
      if(!party && m.userId===fighter)return exitFighter(p);
      leaves.push(p.userId);
      if(waiting)assert.equal(route.length,0);
      else {
        assert.ok(saved.rewards);
        if(settlement.auctionActive&&!allowIncomplete)assert.ok(saved.lots?.length && saved.lots.every(lot=>lot.settled));
      }
      if(leave)return leave(s,p,host);
      setImmediate(()=>s.emit(m.userId===leader?'game_room_disbanded':'game_left_room',p));
    });
    s.disconnect=()=>{
      s.connected=false;
      s.emit('disconnect','io client disconnect');
    };
    function exitFighter(p){
      sequence.push('exit');
      fighterExits.push(p.userId);
      assert.equal(fighterExits.length,1);
      assert.ok(saved.fighterLeaveRequested);
      assert.ok(followState[fighter]);
      assert.ok(followState[member]);
      assert.equal(route.length,0);
      detached=true;
      if(['noRoomId','noPayload','peer','conflictingId','degraded','countOnly'].includes(scenario)){
        room.furnaceTeams.red.pop();
        if(scenario==='noRoomId')s.emit('game_left_room',{success:true});
        if(scenario==='noPayload')s.emit('game_left_room');
        if(scenario==='peer')sockets[1].emit('game_player_left',{roomId:room.id,playerId:fighter});
        if(scenario==='conflictingId')s.emit('game_left_room',{...p,room:{id:'other'}});
        if(scenario==='degraded')s.emit('game_left_room',{degraded:true});
        return;
      }
      if(['lobbyRoster','badLobby','noReceipt'].includes(scenario))return;
      if(scenario==='originalThree'){
        host.emit('game_player_left',{roomId:room.id,playerId:fighter});
        return;
      }
      if(scenario==='refused')return s.emit('game_error',{message:'战斗中禁止退房'});
      if(scenario==='badAck')return s.emit('game_left_room',{...p,success:false,message:'退出失败'});
      if(scenario==='teamOnly'){
        s.emit('game_left_room',{...p,userId:999});
        s.emit('game_left_room',{...p,roomId:'unrelated'});
        room.furnaceTeams.red.pop();
        return;
      }
      if(scenario==='reversed'){
        room.furnaceTeams.red.pop();
        host.emit('furnace_team_updated',{teams:structuredClone(room.furnaceTeams)});
        return setImmediate(()=>{
          assert.equal(moves,0);
          s.emit('game_left_room',p);
        });
      }
      if(scenario!=='leftOnly')s.emit('game_left_room',p);
      if(scenario==='delayed')s.disconnect();
      if(scenario==='leftOnly')host.emit('game_player_left',{roomId:room.id,playerId:3});
      if(['removed','returns','follows','included'].includes(scenario)){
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
      assert.equal(m.userId,leader);
      password=p.roomPassword;
      assert.ok(password);
      assert.equal(p.furnaceMode,'challenge');
      assert.equal(p.maxPlayers,9);
      room.maxPlayers=p.maxPlayers;
      room.name=p.roomName;
      room.status='waiting';
      assert.equal(p.difficulty,'hard');
      room.players.push({id:m.userId,isHost:true});
      if(create)return create(s,structuredClone(room),party,p);
      s.emit('game_room_created',{room:structuredClone(room)});
    });
    s.on('game_join_room',p=>{
      assert.equal(p.roomPassword,password);
      room.players.push({id:m.userId});
      if(join)return join(s,structuredClone(room),party);
      s.emit('game_room_joined',{room:structuredClone(room)});
    });
    s.on('furnace_assign_team',p=>{
      assert.equal(p.team,'red');
      room.furnaceTeams.red.push({userId:p.targetUserId,isCaptain:p.isCaptain});
      host.emit('furnace_team_updated',{teams:structuredClone(room.furnaceTeams)});
    });
    s.on('game_player_ready',p=>host.emit('game_player_ready_changed',{playerId:p.userId,isReady:true}));
    s.on('game_start',()=>{
      sequence.push('start');
      if(scenario==='resetFollow')for(const id of [member,fighter])followState[id]=false;
      for(const x of members)positions[x.userId]={x:0,y:10,roomId:'R0'};
      host.emit('furnace_prepare',{mode:'challenge',mapInstance:{rooms},teams:structuredClone(room.furnaceTeams),playerPositions:positions});
      for(const other of members.slice(size))followState[other.userId]=true;
      if(scenario!=='staleFollow')host.emit('furnace_follow_state',{followState:{...followState}});
    });
    s.on('furnace_toggle_follow',()=>{
      sequence.push('follow'+m.userId);
      const inMap=sequence.includes('start');
      if(!inMap&&['silentFollow','partialFollow','retryFollow','noMemberFollow'].includes(scenario))return;
      if(inMap&&scenario==='staleFollow')return;
      if(inMap&&scenario==='noMemberFollow'&&m.userId===member)return;
      if(inMap&&scenario==='retryFollow'&&m.userId===member&&sequence.filter(x=>x==='follow'+member).length===2)return;
      if(scenario==='afterStart'&&!sequence.includes('start'))return s.emit('furnace_error',{message:'游戏尚未开始'});
      if(m.userId===3 && scenario==='earlyDisconnect')return s.disconnect();
      if(m.userId===3 && scenario==='noFollow')return;
      followState[m.userId]=true;
      if(scenario==='partialFollow')host.emit('furnace_follow_state',{followState:{[m.userId]:true}});
      else host.emit('furnace_follow_state',{followState:{...followState}});
    });
    s.on('furnace_sync',p=>{
      if(!detached)return;
      assert.equal(p.roomId,room.id);
      syncs++;
      if(scenario==='delayed' && syncs===2){
        assert.equal(moves,0);
        room.furnaceTeams.red.pop();
      }
      host.emit('furnace_sync_state',{gameRoomId:room.id,teams:structuredClone(room.furnaceTeams)});
    });
    s.on('game_get_rooms',p=>{
      assert.deepEqual(p,{userId:leader,forceRefresh:true});
      if(saved.rewards||waiting&&scenario!=='wrongHost'){
        const solo={...room,hostId:leader,currentPlayers:1,players:room.players.slice(0,1)};
        return s.emit('game_rooms_list',{rooms:[exitLobby?exitLobby(solo):solo]});
      }
      if(!detached){
        const listed={...room,hostId:leader,currentPlayers:1,maxPlayers:9};
        if(scenario==='wrongHost')listed.hostId=999;
        return s.emit('game_rooms_list',{rooms:[listed]});
      }
      assert.equal(moves,0);
      assert.equal(m.userId,leader);
      const active={...room,status:'playing',currentPlayers:2,hostId:leader,
        players:room.players.slice(0,2),furnaceTeams:{red:room.furnaceTeams.red.slice(0,2)}};
      if(scenario==='countOnly')delete active.players;
      if(['originalThree','conflict'].includes(scenario)){
        delete active.players;
        active.furnaceTeams=structuredClone(room.furnaceTeams);
        if(scenario==='conflict')active.currentPlayers=3;
        return s.emit('game_rooms_list',{rooms:[active]});
      }
      if(scenario==='badLobby')active.name='another';
      if(['countOnly','lobbyRoster','badLobby'].includes(scenario))s.emit('game_rooms_list',{rooms:[active]});
    });
    s.on('furnace_move',p=>{
      moves++;
      if(scenario==='rejoin')host.emit('game_player_joined',{roomId:room.id,playerId:fighter});
      if(scenario==='changedRed')host.emit('furnace_team_updated',{teams:{red:[{userId:leader,isCaptain:true},{userId:member},{userId:99}]}});
      if(scenario==='returns')host.emit('furnace_team_updated',{teams:{red:[...room.furnaceTeams.red,{userId:3}]}});
      if(!party)assert.ok(detached && !sockets[2].connected && saved.fighterExitConfirmed);
      const r=rooms.find((_,i)=>p.x===(i+1)*100);
      if(r)host.emit('furnace_positions',{players:members.slice(0,party||['follows','originalThree'].includes(scenario)?3:2).map(x=>({...p,roomId:r.id,userId:x.userId}))});
    });
    s.on('furnace_start_battle',p=>{
      const key=p.targetRoomId;
      route.push(key);
      assert.equal(m.userId,leader);
      if(key==='R8')beforeBossAck?.(sockets);
      const ids=party||['included','retained','originalThree'].includes(scenario)?[leader,member,fighter]:[leader,member];
      if(scenario==='stranger')ids.push(99);
      host.emit('furnace_battle_started',{roomId:key,team:'red',membersInRoom:ids});
      doorStatus[key]=true;
      host.emit('furnace_battle_result',{targetRoomId:key,won:true,doorStatus});
      if(key==='R8')beforeComplete?.(sockets);
      if(key==='R8')host.emit('furnace_complete',{mode:'challenge',...settlement,
        rewards:[{userId:2,items:[{itemName:'ticket',quantity:150}]}]});
    });
    s.on('furnace_auction_sync',()=>{
      if(onSync)return onSync(s);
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
        }else {
          const final={closedLots:[close('a'),close('b')]};
          if(finish)finish(s,final);
          else s.emit('furnace_auction_finished',final);
        }
      });
    });
    return s;
  }
  const task=runFurnace({members:owned,connect,party,checkFighter,recheck:async()=>assert.equal(owned.length,size),save:async (p,key)=>{
    Object.assign(saved,p);
    await persist?.(p,key);
  },signal,now:()=>clock,delay:async ms=>{clock+=ms;await tick();}});
  return {task,party,owned,size,bidder,sockets,route,bids,saved,leaves,fighterExits,sequence,
    get password(){return password;},get detached(){return detached;},
    get moves(){return moves;},get syncs(){return syncs;}};
}

for(const scenario of ['retained','removed','delayed','refused','badAck','teamOnly','reversed','leftOnly','returns','follows','included','earlyDisconnect','noFollow','lostMember','wrongTeam','free3','free2','free1'])
test('furnace lobby, follow, fights and auction: '+scenario,async t=>{
  const sim=simulateRoom(scenario,members);
  const {task,party,owned,size,bidder,sockets,route,bids,saved}=sim;
  if(party){
    await t.waitFor(()=>assert.equal(party.view().phase,'waiting'));
    assert.equal(sim.password,'thursday');
    assert.equal(route.length,0);
    for(const m of members.slice(size))sockets[0].emit('game_player_joined',{
      roomId:valid.id,player:{id:m.userId,username:m.username,isReady:true}});
    const p=party.view();
    party.control('begin-room',{partyId:p.id,rosterVersion:p.revision,confirm:true});
  }
  const failure={refused:/打手主动退房.*禁止退房/,badAck:/打手主动退房.*退出失败/,teamOnly:/未收到打手退房确认/,
    earlyDisconnect:/n3 连接断开/,noFollow:/跟随未确认/,lostMember:/n2 连接断开/,wrongTeam:/有人离开队伍/}[scenario];
  if(failure){
    await assert.rejects(task,failure);
    if(scenario==='teamOnly'){
      assert.equal(sim.moves,0);
      assert.ok(sim.syncs>=2);
      assert.ok(saved.fighterLeaveRequested && !saved.fighterExitConfirmed);
    }
    if(scenario==='noFollow'){
      assert.ok(sim.sequence.includes('start'));
      assert.deepEqual(sim.fighterExits,[]);
    }
    assert.deepEqual(route,[]);
    assert.deepEqual(bids,[]);
    assert.deepEqual(sim.leaves,[]);
    return;
  }
  assert.equal((await task).roomClosed,true);
  assert.deepEqual(sim.leaves,party?owned.map(m=>m.userId).reverse():[2,1]);
  assert.equal(sim.detached,!party);
  assert.deepEqual(sim.fighterExits,party?[]:[3]);
  if(!party){
    assert.equal(saved.fighterExitConfirmed,true);
    assert.deepEqual(saved.battleRosters.R8,['retained','included'].includes(scenario)?['n1','n2','n3']:['n1','n2']);
    assert.deepEqual(sim.sequence,['follow2','follow3','start','exit']);
  }
  assert.equal(sockets.length,size);
  assert.deepEqual(route,['R1','R6','R8']);
  assert.deepEqual(bids,size===1?[]:[[bidder,1],[bidder,1]]);
  assert.equal(saved.lots[0].bidder,size===1?'仅记录':'n'+bidder);
  assert.equal(saved.lots[0].won,size>1);
  assert.equal(saved.rewards[1].items[0].count,150);
  assert.ok(sockets.every(s=>!s.connected));
  assert.ok(!JSON.stringify(saved).includes(sim.password));
});

test('confirmed leave with the original formation, two lobby occupants and three battle slots completes',async()=>{
  const quotaChecks=[];
  const sim=simulateRoom('originalThree',members,{checkFighter:async key=>quotaChecks.push(key)});
  await sim.task;
  assert.deepEqual(sim.sequence,['follow2','follow3','start','exit']);
  assert.deepEqual(sim.route,['R1','R6','R8']);
  assert.deepEqual(quotaChecks,[undefined,'R1','R6']);
  assert.equal(sim.saved.fighterExitSource,'原房间离开通知');
  assert.equal(sim.saved.fighterRedStatus,'保留原三人编队');
  assert.match(sim.saved.fighterLobbyStatus,/大厅显示 2\/9 人/);
  assert.deepEqual(sim.saved.battleRosters.R8,['n1','n2','n3']);
  assert.deepEqual(sim.fighterExits,[3]);
  assert.deepEqual(sim.leaves,[2,1]);
});

for(const scenario of ['resetFollow','afterStart','silentFollow','partialFollow'])test('recheck following when game start resets or enables it: '+scenario,async()=>{
  const sim=simulateRoom(scenario,members);
  await sim.task;
  assert.deepEqual(sim.sequence.slice(-4),['start','follow2','follow3','exit']);
  assert.deepEqual(sim.route,['R1','R6','R8']);
  assert.deepEqual(sim.fighterExits,[3]);
});

test('silent waiting lobby and one missing map reply only retry the unconfirmed member',async()=>{
  const sim=simulateRoom('retryFollow',members);
  await sim.task;
  assert.deepEqual(sim.sequence,['follow2','follow3','start','follow2','follow2','follow3','exit']);
});

for(const scenario of ['staleFollow','noMemberFollow'])test('missing follow proof after entry never releases the fighter: '+scenario,async()=>{
  const sim=simulateRoom(scenario,members);
  await assert.rejects(sim.task,/n2 入图后跟随未确认.*未发起战斗.*未让打手退房/);
  assert.deepEqual(sim.sequence,['follow2','follow3','start','follow2','follow2']);
  assert.deepEqual(sim.route,[]);
  assert.deepEqual(sim.fighterExits,[]);
  assert.deepEqual(sim.bids,[]);
});

for(const [scenario,why] of [['rejoin',/重新加入/],['changedRed',/分队发生变化/],['stranger',/参与者未匹配/]])
test('retained formation does not authorize other members or reentry: '+scenario,async()=>{
  const sim=simulateRoom(scenario,members);
  await assert.rejects(sim.task,why);
  assert.deepEqual(sim.route,scenario==='stranger'?['R1']:[]);
  assert.deepEqual(sim.bids,[]);
});

test('free groups reject the saved fighter as host before starting a task',async t=>{
  const user={id:'owner',enabled:true};
  const data={owner:{members,fighter:'a3',revision:'x',teams:[],history:[]}};
  const service=await furnaceService({
    storage:{globalDoc:()=>({readDocument:async()=>data,writeDocument:async()=>assert.fail()})},
    users:{findById:()=>user},networkForOwner:()=>({}),room:assert.fail
  });
  t.after(()=>service.stopAll());
  await assert.rejects(service.operate(user,'open-room',{revision:'x',ids:['a3','a1'],roomName:'free',password:'test'}),/打手不能担任房主/);
  assert.equal(service.view(user).active,false);
});

for(const kind of ['created','joined','changed','updated'])
test('a fighter cannot become host before or during combat: '+kind,async()=>{
  const sim=simulateRoom('removed',members,{
    create(s,room){
      if(kind==='created')room.hostId=3;
      s.emit('game_room_created',{room});
    },
    join(s,room){
      if(kind==='joined'&&room.players.length===3){
        room.players[0].isHost=false;
        room.players[2].isHost=true;
      }
      s.emit('game_room_joined',{room});
    },
    beforeBossAck([s]){
      if(kind==='changed')s.emit('game_host_changed',{roomId:valid.id,newHostId:3});
      if(kind==='updated')s.emit('game_room_updated',{room:{id:valid.id,hostId:3}});
    }
  });
  await assert.rejects(sim.task,/房主/);
  if(kind==='created'||kind==='joined')assert.deepEqual(sim.route,[]);
  assert.deepEqual(sim.bids,[]);
  assert.deepEqual(sim.leaves,[]);
});

for(const scenario of ['removed','free2'])test('the last host waits when another player remains: '+scenario,async t=>{
  const sim=simulateRoom(scenario,members,{exitLobby:solo=>({...solo,currentPlayers:2,players:[...solo.players,{id:3}]})});
  if(sim.party){
    await t.waitFor(()=>assert.equal(sim.party.view().phase,'waiting'));
    sim.sockets[0].emit('game_player_joined',{roomId:valid.id,player:{id:3,username:'guest',isReady:true}});
    const p=sim.party.view();
    sim.party.control('begin-room',{partyId:p.id,rosterVersion:p.revision,confirm:true});
  }
  await assert.rejects(sim.task,/未确认其他成员全部离开/);
  assert.deepEqual(sim.leaves,[2]);
});

test('a host transfer during cleanup blocks the host even after a personal receipt',async()=>{
  const sim=simulateRoom('removed',members,{leave(s,p,host){
    host.emit('game_host_changed',{roomId:p.roomId,newHostId:3});
    s.emit('game_left_room',p);
  }});
  await assert.rejects(sim.task,/房主/);
  assert.deepEqual(sim.leaves,[2]);
});

for(const scenario of ['noRoomId','noPayload','peer','lobbyRoster'])
test('a verified two-person red team can use alternate leave evidence: '+scenario,async()=>{
  const sim=simulateRoom(scenario,members);
  await sim.task;
  assert.deepEqual(sim.fighterExits,[3]);
  assert.deepEqual(sim.route,['R1','R6','R8']);
  assert.equal(sim.saved.fighterRedStatus,'仅队长和队员');
  assert.equal(sim.saved.fighterExitSource,scenario==='peer'?'原房间离开通知':scenario==='lobbyRoster'?'大厅两人名单':'打手退房回执');
});

for(const [scenario,reason] of [
  ['degraded',/game_left_room/],['conflictingId',/未收到打手退房确认/],
  ['countOnly',/未收到打手退房确认/],['badLobby',/未收到打手退房确认/],
  ['noReceipt',/未收到打手退房确认/],['conflict',/大厅未确认/]
])test('incomplete or conflicting exit evidence does not launch combat: '+scenario,async()=>{
  const sim=simulateRoom(scenario,members);
  await assert.rejects(sim.task,reason);
  assert.equal(sim.moves,0);
  assert.deepEqual(sim.fighterExits,[3]);
  assert.deepEqual(sim.bids,[]);
  if(scenario==='countOnly')assert.match(sim.saved.fighterLobbyStatus,/大厅显示 2\/9 人/);
});

for(const mode of ['removed','free3'])test('reject a three-seat lobby before any joins: '+mode,async()=>{
  const sim=simulateRoom(mode,members,{waiting:true,create(s,room){
    s.emit('game_room_created',{room:{...room,maxPlayers:3}});
  },join:()=>assert.fail('joined an undersized room')});
  await assert.rejects(sim.task,/上限为 3 人.*9 人房/);
  assert.equal(sim.saved.requestedCapacity,9);
  assert.equal(sim.saved.roomCapacity,3);
  assert.deepEqual(sim.leaves,[1]);
  assert.equal(sim.saved.roomClosed,true);
  assert.deepEqual(sim.route,[]);
});

for(const scenario of ['removed','wrongHost'])test('missing room capacity requires an exact lobby match: '+scenario,async()=>{
  const sim=simulateRoom(scenario,members,{waiting:scenario==='wrongHost',create(s,room){
    delete room.maxPlayers;
    s.emit('game_room_created',{room});
  }});
  if(scenario==='wrongHost'){
    await assert.rejects(sim.task,/上限未确认/);
    assert.deepEqual(sim.leaves,[]);
    assert.deepEqual(sim.route,[]);
  }else{
    await sim.task;
    assert.equal(sim.saved.roomCapacity,9);
    assert.deepEqual(sim.route,['R1','R6','R8']);
  }
});

test('finish inventory includes a final current lot whose result is missing',async()=>{
  const book=auctionBook({members,now:Date.now,save:async()=>{},send:assert.fail});
  await book.record('finished',{currentLot:lot('b'),closedLots:[{lot:lot('a'),settlement:{sold:false,reason:'no_bid'}}]});
  assert.equal(book.incomplete,true);
  await book.record('closed',{lot:lot('b'),settlement:{sold:false,reason:'no_bid'}});
  assert.equal(book.incomplete,false);
});

test('a final snapshot can add missing personal dividends to a confirmed sale without changing the winner',async()=>{
  let lots;
  const book=auctionBook({members,now:Date.now,save:async rows=>{lots=rows;},send:assert.fail});
  const sale={sold:true,winnerId:2,amount:12};
  const item=settlement=>({lot:lot('a'),settlement});
  await book.record('closed',item({...sale,dividends:{1:2}}));
  await book.record('finished',{closedLots:[item({...sale,winnerId:3,dividends:{2:11}})]});
  assert.equal(lots[0].dividends.length,1);
  await book.record('finished',{closedLots:[item({...sale,dividends:{1:2,3:4}})]});
  assert.deepEqual(lots[0].dividends.map(d=>[d.memberIndex,d.amount]),[[0,2],[2,4]]);
  assert.equal(lots[0].winner,members[1].name);
});

test('persist the auction, confirm each managed exit before the host, distinguish leaving from disbanding',async()=>{
  const events=[];
  const sim=simulateRoom('removed',members,{
    persist:async p=>{
      if(p.lots?.length===2 && p.lots.every(lot=>lot.settled)){
        await tick();
        events.push('saved');
      }
    },
    leave(s,p,host){
      events.push('leave '+p.userId);
      host.emit('furnace_team_updated',{teams:{red:[]}});
      setImmediate(()=>{
        events.push((s.connected?'ack ':'disconnected ')+p.userId);
        s.emit('game_left_room',p);
        s.disconnect();
      });
    }
  });
  assert.equal((await sim.task).roomClosed,false);
  assert.match(sim.saved.roomName,/^天台熔炉-/);
  assert.deepEqual(events,['saved','leave 2','ack 2','leave 1','ack 1']);
  assert.deepEqual(sim.leaves,[2,1]);
});

test('no lots: depart after confirmed settlement and handle closure broadcast on host socket',async()=>{
  const sim=simulateRoom('removed',members,{
    settlement:{auctionActive:false,auctionLots:[]},
    leave(s,p,host){host.emit('game_room_closed',{roomId:p.roomId});}
  });
  assert.equal((await sim.task).roomClosed,true);
  assert.deepEqual(sim.bids,[]);
  assert.deepEqual(sim.leaves,[2]);
});

test('stop while bidding never attempts a leave',async()=>{
  const controller=new AbortController();
  const sim=simulateRoom('removed',members,{signal:controller.signal,finish:()=>controller.abort()});
  await assert.rejects(sim.task,/已停止自动操作/);
  assert.deepEqual(sim.leaves,[]);
});

test('a server disband during final auction persistence needs no further leave requests',async()=>{
  const sim=simulateRoom('removed',members,{finish(s,final){
    s.emit('furnace_auction_finished',final);
    s.emit('game_room_disbanded',{roomId:valid.id});
    s.disconnect();
  }});
  assert.equal((await sim.task).roomClosed,true);
  assert.equal(sim.saved.lots.filter(l=>l.settled).length,2);
  assert.deepEqual(sim.leaves,[]);
});

for(const [label,options,reason] of [
  ['unknown auction',{settlement:{}},/拍卖状态未确认/],
  ['unconfirmed settlement',{settlement:{settlementNeedsReview:true}},/通关结算需核对/],
  ['failed auction',{finish:s=>s.emit('furnace_auction_finished',{success:false})},/拍卖结算未确认/],
  ['closed during auction',{finish:s=>s.emit('game_room_closed',{roomId:valid.id})},/拍卖结算未确认/],
  ['failed auction storage',{persist:async p=>{
    if(p.lots?.length===2 && p.lots.every(lot=>lot.settled))throw Error('save failed');
  }},/save failed/],
])test('no automatic leave for '+label,async()=>{
  const sim=simulateRoom('removed',members,options);
  await assert.rejects(sim.task,reason);
  assert.deepEqual(sim.leaves,[]);
  assert.ok(sim.sockets.every(s=>!s.connected));
});

for(const [label,reply] of [
  ['explicit failure',(s,p)=>s.emit('game_left_room',{...p,success:false})],
  ['failed numeric receipt',(s,p)=>s.emit('game_left_room',{...p,success:0})],
  ['degraded receipt',(s,p)=>s.emit('game_left_room',{...p,degraded:true})],
  ['conflicting receipt',(s,p)=>s.emit('game_left_room',{...p,playerId:3})],
  ['nested player mismatch',(s,p)=>s.emit('game_left_room',{roomId:p.roomId,player:{id:999}})],
  ['disconnect',s=>s.disconnect()],
  ['mismatched replies',(s,p)=>{
    s.emit('game_left_room',{...p,roomId:'other'});
    s.emit('game_left_room',{...p,userId:1});
    s.emit('game_room_disbanded',{roomId:'other'});
    s.emit('game_room_closed',{roomId:p.roomId,success:false});
  }]
])test('unconfirmed member exit blocks host leave: '+label,async()=>{
  const sim=simulateRoom('removed',members,{leave:reply});
  await assert.rejects(sim.task,/n2 退房未确认/);
  assert.deepEqual(sim.leaves,[2]);
  assert.ok(sim.sockets.every(s=>!s.connected));
});

async function runFixedTeams(t,leave,options={}){
  const user={id:'owner',enabled:true};
  const roster=[...members,...[4,5].map(userId=>({id:'a'+userId,userId,name:'n'+userId}))];
  const teams=[1,4].map(i=>({name:'team'+i,members:['a'+i,'a'+(i+1)]}));
  const data={owner:{members:roster,fighter:'a3',revision:'x',teams,history:[]}};
  const rooms=[];
  const service=await furnaceService({
    storage:{globalDoc:()=>({readDocument:async()=>data,writeDocument:async()=>{}})},
    users:{findById:()=>user},networkForOwner:()=>({}),read:options.read??(async()=>fresh),
    room:async({members,save,signal,checkFighter})=>{
      const sim=simulateRoom(rooms.length?'noReceipt':options.scenario??'removed',members,{persist:save,signal,leave,checkFighter,...options});
      rooms.push(sim);
      return sim.task;
    }
  });
  t.after(()=>service.stopAll());
  await service.operate(user,'start',{revision:'x',bid:true,leaveFighter:true,fighter:'a3'});
  await t.waitFor(()=>assert.equal(service.view(user).active,false));
  return {user,service,rooms};
}

test('explicit host refusal is actionable and does not lock a nonexistent room',async t=>{
  const {service,user,rooms}=await runFixedTeams(t,undefined,{create(s,room,party,p){
    s.emit('game_error',{message:'您已经在其他房间，无法创建房间 '+p.roomPassword+' token=private-value'});
  }});
  const [row]=service.view(user).history;
  assert.equal(rooms.length,1);
  assert.equal(row.state,'stopped');
  assert.equal(row.creating,false);
  assert.match(row.stage,/n1.*创建困难挑战密码房.*已经在其他房间.*退出原房间/);
  assert.ok(!row.stage.includes(rooms[0].password)&&!row.stage.includes('private-value'));
  assert.deepEqual(rooms[0].leaves,[]);
});

for(const late of [false,true])test('uncertain creation keeps review, late success='+late,async t=>{
  const {service,user,rooms}=await runFixedTeams(t,undefined,{create(s,room){
    s.emit('game_error',late?{message:'无法创建房间'}:{code:'UNKNOWN'});
    if(late)setImmediate(()=>s.emit('game_room_created',{room}));
  }});
  const [row]=service.view(user).history;
  assert.equal(row.state,'review');
  assert.equal(row.roomId,late?valid.id:undefined);
  assert.deepEqual(rooms[0].leaves,[]);
});

for(const outcome of ['occupied','timeout','changed'])test('only clean up a verified waiting room after a refused join: '+outcome,async t=>{
  const {service,user,rooms}=await runFixedTeams(t,undefined,{waiting:true,
    create(s,room){
      if(outcome==='changed')room.name='another room';
      s.emit('game_room_created',{room});
    },
    join(s){
      if(outcome!=='timeout')s.emit('game_error',{message:'您已在其他房间'});
    }
  });
  const [row]=service.view(user).history;
  assert.equal(row.state,outcome==='occupied'?'stopped':'review');
  assert.equal(row.roomId,valid.id);
  if(outcome!=='timeout')assert.match(row.stage,/n2.*加入熔炉房间.*已在其他房间/);
  assert.deepEqual(rooms[0].leaves,outcome==='occupied'?[1]:[]);
  assert.deepEqual(rooms[0].fighterExits,[]);
  const request={runId:row.id,roomId:row.roomId};
  assert.ok(!JSON.stringify(service.view(user)).includes(rooms[0].password));
  assert.equal(row.hasRoomPassword,outcome!=='occupied');
  if(outcome==='occupied')await assert.rejects(service.operate(user,'room-password',request),/没有可查看/);
  else{
    assert.deepEqual(row.joinedIds,['a1']);
    assert.deepEqual(await service.operate(user,'room-password',request),{roomPassword:rooms[0].password});
    await assert.rejects(service.operate({id:'other'},'room-password',request),/没有可查看/);
    await assert.rejects(service.operate(user,'room-password',{...request,roomId:'other'}),/没有可查看/);
  }
});

for(const remaining of [0,null])test('do not move or bid after fighter exit if quota is '+remaining,async t=>{
  let checks=0;
  const {service,user,rooms}=await runFixedTeams(t,undefined,{read:async({member})=>
    member.id==='a3'&&checks++ ? {...fresh,dailyRemaining:remaining} : fresh});
  const [row]=service.view(user).history;
  assert.equal(rooms.length,1);
  assert.equal(row.state,'review');
  assert.equal(row.fighterExitConfirmed,true);
  assert.equal(row.fighterRemainingOnExit,remaining);
  assert.match(row.stage,/退房后次数/);
  assert.deepEqual(rooms[0].fighterExits,[3]);
  assert.equal(rooms[0].moves,0);
  assert.deepEqual(rooms[0].bids,[]);
});

for(const [n,field,route] of [[3,'fighterRemainingAfterLeft',['R1']],[4,'fighterRemainingAfterRight',['R1','R6']]])
test('original three battle slots stop before the next room on quota loss at read '+n,async t=>{
  let checks=0;
  const {service,user,rooms}=await runFixedTeams(t,undefined,{scenario:'originalThree',read:async({member})=>
    member.id==='a3'&&++checks>=n?{...fresh,dailyRemaining:0}:fresh});
  const [run]=service.view(user).history;
  assert.equal(run.state,'review');
  assert.equal(run.fighterRemainingOnExit,1);
  assert.equal(run[field],0);
  assert.match(run.stage,/次数减少/);
  assert.deepEqual(rooms[0].route,route);
  assert.deepEqual(rooms[0].bids,[]);
});

test('a missing host reply keeps the settlement for review and stops the next fixed team',async t=>{
  const {user,service,rooms}=await runFixedTeams(t,(s,p)=>{
    if(p.userId!==1)s.emit('game_left_room',p);
  });
  const [row]=service.view(user).history;
  assert.equal(rooms.length,1);
  assert.deepEqual(rooms[0].leaves,[2,1]);
  assert.equal(row.state,'review');
  assert.match(row.stage,/n1 退房未确认/);
  assert.equal(row.roomId,valid.id);
  assert.equal(row.lots.filter(l=>l.settled).length,2);
  assert.equal(row.fighterRemainingAfter,1);
  await assert.rejects(service.operate(user,'start',{revision:'x',bid:true,leaveFighter:true,fighter:'a3'}),/请先核对上场房间/);
});

test('team two cannot reuse team one exit confirmation for the shared fighter',async t=>{
  const {user,service,rooms}=await runFixedTeams(t);
  const [second,first]=service.view(user).history;
  assert.equal(first.state,'done');
  assert.match(first.stage,/房间已解散/);
  assert.equal(first.fighterExitConfirmed,true);
  assert.deepEqual(rooms[0].route,['R1','R6','R8']);
  assert.equal(second.state,'review');
  assert.match(second.stage,/未收到打手退房确认/);
  assert.equal(rooms[1].moves,0);
  assert.deepEqual(rooms[1].route,[]);
  assert.deepEqual(rooms[1].bids,[]);
});

test('if the final furnace write fails, only a reviewed archive can unblock the next room',async t=>{
  const user={id:'owner',enabled:true};
  const teams=[{name:'first',members:['a1','a2']}];
  let db={owner:{members,fighter:'a3',revision:'x',teams,history:[]}},offline=false,runs=0;
  const service=await furnaceService({
    users:{findById:()=>user},networkForOwner:()=>({}),read:async()=>fresh,
    storage:{globalDoc:()=>({readDocument:async()=>structuredClone(db),writeDocument:async data=>{
      if(offline)throw Error('disk');
      db=structuredClone(data);
    }})},
    room:async({save})=>{
      runs++;
      await save({creating:true,roomId:'R',lots:[{lotId:'L'}]});
      offline=true;
      return {roomClosed:true};
    }
  });
  t.after(()=>service.stopAll());
  const opts={revision:'x',bid:true,leaveFighter:true,fighter:'a3'};
  await assert.rejects(service.operate(user,'start',{...opts,leaveFighter:undefined}),/主动退房/);
  assert.equal(runs,0);
  await service.operate(user,'start',opts);
  await t.waitFor(()=>assert.equal(service.view(user).active,false));
  const {history,review}=service.view(user);
  assert.ok(review);
  assert.match(history[0].stage,/保存失败/);
  assert.equal(db.owner.history[0].state,'running');
  await assert.rejects(service.operate(user,'start',opts),/核对/);
  offline=false;
  await service.operate(user,'review',{runId:history[0].id});
  assert.equal(db.owner.history[0].state,'archived');
  assert.equal(db.owner.history[0].lots[0].lotId,'L');
  assert.equal(runs,1);
});

test('skip exhausted captain, stop on fighter quota loss, persist and isolate runs',async()=>{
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
  await service.operate(user,'start',{revision:v.revision,bid:true,leaveFighter:true,fighter:v.fighter});
  for(let i=0;i<50 && service.view(user).active;i++) await tick();
  assert.equal(runs,1);
  assert.deepEqual(service.view(user).history.map(h=>h.state),['review','skipped']);
  await service.stopAll();
  const restarted=await furnaceService(config);
  assert.equal(restarted.view(user).fighter,'a0');
  const row=restarted.view(user).history[0];
  assert.equal(row.bidderIndex,0);
  assert.equal(row.lots[0].lotId,'test');
  assert.equal(row.fighterRemainingBefore,1);
  assert.equal(row.fighterRemainingAfter,0);
  assert.match(row.stage,/打手剩余次数减少/);
  assert.ok(!JSON.stringify(restarted.view(user)).includes('private-token'));
  assert.equal(restarted.view({id:'other'}).history.length,0);
  await restarted.stopAll();
});

for (const [label,reward,expected] of [
  ['missing settlement',{confirmed:false},2],
  ['explicitly not rewarded',{confirmed:true,rewarded:false},2],
  ['items despite unchanged quota',{confirmed:true,items:[{name:'炉心余烬',count:25},{name:'深渊票',count:150}]},1],
  ['reward without item list',{confirmed:true,rewarded:true},1]
]) test('fixed fighter settlement: '+label,async t=>{
  const user={id:'owner',enabled:true};
  const roster=Array.from({length:5},(_,i)=>({id:'m'+i,userId:i+10,name:'player'+i}));
  const teams=[1,3].map(i=>({name:'team'+i,members:['m'+i,'m'+(i+1)]}));
  const data={owner:{members:roster,fighter:'m0',revision:'x',teams,history:[]}};
  let rooms=0;
  const service=await furnaceService({
    storage:{globalDoc:()=>({readDocument:async()=>data,writeDocument:async()=>{}})},
    users:{findById:()=>user},networkForOwner:()=>({}),read:async()=>fresh,
    room:async({save})=>{
      rooms++;
      await save({creating:true,rewards:[{rewarded:true},{rewarded:true},{items:[],medals:[],...reward}]});
    }
  });
  await service.operate(user,'start',{revision:'x',bid:true,leaveFighter:true,fighter:'m0'});
  await t.waitFor(()=>assert.equal(service.view(user).active,false));
  assert.equal(rooms,expected);
  const row=service.view(user).history[0];
  assert.equal(row.state,expected===1?'review':'done');
  if(expected===1)assert.match(row.stage,/打手.*奖励/);
  await service.stopAll();
});

for (const [reason,remaining] of [['reduced',[3,2]],['unknown',[3,null]],['delayed',[3,3,2]]])
test('do not start team two after '+reason+' fighter quota',async t=>{
  const user={id:'owner',enabled:true};
  const roster=Array.from({length:5},(_,i)=>({id:'m'+i,userId:i+10,name:'player'+i}));
  const teams=[1,3].map(i=>({name:'team'+i,members:['m'+i,'m'+(i+1)]}));
  const data={owner:{members:roster,fighter:'m0',revision:'x',teams,history:[]}};
  let rooms=0;
  const service=await furnaceService({
    storage:{globalDoc:()=>({readDocument:async()=>data,writeDocument:async()=>{}})},
    users:{findById:()=>user},networkForOwner:()=>({}),
    read:async({member})=>member.id==='m0'?{...fresh,dailyLimit:3,dailyRemaining:remaining.shift()}:fresh,
    room:async({save})=>{rooms++;await save({creating:true});}
  });
  await service.operate(user,'start',{revision:'x',bid:true,leaveFighter:true,fighter:'m0'});
  await t.waitFor(()=>assert.equal(service.view(user).active,false));
  const row=service.view(user).history[0];
  assert.equal(rooms,1);
  assert.equal(row.state,'review');
  assert.match(row.stage,/打手/);
  assert.equal(remaining.length,0);
  await service.stopAll();
});

for(const acknowledged of [false,true])test('cancelling a waiting group needs member exit receipts: '+acknowledged,async t=>{
  const user={id:'owner',enabled:true};
  const config={revision:'x',ids:['a1','a2'],roomName:'free',password:'thursday'};
  const data={owner:{members,fighter:'a3',revision:'x',teams:[],history:[]}};
  const events=[];
  let simulation;
  const service=await furnaceService({
    storage:{globalDoc:()=>({readDocument:async()=>data,writeDocument:async()=>{}})},
    users:{findById:()=>user},networkForOwner:()=>({}),read:async()=>fresh,
    room:async({save,signal,party})=>{
      simulation=simulateRoom('free2',members,{persist:save,signal,waiting:true,partyOverride:party,leave(s,p){
        events.push('leave '+p.userId);
        if(acknowledged)setImmediate(()=>{
          assert.ok(s.connected);
          events.push('ack '+p.userId);
          s.emit('game_left_room',p);
        });
      }});
      return simulation.task;
    }
  });
  t.after(()=>service.stopAll());
  await service.operate(user,'open-room',config);
  await t.waitFor(()=>assert.equal(service.view(user).party?.phase,'waiting'));
  await service.operate(user,'cancel-room',{partyId:service.view(user).party.id});
  await t.waitFor(()=>assert.equal(service.view(user).active,false));
  const state=service.view(user);
  assert.equal(state.review,!acknowledged);
  assert.equal(state.history[0].state,acknowledged?'stopped':'review');
  assert.equal(state.history[0].roomId,valid.id);
  assert.deepEqual(events,acknowledged?['leave 2','ack 2','leave 1','ack 1']:['leave 2']);
  assert.ok(simulation.sockets.every(s=>!s.connected));
  if(!acknowledged)await assert.rejects(service.operate(user,'open-room',config),/请先核对/);
});

for(const cancel of [false,true])test('unconfirmed free group join never releases the host or permits a new room, cancelled='+cancel,async t=>{
  const user={id:'owner',enabled:true};
  const config={revision:'x',ids:['a1','a2'],roomName:'free',password:'thursday'};
  const data={owner:{members,fighter:'a3',revision:'x',teams:[],history:[]}};
  let sim;
  const service=await furnaceService({
    storage:{globalDoc:()=>({readDocument:async()=>data,writeDocument:async()=>{}})},
    users:{findById:()=>user},networkForOwner:()=>({}),read:async()=>fresh,
    room:async({save,signal,party})=>{
      sim=simulateRoom('free2',members,{persist:save,signal,waiting:true,partyOverride:party,join(){
        if(cancel)party.control('cancel-room',{partyId:party.view().id});
      }});
      return sim.task;
    }
  });
  t.after(()=>service.stopAll());
  await service.operate(user,'open-room',config);
  await t.waitFor(()=>assert.equal(service.view(user).active,false));
  assert.deepEqual(sim.leaves,[]);
  const [row]=service.view(user).history;
  assert.equal(row.roomId,valid.id);
  assert.equal(row.state,'review');
  assert.match(row.stage,/入房未确认/);
  await assert.rejects(service.operate(user,'open-room',config),/请先核对/);
});

for(const changedHost of [true,false])test('late creation after cancellation records the exact room and verifies host, changed='+changedHost,async()=>{
  const sim=simulateRoom('free2',members,{waiting:true,create(s,room,party){
    party.control('cancel-room',{partyId:party.view().id});
    if(changedHost)room.players[0].id=99;
    setImmediate(()=>s.emit('game_room_created',{room}));
  }});
  await assert.rejects(sim.task,changedHost?/房主/:/已取消/);
  assert.deepEqual(sim.leaves,changedHost?[]:[1]);
  assert.equal(sim.saved.roomId,valid.id);
  assert.equal(sim.saved.creating,changedHost);
});

test('a delayed member join acknowledgement after cancellation allows ordered cleanup',async()=>{
  const sim=simulateRoom('free2',members,{waiting:true,join(s,room,party){
    party.control('cancel-room',{partyId:party.view().id});
    setImmediate(()=>s.emit('game_room_joined',{room}));
  }});
  await assert.rejects(sim.task,/已取消/);
  assert.deepEqual(sim.leaves,[2,1]);
  assert.equal(sim.saved.managedLeft,true);
});

for(const payload of [{lotId:'a'},{currentLot:lot('a')},{}])
test('free group respects another bid received before host settlement: '+JSON.stringify(payload),async t=>{
  const sim=simulateRoom('free2',members,{
    beforeComplete(sockets){
      sockets[1].emit('furnace_auction_started',snapshot('a'));
      sockets[1].emit('furnace_auction_bid_update',{...payload,currentBid:{userId:3,amount:1}});
    },
    onSync(s){
      s.emit('furnace_auction_started',snapshot('a'));
      setImmediate(()=>s.emit('furnace_auction_finished',{closedLots:[
        {lot:lot('a'),settlement:{sold:true,winnerId:3,amount:1}}
      ]}));
    }
  });
  await t.waitFor(()=>assert.equal(sim.party.view().phase,'waiting'));
  sim.sockets[0].emit('game_player_joined',{roomId:valid.id,player:{id:3,username:'guest',isReady:true}});
  const view=sim.party.view();
  sim.party.control('begin-room',{partyId:view.id,rosterVersion:view.revision,confirm:true});
  await sim.task;
  assert.deepEqual(sim.bids,[]);
  assert.equal(sim.saved.lots[0].status,'他人成交');
  assert.deepEqual(sim.leaves,[2,1]);
});

test('bidder sees a competing bid before the host even receives the boss acknowledgement',async t=>{
  const sim=simulateRoom('free2',members,{
    beforeBossAck(sockets){
      sockets[1].emit('furnace_auction_started',snapshot('a'));
      sockets[1].emit('furnace_auction_bid_update',{lotId:'a',currentBid:{userId:3,amount:1}});
    },
    onSync(s){
      s.emit('furnace_auction_started',snapshot('a'));
      setImmediate(()=>s.emit('furnace_auction_finished',{closedLots:[
        {lot:lot('a'),settlement:{sold:true,winnerId:3,amount:1}}
      ]}));
    }
  });
  await t.waitFor(()=>assert.equal(sim.party.view().phase,'waiting'));
  sim.sockets[0].emit('game_player_joined',{roomId:valid.id,player:{id:3,username:'guest',isReady:true}});
  const view=sim.party.view();
  sim.party.control('begin-room',{partyId:view.id,rosterVersion:view.revision,confirm:true});
  await sim.task;
  assert.deepEqual(sim.bids,[]);
  assert.deepEqual(sim.leaves,[2,1]);
});

test('late settlement after a disband repairs a partial finish without a leave or bid',async()=>{
  const sim=simulateRoom('removed',members,{finish(s,final){
    s.emit('furnace_auction_finished',{closedLots:[final.closedLots[0]]});
    s.emit('game_room_disbanded',{roomId:valid.id});
    setImmediate(()=>{
      s.emit('furnace_auction_started',snapshot('c'));
      s.emit('furnace_auction_lot_closed',final.closedLots[1]);
    });
  }});
  assert.deepEqual(await sim.task,{roomClosed:true});
  assert.ok(sim.saved.lots.every(row=>row.settled));
  assert.equal(sim.bids.length,2);
  assert.deepEqual(sim.leaves,[]);
});

test('late lot detail repairs a partial finish before either role leaves',async()=>{
  const sim=simulateRoom('removed',members,{finish(s,final){
    s.emit('furnace_auction_finished',{closedLots:[final.closedLots[0]]});
    setImmediate(()=>s.emit('furnace_auction_lot_closed',final.closedLots[1]));
  }});
  assert.equal((await sim.task).auctionIncomplete,undefined);
  assert.ok(sim.saved.lots.every(row=>row.settled));
  assert.deepEqual(sim.leaves,[2,1]);
  assert.equal(sim.bids.length,2);
});

test('missing final lot after sync is flagged for review, blocks team two and never re-bids',async t=>{
  const {service,user,rooms}=await runFixedTeams(t,undefined,{allowIncomplete:true,finish(s){
    s.emit('furnace_auction_finished',{closedLots:[{lot:lot('b'),settlement:{}}]});
  }});
  const [row]=service.view(user).history;
  assert.equal(rooms.length,1);
  assert.equal(row.state,'review');
  assert.equal(row.roomClosed,true);
  assert.match(row.stage,/成交明细不全/);
  assert.equal(row.lots[1].status,'结算待核对');
  assert.equal(rooms[0].bids.length,2);
  assert.deepEqual(rooms[0].leaves,[2,1]);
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
  await service.operate(user,'start',{revision:'old',bid:true,leaveFighter:true,fighter:'m0'});
  await t.waitFor(()=>assert.equal(service.view(user).active,false));
  assert.deepEqual(calls,[['m1','m2','m0'],['m5','m6','m0']]);
  assert.deepEqual(checks,[0,1,1,1,2]);
  assert.deepEqual(data.owner.history.map(h=>h.state),['done','skipped','done','done']);
  assert.deepEqual(data.owner.history.at(-1),previous);
  await service.stopAll();
});
