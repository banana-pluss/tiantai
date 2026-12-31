import {test} from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {furnaceService} from '../src/furnace.js';
import {priorRooms} from '../src/furnace-history.js';

const user={id:'owner',enabled:true};
const run={id:'event',roomId:'room1',team:'group',state:'done',bidderIndex:0,ids:['u1','u2','u3']};
const roster=[1,2,3,4].map(userId=>({id:'u'+userId,userId,name:'player'+userId,token:'private-token'}));
const room={id:'room1',hostId:2,currentPlayers:1,gameType:'lost_furnace',hasPassword:true,
  status:'waiting',furnaceMode:'challenge',name:'天台熔炉-123456'};
const check={revision:'v'};
const leave={...check,confirm:true,memberId:'u2',roomId:room.id,runId:run.id};

async function fixture(t,{history=[run],fighter='u3',roomKeys,members=roster,allowFighterExit=false}={}){
  const state={revision:'v',history,teams:[],members,fighter};
  let data=structuredClone({owner:{...state,roomKeys},other:{...state,history:[{...run,id:'other',roomId:'otherRoom'}]}});
  const recordings={connections:[],leaves:[],reads:[],disconnected:[],list:[room],reply:'game_room_disbanded'};
  function socketFactory(){
    const s=new EventEmitter();
    s.connected=true;
    let identity;
    s.on('authenticate',({userId})=>{
      identity=userId;
      recordings.connections.push(identity);
      if(!allowFighterExit)assert.notEqual(userId,3,'must never connect the fighter');
      s.emit('authenticated',{success:true,userId:recordings.mismatch?222:userId});
    });
    s.on('game_get_rooms',p=>{
      assert.deepEqual(p,{forceRefresh:true,userId:identity});
      recordings.reads.push(identity);
      s.emit('game_rooms_list',{rooms:structuredClone(recordings.list)});
    });
    s.on('game_rejoin_room',p=>{
      assert.equal(identity,p.userId);
      assert.ok(recordings.onRejoin,'a normal scan must not reconnect');
      recordings.onRejoin(s,p);
    });
    s.on('game_leave_room',p=>{
      recordings.leaves.push(p);
      assert.equal(p.userId,identity);
      if(recordings.onLeave)return recordings.onLeave(s,p);
      if(recordings.reply==='game_left_room')recordings.list=[];
      s.emit(recordings.reply,{...p,success:!recordings.reject});
    });
    s.on('game_leave_all_rooms',()=>assert.fail('global leave is forbidden'));
    s.on('game_join_room',()=>assert.fail('must not join'));
    s.on('game_create_room',()=>assert.fail('must not create'));
    s.disconnect=()=>{recordings.disconnected.push(identity);s.connected=false;s.emit('disconnect');};
    queueMicrotask(()=>s.emit('connect'));
    return s;
  }
  const service=await furnaceService({apiBase:'https://local.invalid',socketFactory,
    networkForOwner:()=>({}),users:{findById:id=>id===user.id?user:null},
    storage:{globalDoc:()=>({readDocument:async()=>structuredClone(data),writeDocument:async next=>{data=structuredClone(next);}})}
  });
  t.after(()=>service.stopAll());
  const scan=()=>service.operate(user,'check-rooms',check);
  const cleanup=(data=leave)=>service.operate(user,'leave-old-room',data);
  return {service,recordings,scan,cleanup};
}

test('restart keeps interrupted room under review, scans with one observer, and only exits the verified current host',async t=>{
  const {service,recordings,scan,cleanup}=await fixture(t,{history:[{...run,state:'running'}]});
  assert.equal(service.view(user).review,true);
  assert.deepEqual(recordings.connections,[]);
  recordings.list.push({...room,id:'otherRoom'},{...room,id:'same-name'});
  const view=await scan();
  assert.equal(view.roomCheck.rooms.length,1);
  assert.equal(view.roomCheck.rooms[0].memberId,'u2');
  assert.ok(!JSON.stringify(view).includes('private-token'));
  assert.deepEqual(recordings.reads,[1]);
  assert.deepEqual(recordings.leaves,[]);
  const after=await cleanup();
  assert.deepEqual(recordings.reads,[1,2]);
  assert.deepEqual(recordings.leaves,[{roomId:room.id,userId:2}]);
  assert.deepEqual(recordings.disconnected,[1,2]);
  assert.equal(after.review,true);
  assert.equal(after.history[0].roomClosed,true);
  assert.match(after.history[0].cleanup.message,/解散/);
  assert.deepEqual(after.roomCheck.rooms,[]);
  await assert.rejects(cleanup(),/先核对/);
});

test('a personal receipt without a closure event triggers an independent lobby refresh',async t=>{
  const {scan,cleanup,recordings}=await fixture(t);
  await scan();
  recordings.reply='game_left_room';
  const after=await cleanup();
  assert.deepEqual(recordings.reads,[1,2,2]);
  assert.equal(after.history[0].roomClosed,undefined);
  assert.match(after.history[0].cleanup.message,/大厅已无/);
});

test('review reports the matching lobby without equating an absent room or one occupant with a confirmed exit',async t=>{
  const {scan,recordings}=await fixture(t,{history:[{...run,state:'review',roomName:room.name}]});
  recordings.list=[{...room,status:'playing'}];
  const view=await scan();
  assert.match(view.roomCheck.reviewRoom.message,/游戏中.*1 人.*房主 player2/);
  assert.equal(view.roomCheck.rooms.length,0);
  assert.equal(view.review,true);
  recordings.list=[{...room,id:'other'}];
  assert.match((await scan()).roomCheck.reviewRoom.message,/未显示原房间/);
  recordings.list=[{...room,name:'another room'}];
  assert.match((await scan()).roomCheck.reviewRoom.message,/身份或人数未确认/);
  assert.deepEqual(recordings.leaves,[]);
});

test('require a matching scoped scan, confirmation and revision',async t=>{
  const {scan,cleanup,recordings}=await fixture(t);
  await assert.rejects(cleanup(),/先核对/);
  for(const change of [{confirm:false},{revision:'old'},{memberId:'u1'},{memberId:'u3'},{runId:'other'},{roomId:'otherRoom'}]){
    await scan();
    await assert.rejects(cleanup({...leave,...change}),/核对|变化/);
  }
  assert.deepEqual(recordings.leaves,[]);
});

test('a changed lobby, third-party owner, fighter or multiplayer room blocks cleanup on the second read',async t=>{
  const {scan,cleanup,recordings}=await fixture(t);
  for(const change of [{id:'otherRoom'},{hostId:3},{hostId:1},{hostId:4},{hostId:999},{currentPlayers:2},
     {currentPlayers:undefined},{status:'playing'},{hasPassword:false},{gameType:'raid'},
     {furnacePractice:true},{furnaceMode:'assist'},{currentSpectators:1}]){
    recordings.list=[room];
    await scan();
    recordings.list=[{...room,...change}];
    await assert.rejects(cleanup(),/状态已变化/);
    const blocked=await scan();
    if(![1,3].includes(change.hostId))assert.equal(blocked.roomCheck.rooms.length,0);
  }
  assert.deepEqual(recordings.leaves,[]);
  assert.deepEqual(recordings.disconnected,recordings.connections);
});

test('the socket must authenticate as the selected role and an explicit rejection never records a successful exit',async t=>{
  const {service,scan,cleanup,recordings}=await fixture(t);
  await scan();
  recordings.mismatch=true;
  await assert.rejects(cleanup(),/角色与原成员不符/);
  assert.deepEqual(recordings.leaves,[]);
  recordings.mismatch=false;
  recordings.reject=true;
  recordings.reply='game_left_room';
  await scan();
  await assert.rejects(cleanup(),/退房未确认/);
  assert.equal(service.view(user).history[0].cleanup,undefined);
  assert.deepEqual(recordings.disconnected,recordings.connections);
});

test('free groups require the original room name and a managed participant; current and historical fighters are excluded',async t=>{
  const free={...run,roomName:room.name,bidderIndex:1,ids:['u1','u2']};
  const {scan,recordings}=await fixture(t,{history:[free]});
  assert.equal((await scan()).roomCheck.rooms.length,1);
  recordings.list=[{...room,name:'other'}];
  assert.equal((await scan()).roomCheck.rooms.length,0);
  const old={...run,roomId:'room2',id:'old',ids:['u1','u4','u2']};
  const records=priorRooms({members:roster,fighter:'u3',history:[{...free,ids:['u2','u3']},old]});
  assert.deepEqual(records.map(r=>r.run.id),['old']);
  assert.deepEqual(records[0].hosts.map(m=>m.id),['u1','u4']);
});

test('a recycled fixed room number or changed name after scanning cannot authorize an exit',async t=>{
  const {scan,cleanup,recordings}=await fixture(t,{history:[{...run,roomName:room.name}]});
  recordings.list=[{...room,name:'天台熔炉-987654'}];
  assert.equal((await scan()).roomCheck.rooms.length,0);
  recordings.list=[room];
  assert.equal((await scan()).roomCheck.rooms.length,1);
  recordings.list=[{...room,name:'天台熔炉-987654'}];
  await assert.rejects(cleanup(),/状态已变化/);
  assert.deepEqual(recordings.leaves,[]);
});

test('legacy fixed rooms require unchanged generated names on both reads and unambiguous IDs',async t=>{
  const {scan,cleanup,recordings}=await fixture(t);
  for(const entry of [{name:'unrelated'},{name:undefined},{difficulty:'easy'},{practice:true},{assistMode:true}]){
    recordings.list=[{...room,...entry}];
    assert.equal((await scan()).roomCheck.rooms.length,0);
  }
  recordings.list=[room,room];
  assert.equal((await scan()).roomCheck.rooms.length,0);
  recordings.list=[room];
  assert.equal((await scan()).roomCheck.rooms.length,1);
  recordings.list=[{...room,name:'天台熔炉-987654'}];
  await assert.rejects(cleanup(),/状态已变化/);
  assert.deepEqual(recordings.leaves,[]);
});

test('numeric lobby IDs can be matched to stored strings with a second independent check',async t=>{
  const {scan,cleanup,recordings}=await fixture(t,{history:[{...run,roomId:'12345',roomName:room.name}]});
  recordings.list=[{...room,id:12345}];
  assert.equal((await scan()).roomCheck.rooms.length,1);
  await cleanup({...leave,roomId:'12345'});
  assert.deepEqual(recordings.leaves,[{roomId:'12345',userId:2}]);
});

test('list blocked, missing and unlinked rooms separately with scoped account names and specific reasons',async t=>{
  const members=roster.map(m=>({...m,username:'login'+m.userId}));
  const history=[run,{...run,id:'absent',roomId:'gone'},{...run,id:'second',roomId:'busy'}];
  const {scan,recordings}=await fixture(t,{history,members});
  recordings.list=[{...room,status:'playing',maxPlayers:9},
    {...room,id:'busy',maxPlayers:3,currentPlayers:2,players:[{id:2},{userId:1,token:'private'}],currentSpectators:1},
    {...room,id:'unlinked'},{...room,id:'foreign',hostId:987}];
  const {roomCheck:c}=await scan();
  assert.equal(c.rooms.length,0);
  assert.equal(c.blocked,2);
  const [playing,busy]=c.blockedRooms;
  assert.deepEqual([playing.host,playing.status,playing.currentPlayers,playing.maxPlayers],
    ['player2（login2）','游戏中',1,9]);
  assert.match(playing.reasons.join(),/游戏已开始/);
  assert.match(playing.rosterSource,/推断/);
  assert.deepEqual(busy.players,['player2（login2）','player1（login1）']);
  assert.match(busy.reasons.join(),/1 人观战/);
  assert.equal(busy.memberId,undefined);
  assert.deepEqual(c.missing.map(d=>d.roomId),['gone']);
  assert.deepEqual(c.unmatched.map(d=>d.roomId),['unlinked']);
  assert.equal(c.unmatched[0].memberId,undefined);
  assert.ok(!JSON.stringify(c).includes('private'));
  assert.deepEqual(recordings.leaves,[]);
});

test('explain all blocking conditions without authorizing an exit or inventing a roster',async t=>{
  const {scan,recordings}=await fixture(t);
  for(const [change,reason] of [[{hostId:3,currentPlayers:2},/打手/],[{hostId:4},/原托管队伍/],[{hostId:999},/托管名单/],
    [{hostId:null},/房主 ID/],[{players:[{id:1}]},/名单与房主/],[{currentPlayers:undefined},/人数/],
    [{status:'unknown'},/状态未确认/],[{hasPassword:false},/密码保护/],[{name:'other'},/房名/],
    [{difficulty:'easy'},/难度/],[{gameType:'raid'},/失落熔炉/],[{furnaceAssistMode:true},/挑战模式/]]){
    recordings.list=[{...room,...change}];
    const [row]=(await scan()).roomCheck.blockedRooms;
    assert.match(row.reasons.join(),reason);
    assert.equal(row.memberId,undefined);
  }
  recordings.list=[room,room];
  assert.match((await scan()).roomCheck.blockedRooms[0].reasons.join(),/重复/);
  recordings.list=[{...room,currentPlayers:2}];
  assert.deepEqual((await scan()).roomCheck.blockedRooms[0].players,[]);
});

test('an old solo game needs a separate loss confirmation and a fresh check of the exact game',async t=>{
  const {scan,cleanup,recordings,service}=await fixture(t);
  const playing={...room,status:'playing'};
  const abandon=(data={})=>service.operate(user,'abandon-old-room',{...leave,acceptLoss:true,...data});
  recordings.list=[playing];
  await scan();
  await assert.rejects(cleanup(),/先核对/);
  await scan();
  await assert.rejects(abandon({acceptLoss:false}),/判负/);
  await scan();
  await assert.rejects(abandon({memberId:'u3'}),/核对/);
  for(const change of [{status:'waiting'},{hostId:1},{currentPlayers:2},{players:[{id:1}]},{currentSpectators:1}]){
    recordings.list=[playing];
    await scan();
    recordings.list=[{...playing,...change}];
    await assert.rejects(abandon(),/状态已变化/);
  }
  assert.deepEqual(recordings.leaves,[]);
  recordings.list=[playing];
  await scan();
  const after=await abandon();
  assert.equal(after.roomCheck.blocked,0);
  assert.equal(after.history[0].roomClosed,true);
  assert.deepEqual(recordings.leaves,[{roomId:room.id,userId:2}]);
});

test('old solo fighter host can leave only the recorded room after explicit confirmation and repeat check',async t=>{
  const {scan,service,recordings}=await fixture(t,{allowFighterExit:true,fighter:'u4'});
  const solo={...room,status:'playing',hostId:3,maxPlayers:3};
  const confirm={...leave,memberId:'u3',acceptLoss:true,confirmFighterHost:true,exitIds:['u3']};
  const abandon=(input={})=>service.operate(user,'abandon-old-room',{...confirm,...input});
  recordings.list=[solo];
  const [row]=(await scan()).roomCheck.blockedRooms;
  assert.equal(row.fighterHost,true);
  assert.equal(row.canAbandon,true);
  assert.deepEqual(recordings.connections,[1]);
  await assert.rejects(abandon({confirmFighterHost:false}),/单独确认/);
  await scan();
  await assert.rejects(abandon({acceptLoss:false}),/判负/);
  await scan();
  recordings.list=[{...solo,currentPlayers:2,players:[{id:1},{id:3}]}];
  await assert.rejects(abandon(),/状态已变化/);
  assert.deepEqual(recordings.leaves,[]);
  recordings.list=[solo];
  await scan();
  const after=await abandon();
  assert.equal(after.history[0].roomClosed,true);
  assert.deepEqual(recordings.leaves,[{roomId:room.id,userId:3}]);
});

test('generated password survives a restart for its owner only and is removed after cleanup',async t=>{
  const roomKeys={event:{roomId:room.id,password:'generated-key'}};
  const {service,scan,cleanup}=await fixture(t,{roomKeys});
  const request={runId:run.id,roomId:room.id};
  assert.equal((await scan()).history[0].hasRoomPassword,true);
  assert.ok(!JSON.stringify(service.view(user)).includes('generated-key'));
  assert.deepEqual(await service.operate(user,'room-password',request),{roomPassword:'generated-key'});
  await cleanup();
  await assert.rejects(service.operate(user,'room-password',request),/没有可查看/);
});

for(const status of ['waiting','playing'])test('exact original roster exits fighter, member, host in order: '+status,async t=>{
  const {scan,service,recordings}=await fixture(t,{allowFighterExit:true});
  const full={...room,status,currentPlayers:3,hostId:1,players:[{id:1,isHost:true},{userId:3},{id:2}]};
  recordings.list=[full];
  const action=status==='waiting'?'leave-old-room':'abandon-old-room';
  const request={...leave,memberId:'u1',acceptLoss:true,exitIds:['u3','u2','u1']};
  const {roomCheck:c}=await scan();
  const row=(status==='waiting'?c.rooms:c.blockedRooms)[0];
  assert.deepEqual(row.exitOrder.map(p=>p.id),request.exitIds);
  assert.deepEqual(recordings.connections,[1]);
  await assert.rejects(service.operate(user,action,{...request,exitIds:['u2','u1']}),/所有退房成员/);
  if(status==='playing'){
    await scan();
    await assert.rejects(service.operate(user,action,{...request,acceptLoss:false}),/判负/);
  }
  assert.deepEqual(recordings.leaves,[]);
  await scan();
  recordings.onLeave=(s,p)=>{
    if(p.userId===1){
      assert.equal(full.currentPlayers,1);
      return s.emit('game_room_disbanded',p);
    }
    full.players=full.players.filter(x=>(x.id??x.userId)!==p.userId);
    full.currentPlayers--;
    s.emit('game_left_room',p);
  };
  const after=await service.operate(user,action,request);
  assert.deepEqual(recordings.reads.slice(-3),[3,2,1]);
  assert.deepEqual(recordings.leaves.map(e=>e.userId),[3,2,1]);
  assert.equal(after.history[0].roomClosed,true);
  assert.equal(after.roomCheck.blocked,0);
  assert.deepEqual(recordings.connections,recordings.disconnected);
});

test('host can verify an unlisted roster in an exact waiting room before separate ordered cleanup',async t=>{
  const {scan,service,recordings,cleanup}=await fixture(t,{allowFighterExit:true});
  const live={...room,hostId:1,currentPlayers:3,maxPlayers:9};
  const players=[{id:1,isHost:true},{id:2},{id:3}];
  recordings.list=[live];
  const input={...leave,memberId:'u1'};
  const checkRoster=()=>service.operate(user,'check-room-roster',input);
  const {roomCheck:c}=await scan();
  assert.equal(c.blockedRooms[0].rosterHostId,'u1');
  assert.equal(c.blockedRooms[0].exitOrder,undefined);
  await assert.rejects(cleanup(input),/请先核对/);
  await scan();
  let reads=0;
  recordings.onRejoin=(s,p)=>{
    assert.deepEqual(p,{roomId:room.id,userId:1});
    reads++;
    s.emit('game_room_joined',{room:{...live,players:structuredClone(players)}});
  };
  const verified=await checkRoster();
  const [row]=verified.roomCheck.rooms;
  assert.equal(reads,1);
  assert.deepEqual(recordings.leaves,[]);
  assert.equal(row.hostVerified,true);
  assert.match(row.rosterSource,/原房主复核/);
  assert.deepEqual(row.exitOrder.map(m=>m.id),['u3','u2','u1']);
  recordings.onLeave=(s,p)=>{
    assert.equal(players.pop().id,p.userId);
    live.currentPlayers--;
    s.emit(players.length?'game_left_room':'game_room_disbanded',p);
  };
  const after=await cleanup({...input,exitIds:['u3','u2','u1']});
  assert.equal(after.history[0].roomClosed,true);
  assert.deepEqual(recordings.leaves.map(p=>p.userId),[3,2,1]);
  assert.ok(reads>=3);
});

test('host roster sync fails closed on changed room, rejected reply, mismatch or non-managed player',async t=>{
  const {scan,service,recordings}=await fixture(t);
  const live={...room,currentPlayers:2};
  recordings.list=[live];
  const checkRoster=(options={})=>service.operate(user,'check-room-roster',{...leave,...options});
  await scan();
  await assert.rejects(checkRoster({confirm:false}),/先核对/);
  for(const change of [{id:'different'},{status:'playing'},{name:'wrong'},{hostId:4},{players:[{id:2}]}]){
    await scan();
    recordings.onRejoin=s=>s.emit('game_room_updated',{room:{...live,players:[{id:1},{id:2}],...change}});
    await assert.rejects(checkRoster(),/未取得/);
  }
  await scan();
  recordings.onRejoin=s=>s.emit('game_error',{message:'denied'});
  await assert.rejects(checkRoster(),/未取得/);
  await scan();
  recordings.onRejoin=s=>s.emit('game_room_updated',{room:{...live,players:[{id:2},{id:77}]}});
  assert.equal((await checkRoster()).roomCheck.rooms.length,0);
  await scan();
  live.status='playing';
  recordings.onRejoin=()=>assert.fail('cannot reconnect a playing room');
  await assert.rejects(checkRoster(),/已变化/);
  assert.deepEqual(recordings.leaves,[]);
});

test('unrecognized, absent, duplicate or conflicting lobby members prevent multi-exit',async t=>{
  const {scan,recordings}=await fixture(t);
  for(const players of [undefined,[{id:2}],[{id:2},{id:4}],[{id:2},{id:2}],
      [{id:2},{id:1,isHost:true}],[{id:2},{id:1,userId:9}]]){
    recordings.list=[{...room,currentPlayers:2,players}];
    const {roomCheck:c}=await scan();
    assert.equal(c.rooms.length,0);
    assert.equal(c.blockedRooms[0].exitOrder,undefined);
  }
  assert.deepEqual(recordings.leaves,[]);
});

for(const scenario of ['rosterChanged','guestJoined','denied','hostChanged','closed'])
test('no host exit after failed or changed member cleanup: '+scenario,async t=>{
  const {scan,cleanup,recordings}=await fixture(t);
  const full={...room,currentPlayers:2,players:[{id:1},{id:2}]};
  recordings.list=[full];
  await scan();
  if(scenario==='rosterChanged')full.players[0].id=3;
  recordings.onLeave=(s,p)=>{
    if(scenario==='closed')return s.emit('game_room_closed',p);
    if(scenario==='guestJoined')full.players[0].id=4;
    if(scenario==='hostChanged')full.hostId=1;
    s.emit('game_left_room',{...p,success:scenario!=='denied'});
  };
  const task=cleanup({...leave,exitIds:['u1','u2']});
  if(scenario==='closed')assert.equal((await task).history[0].roomClosed,true);
  else await assert.rejects(task,/状态已变化|退房未确认/);
  assert.deepEqual(recordings.leaves.map(p=>p.userId),scenario==='rosterChanged'?[]:[1]);
  assert.deepEqual(recordings.connections,recordings.disconnected);
});
