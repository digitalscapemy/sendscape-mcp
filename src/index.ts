#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { parseAllowedDirs } from "./attachments.js";
import { SendscapeClient, VERSION } from "./client.js";
import { buildServer } from "./server.js";

async function main() {
  if (process.argv.includes("--version")) {
    console.log(VERSION);
    return;
  }

  const apiKey = process.env.SENDSCAPE_API_KEY?.trim();
  if (!apiKey) {
    // stderr only: stdout belongs to the MCP protocol.
    console.error("sendscape-mcp: SENDSCAPE_API_KEY is not set. Create a key in the Sendscape dashboard (API Keys).");
    process.exit(1);
  }

  const server = buildServer({
    client: new SendscapeClient({
      apiKey,
      baseUrl: process.env.SENDSCAPE_API_URL?.trim() || "https://api.sendscape.ai",
    }),
    defaultFrom: process.env.SENDSCAPE_FROM?.trim() || undefined,
    defaultReplyTo: process.env.SENDSCAPE_REPLY_TO?.trim() || undefined,
    allowedDirs: parseAllowedDirs(process.env.SENDSCAPE_ALLOWED_DIRS),
  });

  await server.connect(new StdioServerTransport());
  console.error(`sendscape-mcp ${VERSION} running on stdio`);
}

main().catch((e) => {
  console.error("sendscape-mcp failed:", e);
  process.exit(1);
});
