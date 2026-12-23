import { lobbyAgent } from "./net-client.js";
import { errorMessage } from "./utils.js";

export async function connectLobby(apiBase, member, network, socketFactory, allowAgent=false) {
  const routed = network.proxy || network.bindIp;
  if (routed && !allowAgent) throw Error("当前攻坚 WebSocket 不支持绕过已配置的代理或绑定 IP；请先为面板用户设置直连网络出口");
  const credentials = member;
  const socketUrl = new URL(apiBase).origin;
  if (routed && !socketUrl.startsWith("https://")) throw Error("秘境代理需要 HTTPS");
  const options = routed ? {transports:["websocket"],agent:lobbyAgent(network)} : {transports:["websocket","polling"]};
  const socket = socketFactory(socketUrl, { ...options, forceNew:true, reconnection: false, timeout: 12000 });
  const authenticated = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(Error("游戏大厅认证超时")), 15000);
    socket.once("authenticated", (result) => {
      clearTimeout(timer);
      if (result?.success) resolve(result);
      else reject(Error("游戏大厅认证失败"));
    });
    socket.once("connect_error", (error) => { clearTimeout(timer); reject(Error(`WebSocket 连接失败：${errorMessage(error)}`)); });
    socket.once("connect", () => socket.emit("authenticate", {
      token: credentials.token, userId: member.userId, username: member.username,
    }));
  });
  try {
    await authenticated;
    socket.emit("join_game_lobby");

    return socket;
  } catch (error) {
    socket.disconnect();
    throw error;
  }
}
