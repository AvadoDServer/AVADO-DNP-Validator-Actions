import type { IncomingMessage, RequestListener, ServerResponse } from "node:http";
import type { Config } from "./config";
import { NodeError } from "./fetch-json";
import { parsePartialKey } from "./follow";
import { isAllowedHost } from "./host";
import { HttpError, Limiter, sendError, sendJson } from "./http-util";
import type { Logger } from "./log";
import { normalizePubkey, type Action } from "./rules";
import { parseIds, Refused, type Service } from "./service";
import { handleStatic } from "./static";

type Handler = (query: URLSearchParams) => Promise<unknown>;

function actionOf(query: URLSearchParams): { action: Action; pubkey: string; amountGwei: bigint | null } {
  const action = query.get("action");
  if (action !== "withdraw" && action !== "compound") throw new HttpError(400, "Unknown action");
  const pubkey = normalizePubkey(query.get("pubkey"));
  if (!pubkey) throw new HttpError(400, "Not a validator public key");
  if (action === "compound") return { action, pubkey, amountGwei: null };
  const text = query.get("amountGwei") ?? "";
  // Whole gwei only, and never 0: a withdrawal request of 0 exits the validator.
  if (!/^[1-9]\d{0,18}$/.test(text)) throw new HttpError(400, "The amount must be a whole number of gwei above 0");
  return { action, pubkey, amountGwei: BigInt(text) };
}

/** Every route only reads. This package holds no keys and cannot send a transaction. */
export function createApp(config: Config, logger: Logger, service: Service): RequestListener {
  const limiter = new Limiter(config.requestLimit);
  const routes: Record<string, Handler> = {
    "/api/health": async () => ({ ok: true }),
    "/api/status": () => service.status(),
    "/api/validators": (q) => service.validators(parseIds(q.get("extra") ?? "")),
    "/api/prepare": (q) => {
      const a = actionOf(q);
      return service.prepare(a.action, a.pubkey, a.amountGwei);
    },
    "/api/follow": (q) => {
      const hash = (q.get("hash") ?? "").toLowerCase();
      if (!/^0x[0-9a-f]{64}$/.test(hash)) throw new HttpError(400, "Not a transaction hash");
      const before = (q.get("before") ?? "").split(",").filter(Boolean);
      const seen = q.get("seen") || null;
      if (before.length > 200 || [...before, ...(seen ? [seen] : [])].some((k) => !parsePartialKey(k))) throw new HttpError(400, "Bad list of withdrawals");
      const count = (name: string) => (/^\d{1,12}$/.test(q.get(name) ?? "") ? Number(q.get(name)) : null);
      const fromBlock = count("fromBlock");
      if (fromBlock === null) throw new HttpError(400, "No block to look from");
      return service.follow({ hash, ...actionOf(q), before, seen, fromBlock, nonce: count("nonce") });
    },
  };

  const answer = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    let url: URL;
    try {
      url = new URL(req.url ?? "/", "http://localhost");
    } catch {
      return sendError(res, 400, "Bad request");
    }
    if (!url.pathname.startsWith("/api/")) return handleStatic(req, res, url.pathname, config.uiDir);

    // DNS rebinding guard: the API only answers requests addressed to this box
    if (!isAllowedHost(req.headers.host, config.allowedHostnames)) return sendError(res, 421, "This API only answers requests addressed to the AVADO box");
    // Only the page itself: another website must not make the box's nodes work, not even without
    // seeing the answer. A browser never sends this header for another website without asking first.
    const site = req.headers["sec-fetch-site"];
    const own = req.headers["x-avado-request"] === "1" || url.pathname === "/api/health";
    if (!own || (site !== undefined && site !== "same-origin" && site !== "none")) return sendError(res, 403, "Cross-site request refused");
    if (req.method !== "GET") {
      res.setHeader("Allow", "GET");
      return sendError(res, 405, "Use GET");
    }
    const handler = routes[url.pathname];
    if (!handler) return sendError(res, 404, "Unknown API route");
    if (!limiter.try()) return sendError(res, 429, "Too many requests at once. Please try again shortly.");
    try {
      return sendJson(res, 200, { status: "success", ...((await handler(url.searchParams)) as object) });
    } catch (e) {
      if (e instanceof Refused) return sendJson(res, 409, { ...e.extra, status: "refused", code: e.code });
      if (e instanceof HttpError) return sendError(res, e.statusCode, e.message);
      if (e instanceof NodeError) {
        logger.warn(`${url.pathname}: ${e.message}`);
        return sendError(res, 502, e.message);
      }
      throw e;
    } finally {
      limiter.release();
    }
  };

  return (req, res) => {
    answer(req, res).catch((err: unknown) => {
      logger.error(`request failed: ${String((err as Error)?.message ?? err)}`);
      if (!res.headersSent) sendError(res, 500, "Internal error");
      else res.destroy();
    });
  };
}
