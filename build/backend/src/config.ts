import { readFileSync } from "node:fs";
import { DEFAULT_ALLOWED_HOSTNAMES } from "./host";

/** Runtime configuration. Everything comes from the environment, with the package defaults. */
export interface Config {
  port: number;
  /** The same page with the box's *.my.ava.do certificate (https.ts). 0 = off. */
  httpsPort: number;
  host: string;
  /** Directory with the built UI (index.html, assets/). */
  uiDir: string;
  packageVersion: string;
  /** DAPPMANAGER WAMP router. */
  wampUrl: string;
  /** The only chain this package works on: Ethereum mainnet. The tests use a local network. */
  chainId: number;
  /** Tests only: use these nodes and do not ask the DAPPMANAGER what is installed. */
  fixed: { beaconUrl: string; executionUrl: string; keymanagerUrl: string | null } | null;
  /** DNS names accepted in the Host header of /api/* requests (IP literals and localhost always are). */
  allowedHostnames: string[];
  /** Most requests answered at once (each may ask the nodes several things). */
  requestLimit: number;
}

function num(value: string | undefined, fallback: number): number {
  if (value === undefined || value === "") return fallback;
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/** Written into the image from dappnode_package.json (build/Dockerfile). */
function packageVersion(env: NodeJS.ProcessEnv): string {
  if (env.PACKAGE_VERSION) return env.PACKAGE_VERSION;
  try {
    return readFileSync("/usr/src/backend/package-version", "utf8").trim() || "dev";
  } catch {
    return "dev";
  }
}

const url = (v: string) => v.replace(/\/+$/, "");

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  return {
    port: num(env.PORT, 80),
    httpsPort: env.HTTPS_PORT === "0" ? 0 : num(env.HTTPS_PORT, 443),
    host: env.HOST || "0.0.0.0",
    uiDir: env.UI_DIR || "/usr/local/ui",
    packageVersion: packageVersion(env),
    wampUrl: env.WAMP_URL || "ws://wamp.my.ava.do:8080/ws",
    chainId: num(env.CHAIN_ID, 1),
    fixed:
      env.BEACON_URL && env.EXECUTION_URL
        ? { beaconUrl: url(env.BEACON_URL), executionUrl: url(env.EXECUTION_URL), keymanagerUrl: env.KEYMANAGER_URL ? url(env.KEYMANAGER_URL) : null }
        : null,
    allowedHostnames: DEFAULT_ALLOWED_HOSTNAMES,
    requestLimit: num(env.REQUEST_LIMIT, 12),
  };
}
