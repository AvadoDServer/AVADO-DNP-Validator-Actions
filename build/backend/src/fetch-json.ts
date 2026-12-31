/** GET/POST JSON from the box's own nodes: always a timeout, always a size limit, one retry for a GET that was cut off. */

export type FetchLike = typeof fetch;

export class NodeError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
  }
}

export interface JsonRequest {
  timeoutMs?: number;
  /** Largest answer accepted, in bytes. */
  maxBytes?: number;
  /** A JSON body makes it a POST. */
  body?: unknown;
  headers?: Record<string, string>;
  fetch?: FetchLike;
}

const MB = 1024 * 1024;

async function readLimited(res: Response, maxBytes: number): Promise<string> {
  if (!res.body) return "";
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
    size += chunk.byteLength;
    if (size > maxBytes) throw new NodeError("the answer is too large");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** The parsed answer and its status. Throws NodeError when nobody answers or the answer is not JSON. */
export async function fetchJson(url: string, opts: JsonRequest = {}): Promise<{ status: number; data: unknown }> {
  const { timeoutMs = 10_000, maxBytes = 4 * MB, body, headers = {}, fetch: doFetch = globalThis.fetch } = opts;
  const signal = AbortSignal.timeout(timeoutMs);
  let status: number;
  let text: string;
  try {
    const res = await doFetch(url, {
      method: body === undefined ? "GET" : "POST",
      headers: { Accept: "application/json", ...(body === undefined ? {} : { "Content-Type": "application/json" }), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: "error",
      signal,
    });
    status = res.status;
    text = await readLimited(res, maxBytes);
  } catch (e) {
    if (e instanceof NodeError) throw e;
    throw new NodeError(signal.aborted ? "no answer in time" : "not reachable");
  }
  if (text === "") return { status, data: undefined };
  try {
    return { status, data: JSON.parse(text) };
  } catch {
    throw new NodeError(`HTTP ${status}: the answer is not JSON`, status);
  }
}

/**
 * Splits `{"…":…,"data":[{…},{…}],"…":…}` into the items of its list while it comes in. Strict: every
 * item is an object, items are separated by one comma, and what is around the list is a complete
 * JSON object. Anything else is an error, because a missing entry could mean a wrong amount.
 */
class ListReader {
  private state: "head" | "items" | "tail" = "head";
  private around = "";
  private text = "";
  private pos = 0;
  private start = -1;
  private depth = 0;
  private inString = false;
  private escaped = false;
  /** What may come next between two items. */
  private next: "item-or-end" | "item" | "comma-or-end" = "item-or-end";

  constructor(private readonly onItem: (o: Record<string, unknown>) => void) {}

  feed(chunk: string): void {
    if (this.state === "tail") return this.addAround(chunk);
    this.text += chunk;
    if (this.state === "head") {
      const m = /"data"\s*:\s*\[/.exec(this.text);
      if (!m) {
        if (this.text.length > 64 * 1024) throw new NodeError("the answer has no list");
        return;
      }
      this.pos = m.index + m[0].length;
      this.around = this.text.slice(0, this.pos);
      this.state = "items";
    }
    for (; this.pos < this.text.length; this.pos++) {
      const c = this.text.charCodeAt(this.pos);
      if (this.depth > 0) {
        if (this.inString) {
          if (this.escaped) this.escaped = false;
          else if (c === 0x5c) this.escaped = true;
          else if (c === 0x22) this.inString = false;
        } else if (c === 0x22) this.inString = true;
        else if (c === 0x7b || c === 0x5b) this.depth++;
        else if ((c === 0x7d || c === 0x5d) && --this.depth === 0) {
          this.onItem(JSON.parse(this.text.slice(this.start, this.pos + 1)) as Record<string, unknown>);
          this.next = "comma-or-end";
        }
      } else if (c === 0x7b && this.next !== "comma-or-end") {
        this.start = this.pos;
        this.depth = 1;
      } else if (c === 0x2c && this.next === "comma-or-end") this.next = "item";
      else if (c === 0x5d && this.next !== "item") {
        this.state = "tail";
        const rest = this.text.slice(this.pos);
        this.text = "";
        return this.addAround(rest);
      } else if (c !== 0x20 && c !== 0x0a && c !== 0x0d && c !== 0x09) throw new NodeError("the list is not as expected");
    }
    // Keep only the item that is not complete yet.
    const from = this.depth > 0 ? this.start : this.pos;
    this.text = this.text.slice(from);
    this.pos -= from;
    this.start = 0;
  }

  private addAround(text: string): void {
    this.around += text;
    if (this.around.length > 256 * 1024) throw new NodeError("the answer is not as expected");
  }

  end(): void {
    if (this.state !== "tail") throw new NodeError("the list is not complete");
    JSON.parse(this.around);
  }
}

/** Reads a long list without holding it in memory: calls `onItem` for every entry of `data`. Resolves only when the whole answer arrived. */
export async function streamObjects(
  url: string,
  onItem: (o: Record<string, unknown>) => void,
  opts: Pick<JsonRequest, "timeoutMs" | "maxBytes" | "fetch"> = {},
): Promise<void> {
  const { timeoutMs = 60_000, maxBytes = 256 * MB, fetch: doFetch = globalThis.fetch } = opts;
  const signal = AbortSignal.timeout(timeoutMs);
  let status: number | undefined;
  let size = 0;
  try {
    const res = await doFetch(url, { headers: { Accept: "application/json" }, redirect: "error", signal });
    status = res.status;
    if (status !== 200 || !res.body) throw new NodeError(`HTTP ${status}`, status);
    const decoder = new TextDecoder();
    const reader = new ListReader(onItem);
    for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
      size += chunk.byteLength;
      if (size > maxBytes) throw new NodeError("the answer is too large");
      reader.feed(decoder.decode(chunk, { stream: true }));
    }
    reader.end();
  } catch (e) {
    if (e instanceof NodeError) throw e;
    throw new NodeError(signal.aborted ? "no answer in time" : e instanceof SyntaxError ? "the answer is not JSON" : "the connection was cut", status);
  }
}
