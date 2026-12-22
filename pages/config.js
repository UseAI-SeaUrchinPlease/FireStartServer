// 試験ページの設定。DEPLOYED_API はデプロイした Worker の URL。
// ?api=https://… を付けると、その URL を使う(試すとき用)。
window.FIRESTART_CONFIG = {
  DEPLOYED_API: "https://firestart-server.naotoanzai50.workers.dev",
  LOCAL_API: "http://localhost:8787",
  TAILSCALE_API_PORT: 18787,
  SEASON: 1,
};
