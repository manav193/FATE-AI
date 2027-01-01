import "dotenv/config";
import { createApp } from "./app";
import { loadExternalProvidersEnv, loadProviderAccounts } from "./config";
import { startCatalogScheduler, stopCatalogScheduler } from "./model-catalog";
import { closeConversationDatabase } from "./sqlite-conversations";
import { closeSecurityStore, securityStore } from "./security-store";

loadExternalProvidersEnv();

const port = Number(process.env.PORT) || 4174;
const host = process.env.HOST || (process.env.NODE_ENV === "production" ? "0.0.0.0" : "127.0.0.1");
if (process.env.NODE_ENV !== "production" && process.env.FATE_DEV_SEED_EMAIL && process.env.FATE_DEV_SEED_PASSWORD) {
  const store=securityStore();
  if(!store.authenticate(process.env.FATE_DEV_SEED_EMAIL,process.env.FATE_DEV_SEED_PASSWORD))try{store.createUser(process.env.FATE_DEV_SEED_EMAIL,process.env.FATE_DEV_SEED_NAME||"Development User",process.env.FATE_DEV_SEED_PASSWORD);}catch(error){if(!(error instanceof Error&&/UNIQUE/i.test(error.message)))throw error;}
}
const server = createApp().listen(port, host, () => {
  console.info(JSON.stringify({level:"info",event:"server_listening",host,port,node:process.version}));
  startCatalogScheduler(() => loadProviderAccounts());
});
// Match Render / reverse-proxy idle socket timeouts to prevent intermittent 502 resets and support SSE streams.
server.keepAliveTimeout = 120_000;
server.headersTimeout = 125_000;
server.requestTimeout = 0;

server.on("error", (error) => {
  console.error(JSON.stringify({ level: "error", event: "server_error", message: error instanceof Error ? error.message : String(error) }));
  process.exit(1);
});

process.on("unhandledRejection", (reason) => {
  const message = reason instanceof Error ? reason.message : String(reason);
  console.error(JSON.stringify({ level: "error", event: "unhandled_rejection", message: message.slice(0, 300) }));
});

const sessionCleanup=setInterval(()=>{try{securityStore().cleanupExpiredSessions();}catch{/* readiness reports database failures */}},60*60_000);sessionCleanup.unref();

let shuttingDown=false;
function shutdown() {
  if(shuttingDown)return;shuttingDown=true;
  clearInterval(sessionCleanup);
  stopCatalogScheduler();
  server.close(() => { closeConversationDatabase(); closeSecurityStore(); process.exit(0); });
  setTimeout(()=>process.exit(1),10_000).unref();
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
