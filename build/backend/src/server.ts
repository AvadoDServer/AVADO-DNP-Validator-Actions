import http from "node:http";
import { createApp } from "./app";
import { loadConfig } from "./config";
import { serveHttps, type CertWatcher } from "./https";
import { createLogger } from "./log";
import { Nodes } from "./nodes";
import { Service } from "./service";

const config = loadConfig();
const logger = createLogger();

process.on("unhandledRejection", (reason) => {
  logger.error(`unhandled rejection: ${String((reason as Error)?.message ?? reason)}`);
});

let secure: CertWatcher | null = null;
const app = createApp(config, logger, new Service(config, logger, new Nodes(config, logger), () => secure?.server?.listening === true));
const server = http.createServer(app);
server.requestTimeout = 60_000;
server.headersTimeout = 30_000;
server.maxConnections = 256;
server.listen(config.port, config.host, () => {
  logger.info(`AVADO Validator Actions ${config.packageVersion} listening on ${config.host}:${config.port}`);
});

// The same page on https (port 443), once the box has its *.my.ava.do certificate
if (config.httpsPort) secure = serveHttps(app, { port: config.httpsPort, host: config.host, logger, like: server });

function shutdown(signal: string): void {
  logger.info(`${signal} received, shutting down`);
  secure?.stop();
  server.close(() => process.exit(0));
  server.closeAllConnections();
  setTimeout(() => process.exit(0), 3000).unref();
}
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
