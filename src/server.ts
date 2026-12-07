import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { AttachmentError, resolveAttachments } from "./attachments.js";
import { ApiError, SendscapeClient, VERSION } from "./client.js";

export interface ServerConfig {
  client: SendscapeClient;
  defaultFrom?: string;
  defaultReplyTo?: string;
  allowedDirs: string[];
  cwd?: string;
}

const recipients = z.union([z.string(), z.array(z.string())]);

const attachment = z.object({
  localPath: z
    .string()
    .optional()
    .describe("Path to a file on this computer. Read and uploaded by this server. Absolute paths are safest. Only files inside SENDSCAPE_ALLOWED_DIRS (or the working folder when unset) are read; key and credential files are always refused.",
    ),
  url: z.string().optional().describe("Public https URL. Sendscape downloads it once at send time."),
  content: z.string().optional().describe("Base64 file content. Only for small files; prefer localPath."),
  filename: z.string().optional().describe("Name shown to the recipient. Defaults to the file's own name."),
  content_type: z.string().optional().describe("MIME type. Guessed from the extension when omitted."),
  content_id: z
    .string()
    .optional()
    .describe('Makes this an inline image: reference it in html as <img src="cid:THIS_ID">.'),
});

function ok(data: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
}

function fail(e: unknown) {
  const text =
    e instanceof ApiError
      ? `Sendscape API error (${e.code}${e.status ? `, HTTP ${e.status}` : ""}): ${e.message}`
      : e instanceof AttachmentError
        ? `Attachment error: ${e.message}`
        : `Error: ${(e as Error)?.message ?? String(e)}`;
  return { content: [{ type: "text" as const, text }], isError: true };
}

const asList = (v: string | string[] | undefined) => (v === undefined ? undefined : Array.isArray(v) ? v : [v]);

export function buildServer(cfg: ServerConfig): McpServer {
  const server = new McpServer(
    { name: "sendscape", version: VERSION },
    {
      instructions: [
        "Sendscape sends transactional email through the account that owns SENDSCAPE_API_KEY.",
        "The `from` address must be on a verified Sendscape domain" + (cfg.defaultFrom ? ` (default: ${cfg.defaultFrom}).` : "."),
        "Files on this computer: pass attachments[].localPath - this server reads the file, so never base64-encode files yourself.",
        'Images in the body: attach with localPath + content_id and reference <img src="cid:ID"> in html.',
        "Limits: 10 attachments, 10 MiB total, executables/scripts refused, 50 recipients across to/cc/bcc.",
        "For a test that reaches no real inbox send to delivered@sandbox.sendscape.ai (also bounced@, complained@, suppressed@).",
        "Delivery is asynchronous: check with get_email (accepted -> delivered / bounced / complained).",
      ].join("\n"),
    },
  );

  server.registerTool(
    "send_email",
    {
      title: "Send email",
      description:
        "Send one email via Sendscape. Supports attachments from local files (localPath), https URLs or base64, and inline images via content_id + cid:. Returns the email id.",
      inputSchema: {
        from: z.string().optional().describe('Sender, e.g. "Acme <hello@acme.com>". Uses SENDSCAPE_FROM when omitted.'),
        to: recipients.describe("Recipient address or list."),
        cc: recipients.optional(),
        bcc: recipients.optional(),
        reply_to: recipients.optional(),
        subject: z.string(),
        html: z.string().optional().describe("HTML body. html or text is required."),
        text: z.string().optional().describe("Plain-text body."),
        headers: z.record(z.string(), z.string()).optional().describe("Extra headers as name: value."),
        tags: z.array(z.object({ name: z.string(), value: z.string() })).optional(),
        attachments: z.array(attachment).optional(),
      },
      annotations: { destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async (args) => {
      try {
        const from = args.from || cfg.defaultFrom;
        if (!from) throw new Error("from is required (or set SENDSCAPE_FROM in the server config).");
        if (!args.html && !args.text) throw new Error("Provide html or text.");

        const files = await resolveAttachments(args.attachments, { allowedDirs: cfg.allowedDirs, cwd: cfg.cwd });
        const body = {
          from,
          to: asList(args.to),
          cc: asList(args.cc),
          bcc: asList(args.bcc),
          reply_to: asList(args.reply_to) ?? asList(cfg.defaultReplyTo),
          subject: args.subject,
          html: args.html,
          text: args.text,
          headers: args.headers,
          tags: args.tags,
          attachments: files.length ? files.map((f) => f.api) : undefined,
        };
        const res = await cfg.client.request<Record<string, unknown>>("POST", "v1/emails", { body, idempotent: true });
        return ok({ ...res, attachments: files.map((f) => f.summary) });
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "send_batch_emails",
    {
      title: "Send batch emails",
      description:
        "Send up to 100 separate emails in one call (no attachments). All are validated first; if any is invalid nothing is sent.",
      inputSchema: {
        emails: z
          .array(
            z.object({
              from: z.string().optional(),
              to: recipients,
              cc: recipients.optional(),
              bcc: recipients.optional(),
              reply_to: recipients.optional(),
              subject: z.string(),
              html: z.string().optional(),
              text: z.string().optional(),
              headers: z.record(z.string(), z.string()).optional(),
              tags: z.array(z.object({ name: z.string(), value: z.string() })).optional(),
            }),
          )
          .min(1)
          .max(100),
      },
      annotations: { destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async ({ emails }) => {
      try {
        const body = emails.map((m) => ({
          ...m,
          from: m.from || cfg.defaultFrom,
          to: asList(m.to),
          cc: asList(m.cc),
          bcc: asList(m.bcc),
          reply_to: asList(m.reply_to) ?? asList(cfg.defaultReplyTo),
        }));
        return ok(await cfg.client.request("POST", "v1/emails/batch", { body, idempotent: true }));
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "get_email",
    {
      title: "Get email",
      description: "Fetch one sent email and its delivery status by id. Needs a full-access API key.",
      inputSchema: { id: z.union([z.number().int(), z.string()]) },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ id }) => {
      try {
        return ok(await cfg.client.request("GET", `v1/emails/${encodeURIComponent(String(id))}`));
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "list_emails",
    {
      title: "List emails",
      description: "List sent emails, newest first, with filters. Needs a full-access API key. Page with next_cursor.",
      inputSchema: {
        limit: z.number().int().min(1).max(100).optional(),
        cursor: z.string().optional(),
        status: z
          .enum(["queued", "accepted", "delayed", "delivered", "bounced", "complained", "failed", "rejected"])
          .optional(),
        tag: z.string().optional().describe("name or name:value"),
        to: z.string().optional(),
        from: z.string().optional(),
        since: z.string().optional().describe("ISO 8601 date/time"),
        until: z.string().optional().describe("ISO 8601 date/time"),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async (q) => {
      try {
        return ok(await cfg.client.request("GET", "v1/emails", { query: q }));
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "send_event",
    {
      title: "Send event",
      description: "Send a named event for a contact to trigger Sendscape automations.",
      inputSchema: {
        event: z.string().describe("Event name, e.g. user.signed_up"),
        email: z.string().optional().describe("Contact email (or give contact_id)."),
        contact_id: z.union([z.number().int(), z.string()]).optional(),
        payload: z.record(z.string(), z.unknown()).optional(),
      },
      annotations: { destructiveHint: false, openWorldHint: true },
    },
    async (args) => {
      try {
        return ok(await cfg.client.request("POST", "v1/events/send", { body: args, idempotent: true }));
      } catch (e) {
        return fail(e);
      }
    },
  );

  return server;
}
