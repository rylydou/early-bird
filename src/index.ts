import { createApp } from "./app.ts";
import { loadConfig } from "./config.ts";
import { HubClient } from "./hub.ts";
import { Pinger } from "./pinger.ts";
import { Router } from "./router.ts";
import { SchedulerService } from "./scheduler.ts";
import { Store } from "./store.ts";

const config = loadConfig();
const startedAtMs = Date.now();
const store = new Store(config.dataDir);
const hub = new HubClient(config);
const pinger = new Pinger(config, hub, store);
const router = new Router(hub, store);
const scheduler = new SchedulerService(config, hub, store, pinger, router);
const app = createApp({ config, store, scheduler, startedAtMs });

scheduler.start();

const server = Bun.serve({
  port: config.port,
  hostname: config.host,
  fetch: app.fetch,
});

console.log(
  `[early-bird] listening on http://${config.host}:${server.port} (TZ=${config.timeZone}, hub=${config.hubUrl}, data=${config.dataDir})`
);

function shutdown(signal: string): void {
  console.log(`[early-bird] received ${signal}, shutting down...`);
  scheduler.stop();
  server.stop();
  store.close();
  process.exit(0);
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
