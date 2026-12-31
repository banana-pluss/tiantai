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

async function fixture(t,{history=[run],fighter='u3'}={}){
  const state={revision:'v',history,teams:[],members:roster,fighter};
  let data=structuredClone({owner:state,other:{...state,history:[{...run,id:'other',roomId:'otherRoom'}]}});
  const recordings={connections:[],leaves:[],reads:[],disconnected:[],list:[room],reply:'game_room_disbanded'};
  function socketFactory(){
    const s=new EventEmitter();
    s.connected=true;
    let identity;
    s.on('authenticate',({userId})=>{
      identity=userId;
      recordings.connections.push(identity);
      assert.notEqual(userId,3,'must never connect the fighter');
      s.emit('authenticated',{success:true,userId:recordings.mismatch?222:userId});
    });
    s.on('game_get_rooms',p=>{
      assert.deepEqual(p,{forceRefresh:true,userId:identity});
      recordings.reads.push(identity);
      s.emit('game_rooms_list',{rooms:structuredClone(recordings.list)});
    });
    s.on('game_leave_room',p=>{
      recordings.leaves.push(p);
      assert.equal(p.userId,identity);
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
    if(change.hostId!==1)assert.equal(blocked.roomCheck.rooms.length,0);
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
