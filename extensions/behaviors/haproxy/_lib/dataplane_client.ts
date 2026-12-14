/**
 * Client for the HAProxy Data Plane API v3.
 *
 * Wraps authentication, JSON error replies, configuration versions,
 * transactions and reload tracking. Writes made inside a transaction are
 * committed together, so HAProxy reloads at most once per method.
 *
 * @module
 */

/** Minimal `fetch` signature, so tests can substitute a fake server. */
export type Fetcher = (
  input: string,
  init?: RequestInit,
) => Promise<Response>;

/** Settings for talking to one Data Plane API instance. */
export interface DataPlaneOptions {
  /** Base URL, e.g. `http://haproxy-1:5555`. */
  url: string;
  /** Basic-auth user. */
  username: string;
  /** Basic-auth password. */
  password: string;
  /** Per-request timeout in milliseconds. */
  timeoutMs: number;
  /** How long to wait for a reload to finish, in milliseconds. */
  reloadTimeoutMs: number;
  /** Cancels in-flight requests. */
  signal?: AbortSignal;
  /** Replaces the global `fetch`. */
  fetch?: Fetcher;
}

/** Error raised for a non-2xx Data Plane API reply. */
export class DataPlaneError extends Error {
  /** HTTP status code. */
  readonly status: number;
  /** The API's own error code, when it sent one. */
  readonly code: number | null;

  /** Create an error for a failed `method path` call. */
  constructor(method: string, path: string, status: number, body: string) {
    let message = body.trim();
    let code: number | null = null;
    try {
      const parsed = JSON.parse(body) as { code?: number; message?: string };
      if (parsed.message) message = parsed.message;
      if (typeof parsed.code === "number") code = parsed.code;
    } catch {
      // not JSON
    }
    super(`Data Plane API ${method} ${path} failed (${status}): ${message}`);
    this.name = "DataPlaneError";
    this.status = status;
    this.code = code;
  }
}

/** Outcome of the reload a write triggered. */
export interface ReloadResult {
  /** Reload id from the `Reload-ID` header, or null if none was needed. */
  id: string | null;
  /** `succeeded`, `failed`, `in_progress` (timed out waiting) or `none`. */
  status: "succeeded" | "failed" | "in_progress" | "none";
  /** HAProxy's output for a failed reload. */
  response: string | null;
}

/** A JSON reply plus the reload it triggered, if any. */
export interface WriteResult<T> {
  /** Parsed response body (null for 204). */
  body: T | null;
  /** Reload id from the `Reload-ID` header. */
  reloadId: string | null;
}

const CONFIG = "/v3/services/haproxy/configuration";

/** Thin, typed wrapper over the Data Plane API's HTTP surface. */
export class DataPlaneClient {
  readonly #opts: DataPlaneOptions;
  readonly #base: string;
  readonly #auth: string;
  readonly #fetch: Fetcher;

  /** Create a client for one Data Plane API instance. */
  constructor(opts: DataPlaneOptions) {
    this.#opts = opts;
    this.#base = opts.url.replace(/\/+$/, "");
    this.#auth = "Basic " + btoa(`${opts.username}:${opts.password}`);
    this.#fetch = opts.fetch ?? fetch;
  }

  /** Perform a request and return the body and reload id. */
  async request<T>(
    method: string,
    path: string,
    body?: unknown,
  ): Promise<WriteResult<T>> {
    const timeout = AbortSignal.timeout(this.#opts.timeoutMs);
    const signal = this.#opts.signal
      ? AbortSignal.any([this.#opts.signal, timeout])
      : timeout;
    const headers: Record<string, string> = {
      Authorization: this.#auth,
      Accept: "application/json",
    };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    let res: Response;
    try {
      res = await this.#fetch(this.#base + path, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal,
      });
    } catch (err) {
      if (timeout.aborted && !this.#opts.signal?.aborted) {
        throw new Error(
          `Data Plane API ${method} ${path} timed out after ${this.#opts.timeoutMs}ms`,
        );
      }
      throw err;
    }
    const text = await res.text();
    if (!res.ok) throw new DataPlaneError(method, path, res.status, text);
    const ctype = res.headers.get("content-type") ?? "";
    let parsed: T | null = null;
    if (text !== "") {
      parsed = ctype.includes("json") ? JSON.parse(text) as T : text as T;
    }
    return { body: parsed, reloadId: res.headers.get("reload-id") };
  }

  /** GET a JSON resource, returning null on 404. */
  async getOrNull<T>(path: string): Promise<T | null> {
    try {
      return (await this.request<T>("GET", path)).body;
    } catch (err) {
      if (err instanceof DataPlaneError && err.status === 404) return null;
      throw err;
    }
  }

  /** GET a JSON resource that must exist. */
  async get<T>(path: string): Promise<T> {
    return (await this.request<T>("GET", path)).body as T;
  }

  /** Current configuration version. */
  async configVersion(): Promise<number> {
    return Number(await this.get<number>(`${CONFIG}/version`));
  }

  /** The raw haproxy.cfg text. */
  async rawConfig(): Promise<string> {
    const res = await this.request<unknown>("GET", `${CONFIG}/raw`);
    const body = res.body;
    if (typeof body === "string") return body;
    if (body && typeof body === "object" && "data" in body) {
      return String((body as { data: unknown }).data);
    }
    return JSON.stringify(body);
  }

  /** Open a transaction against the current configuration version. */
  async openTransaction(): Promise<string> {
    const version = await this.configVersion();
    const res = await this.request<{ id: string }>(
      "POST",
      `/v3/services/haproxy/transactions?version=${version}`,
    );
    if (!res.body?.id) {
      throw new Error("Data Plane API returned no transaction id");
    }
    return res.body.id;
  }

  /** Commit a transaction; resolves with the reload it triggered. */
  async commitTransaction(id: string): Promise<string | null> {
    const res = await this.request<unknown>(
      "PUT",
      `/v3/services/haproxy/transactions/${encodeURIComponent(id)}`,
    );
    return res.reloadId;
  }

  /** Discard a transaction; errors are ignored (it may already be gone). */
  async discardTransaction(id: string): Promise<void> {
    try {
      await this.request(
        "DELETE",
        `/v3/services/haproxy/transactions/${encodeURIComponent(id)}`,
      );
    } catch {
      // best effort
    }
  }

  /**
   * Run `fn` inside a transaction. `fn` returns whether it changed
   * anything; an unchanged transaction is discarded instead of committed,
   * so HAProxy is not reloaded for a no-op.
   */
  async withTransaction<T>(
    fn: (tx: string) => Promise<{ changed: boolean; value: T }>,
  ): Promise<{ changed: boolean; value: T; reload: ReloadResult }> {
    const tx = await this.openTransaction();
    let result: { changed: boolean; value: T };
    try {
      result = await fn(tx);
    } catch (err) {
      await this.discardTransaction(tx);
      throw err;
    }
    if (!result.changed) {
      await this.discardTransaction(tx);
      return {
        ...result,
        reload: { id: null, status: "none", response: null },
      };
    }
    const reloadId = await this.commitTransaction(tx);
    return { ...result, reload: await this.waitForReload(reloadId) };
  }

  /**
   * Poll a reload until it leaves `in_progress` or the reload timeout
   * passes.
   */
  async waitForReload(id: string | null): Promise<ReloadResult> {
    if (!id) return { id: null, status: "none", response: null };
    const deadline = Date.now() + this.#opts.reloadTimeoutMs;
    while (true) {
      const r = await this.getOrNull<{ status?: string; response?: string }>(
        `/v3/services/haproxy/reloads/${encodeURIComponent(id)}`,
      );
      const status = r?.status;
      if (status === "succeeded" || status === "failed") {
        return { id, status, response: r?.response ?? null };
      }
      if (Date.now() >= deadline) {
        return { id, status: "in_progress", response: null };
      }
      await delay(500, this.#opts.signal);
    }
  }
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => {
      clearTimeout(t);
      reject(signal.reason);
    }, { once: true });
  });
}

/** Path helpers for configuration objects. */
export const paths = {
  /** All backends. */
  backends: (): string => `${CONFIG}/backends`,
  /** One backend. */
  backend: (name: string): string =>
    `${CONFIG}/backends/${encodeURIComponent(name)}`,
  /** Servers of one backend. */
  servers: (backend: string): string =>
    `${CONFIG}/backends/${encodeURIComponent(backend)}/servers`,
  /** One server of a backend. */
  server: (backend: string, server: string): string =>
    `${CONFIG}/backends/${encodeURIComponent(backend)}/servers/${
      encodeURIComponent(server)
    }`,
  /** All frontends. */
  frontends: (): string => `${CONFIG}/frontends`,
  /** One frontend. */
  frontend: (name: string): string =>
    `${CONFIG}/frontends/${encodeURIComponent(name)}`,
  /** Binds of one frontend. */
  binds: (frontend: string): string =>
    `${CONFIG}/frontends/${encodeURIComponent(frontend)}/binds`,
  /** One bind of a frontend. */
  bind: (frontend: string, bind: string): string =>
    `${CONFIG}/frontends/${encodeURIComponent(frontend)}/binds/${
      encodeURIComponent(bind)
    }`,
};

/** Append `transaction_id` (or `version`) to a path. */
export function withTx(path: string, tx: string): string {
  return `${path}${path.includes("?") ? "&" : "?"}transaction_id=${
    encodeURIComponent(tx)
  }`;
}

/** Append `version` to a path. */
export function withVersion(path: string, version: number): string {
  return `${path}${path.includes("?") ? "&" : "?"}version=${version}`;
}

/** Deep equality for JSON values, ignoring object key order. */
export function jsonEqual(a: unknown, b: unknown): boolean {
  return stableStringify(a) === stableStringify(b);
}

function stableStringify(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(",")}]`;
  if (v && typeof v === "object") {
    const keys = Object.keys(v as Record<string, unknown>).sort();
    return `{${
      keys.map((k) =>
        `${JSON.stringify(k)}:${
          stableStringify((v as Record<string, unknown>)[k])
        }`
      ).join(",")
    }}`;
  }
  return JSON.stringify(v);
}

/**
 * Merge `patch` over `base`, dropping keys whose patch value is
 * `undefined` and removing keys whose patch value is `null`.
 */
export function mergeObject(
  base: Record<string, unknown> | null,
  patch: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...(base ?? {}) };
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined) continue;
    if (v === null) delete out[k];
    else out[k] = v;
  }
  return out;
}
