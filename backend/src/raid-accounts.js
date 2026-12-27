import {connectLobby} from "./game-lobby.js";

const same=(a,b)=>String(a)===String(b);
const login=m=>String(m.username||"").trim().toLowerCase();

// Only references and the verified role identity belong in saved raid rosters.
// Fetch credentials from the live game session at the point of use.
export function raidAccounts({users,available,apiBase,reservations}){
  function eligible(id){
    const user=users.findById(id);
    if(!user?.enabled)return [];
    return available(user).filter(a=>!a.changing&&!a.savingExit&&a.mode==="ready"&&a.enabled!==false&&a.api&&a.signer?.token&&
      (!a.owner||users.findById(a.owner)?.enabled));
  }
  function choices(id,members){
    return eligible(id).filter(a=>!members.some(m=>m.accountId===a.id||login(m)&&login(m)===login(a)))
      .map(a=>({id:a.id,name:a.name,username:a.username}));
  }
  function current(id,accountId){
    const a=eligible(id).find(row=>row.id===accountId);
    if(!a)throw Error("关联的天台账号未登录、已停用或无权访问");
    return a;
  }
  async function resolve(id,{accountId,userId},readPool){
    const account=current(id,accountId),api=account.api,network=api.network,token=account.signer.token;
    function check(){
      if(current(id,accountId)!==account||account.api!==api||account.signer.token!==token||api.network!==network)
        throw Error("天台账号会话或出口发生变化，请刷新");
    }
    const raw=await api.get("/user/profile",{}, {readPool});
    check();
    const profile=raw?.data?.user??raw?.data;
    const role=profile?.id??profile?.userId??profile?.uid;
    if(!role||userId!=null&&!same(role,userId))throw Error("关联角色已变化，请重新选择天台账号");
    return {account,api,token,network,profile,role,check};
  }
  async function link(id,members,ids){
    if(!Array.isArray(ids)||!ids.length||new Set(ids).size!==ids.length||
      ids.some(key=>!choices(id,members).some(a=>a.id===key)))throw Error("请选择不同且尚未关联的已登录账号");
    const rows=[];
    for(const accountId of ids){
      const {account,profile,role}=await resolve(id,{accountId});
      if([...members,...rows].some(m=>same(m.userId,role)))throw Error("该游戏角色已在名单中，请勿重复添加");
      const username=account.username||profile.username;
      if(!username)throw Error("未确认游戏账号名称");
      rows.push({accountId,userId:role,username,name:account.name||profile.nickname||username});
    }
    return rows;
  }
  async function read(id,m,path,readPool){
    const session=await resolve(id,m,readPool);
    const result=await session.api.get(path,{}, {readPool});
    session.check();
    return result;
  }
  async function connect(id,m,socketFactory,readPool){
    const {profile,token,network,check}=await resolve(id,m,readPool);
    const socket=await connectLobby(apiBase,{...m,token},network,socketFactory,true);
    try{check();}catch(e){socket.disconnect();throw e;}
    m.gameLobbyExp=m.experience=Number(profile.gameLobbyExp)||0;
    return socket;
  }
  function reserve(members){
    const keys=members.filter(m=>m.accountId).map(m=>"game:"+m.accountId);
    if(keys.some(k=>reservations.has(k)))throw Error("关联账号正在参加其他组队任务");
    keys.forEach(k=>reservations.add(k));
    return ()=>keys.forEach(k=>reservations.delete(k));
  }
  return {choices,link,read,connect,reserve};
}
