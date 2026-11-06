import { randomUUID } from "node:crypto";

export const VERSION = "0.1.0";

export interface ClientConfig {
  apiKey: string;
  baseUrl: string;
}

export class ApiError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public body?: unknown,
  ) {
    super(message);
  }
}

const HINTS: Record<string, string> = {
  missing_api_key: "Set SENDSCAPE_API_KEY in the MCP server config.",
  invalid_api_key: "Check SENDSCAPE_API_KEY - create a key under API Keys in the Sendscape dashboard.",
  expired_api_key: "This API key has expired. Create a new one in the dashboard.",
  insufficient_scope: "This is a sending-only key. Reading emails needs a full-access key.",
  key_domain_mismatch: "This API key is limited to one domain; the from address is on another.",
  domain_not_verified: "The from domain is not verified in Sendscape yet.",
  quota_exceeded: "The daily or monthly sending quota is used up.",
  payload_too_large: "The request is too large - keep attachments under 10 MiB in total.",
};

export class SendscapeClient {
  constructor(private cfg: ClientConfig) {}

  async request<T = unknown>(
    method: "GET" | "POST",
    path: string,
    opts: { body?: unknown; query?: Record<string, string | number | undefined>; idempotent?: boolean } = {},
  ): Promise<T> {
    const url = new URL(path, this.cfg.baseUrl.replace(/\/+$/, "") + "/");
    for (const [k, v] of Object.entries(opts.query ?? {})) {
      if (v !== undefined && v !== "") url.searchParams.set(k, String(v));
    }

    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.cfg.apiKey}`,
      Accept: "application/json",
      "User-Agent": `sendscape-mcp/${VERSION}`,
    };
    if (opts.body !== undefined) headers["Content-Type"] = "application/json";
    if (opts.idempotent) headers["Idempotency-Key"] = randomUUID();

    let res: Response;
    try {
      res = await fetch(url, {
        method,
        headers,
        body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
        signal: AbortSignal.timeout(120_000),
      });
    } catch (e) {
      throw new ApiError(0, "network_error", `Could not reach ${url.origin}: ${(e as Error).message}`);
    }

    const text = await res.text();
    let json: unknown = undefined;
    try {
      json = text ? JSON.parse(text) : undefined;
    } catch {
      /* non-JSON body */
    }

    if (!res.ok) {
      const b = (json ?? {}) as { error?: string; message?: string; errors?: Record<string, string[]> };
      const code = b.error ?? (res.status === 413 ? "payload_too_large" : res.status === 422 ? "validation_failed" : `http_${res.status}`);
      let message = b.message ?? (text.slice(0, 300) || res.statusText);
      if (b.errors && typeof b.errors === "object") {
        const first = Object.entries(b.errors)
          .slice(0, 5)
          .map(([f, m]) => `${f}: ${Array.isArray(m) ? m[0] : JSON.stringify(m)}`);
        if (first.length) message += ` (${first.join("; ")})`;
      }
      if (HINTS[code]) message += ` ${HINTS[code]}`;
      throw new ApiError(res.status, code, message, json);
    }

    return json as T;
  }
}
