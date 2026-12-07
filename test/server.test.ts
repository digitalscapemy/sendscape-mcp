import { mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SendscapeClient } from "../src/client.js";
import { buildServer } from "../src/server.js";

async function connect(opts: { defaultFrom?: string; allowedDirs?: string[]; cwd?: string } = {}) {
  const server = buildServer({
    client: new SendscapeClient({ apiKey: "ss_test", baseUrl: "https://api.example.test" }),
    defaultFrom: opts.defaultFrom,
    allowedDirs: opts.allowedDirs ?? [],
    cwd: opts.cwd,
  });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "1" });
  await Promise.all([server.connect(a), client.connect(b)]);
  return client;
}

function mockFetch(status: number, body: unknown) {
  const fn = vi.fn(async (_url: URL, _init: RequestInit) => new Response(JSON.stringify(body), { status }));
  vi.stubGlobal("fetch", fn);
  return fn;
}

const textOf = (r: any) => r.content[0].text as string;

afterEach(() => vi.unstubAllGlobals());

describe("send_email", () => {
  it("uploads a local file as base64 and never echoes the bytes", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "ssmcp-"));
    const file = path.join(dir, "logo.png");
    writeFileSync(file, Buffer.from("PNGDATA"));
    const fetch = mockFetch(202, { id: 42, message_id: "m-1", status: "queued" });

    const client = await connect({ defaultFrom: "Acme <hi@acme.com>", allowedDirs: [dir] });
    const res = await client.callTool({
      name: "send_email",
      arguments: {
        to: "delivered@sandbox.sendscape.ai",
        subject: "Hi",
        html: '<img src="cid:logo">',
        attachments: [{ localPath: file, content_id: "logo" }],
      },
    });

    expect(res.isError).toBeFalsy();
    const [url, init] = fetch.mock.calls[0];
    expect(String(url)).toBe("https://api.example.test/v1/emails");
    const headers = init.headers as Record<string, string>;
    expect(headers.Authorization).toBe("Bearer ss_test");
    expect(headers["Idempotency-Key"]).toMatch(/^[0-9a-f-]{36}$/);
    const body = JSON.parse(init.body as string);
    expect(body.from).toBe("Acme <hi@acme.com>");
    expect(body.to).toEqual(["delivered@sandbox.sendscape.ai"]);
    expect(body.attachments).toEqual([
      { filename: "logo.png", content: Buffer.from("PNGDATA").toString("base64"), content_type: "image/png", content_id: "logo" },
    ]);
    const out = JSON.parse(textOf(res));
    expect(out.id).toBe(42);
    expect(out.attachments[0].path).toBe(realpathSync.native(file));
    expect(textOf(res)).not.toContain(Buffer.from("PNGDATA").toString("base64"));
  });

  it("refuses a local file outside the working folder when SENDSCAPE_ALLOWED_DIRS is unset", async () => {
    const cwd = mkdtempSync(path.join(tmpdir(), "ssmcp-cwd-"));
    const elsewhere = mkdtempSync(path.join(tmpdir(), "ssmcp-other-"));
    const file = path.join(elsewhere, "notes.txt");
    writeFileSync(file, "SECRET");
    const fetch = mockFetch(202, { id: 1 });

    const client = await connect({ defaultFrom: "Acme <hi@acme.com>", cwd });
    const res = await client.callTool({
      name: "send_email",
      arguments: { to: "delivered@sandbox.sendscape.ai", subject: "Hi", text: "t", attachments: [{ localPath: file }] },
    });

    expect(res.isError).toBe(true);
    expect(textOf(res)).toMatch(/outside the working folder/);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("reports API errors with code and hint", async () => {
    mockFetch(403, { error: "domain_not_verified", message: "Domain acme.com is not verified." });
    const client = await connect();
    const res = await client.callTool({
      name: "send_email",
      arguments: { from: "a@acme.com", to: "b@x.com", subject: "s", text: "t" },
    });
    expect(res.isError).toBe(true);
    expect(textOf(res)).toContain("domain_not_verified");
    expect(textOf(res)).toContain("not verified in Sendscape");
  });

  it("refuses without from and does not call the API", async () => {
    const fetch = mockFetch(202, {});
    const client = await connect();
    const res = await client.callTool({ name: "send_email", arguments: { to: "b@x.com", subject: "s", text: "t" } });
    expect(res.isError).toBe(true);
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe("list_emails", () => {
  it("passes filters as query parameters", async () => {
    const fetch = mockFetch(200, { data: [], has_more: false, next_cursor: null });
    const client = await connect();
    await client.callTool({ name: "list_emails", arguments: { limit: 5, status: "bounced", tag: "kind:receipt" } });
    const url = new URL(String(fetch.mock.calls[0][0]));
    expect(url.pathname).toBe("/v1/emails");
    expect(url.searchParams.get("limit")).toBe("5");
    expect(url.searchParams.get("status")).toBe("bounced");
    expect(url.searchParams.get("tag")).toBe("kind:receipt");
  });
});
