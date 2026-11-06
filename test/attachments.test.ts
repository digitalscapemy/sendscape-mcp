import { mkdtempSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { AttachmentError, parseAllowedDirs, resolveAttachments } from "../src/attachments.js";

let root: string;
let allowed: string;
let outside: string;

beforeAll(() => {
  root = mkdtempSync(path.join(tmpdir(), "ssmcp-"));
  allowed = path.join(root, "allowed");
  outside = path.join(root, "outside");
  mkdirSync(allowed);
  mkdirSync(outside);
  writeFileSync(path.join(allowed, "photo.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]));
  writeFileSync(path.join(allowed, "run.exe"), "MZ");
  writeFileSync(path.join(outside, "secret.txt"), "nope");
  writeFileSync(path.join(allowed, "big.bin"), Buffer.alloc(10 * 1024 * 1024 + 1));
});

describe("resolveAttachments", () => {
  it("reads a local file into base64 with guessed type", async () => {
    const [a] = await resolveAttachments([{ localPath: path.join(allowed, "photo.png"), content_id: "logo" }]);
    expect(a.api).toEqual({
      filename: "photo.png",
      content: Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]).toString("base64"),
      content_type: "image/png",
      content_id: "logo",
    });
    expect(a.summary).toEqual({ filename: "photo.png", source: "localPath", bytes: 7, content_id: "logo" });
  });

  it("resolves relative paths against cwd", async () => {
    const [a] = await resolveAttachments([{ localPath: "photo.png" }], { cwd: allowed });
    expect(a.api.filename).toBe("photo.png");
  });

  it("rejects a missing file", async () => {
    await expect(resolveAttachments([{ localPath: path.join(allowed, "nope.png") }])).rejects.toThrow(/not found/);
  });

  it("rejects a directory", async () => {
    await expect(resolveAttachments([{ localPath: allowed }])).rejects.toThrow(/not a regular file/);
  });

  it("rejects blocked extensions", async () => {
    await expect(resolveAttachments([{ localPath: path.join(allowed, "run.exe") }])).rejects.toThrow(/not allowed/);
    await expect(resolveAttachments([{ content: "TVo=", filename: "x.JS" }])).rejects.toThrow(/not allowed/);
  });

  it("rejects over 10 MiB", async () => {
    await expect(resolveAttachments([{ localPath: path.join(allowed, "big.bin") }])).rejects.toThrow(/10 MiB/);
  });

  it("enforces allowed dirs", async () => {
    const opts = { allowedDirs: [allowed] };
    await expect(resolveAttachments([{ localPath: path.join(allowed, "photo.png") }], opts)).resolves.toHaveLength(1);
    await expect(resolveAttachments([{ localPath: path.join(outside, "secret.txt") }], opts)).rejects.toThrow(
      /outside SENDSCAPE_ALLOWED_DIRS/,
    );
  });

  it("follows symlinks before checking allowed dirs", async () => {
    const link = path.join(allowed, "link.txt");
    try {
      symlinkSync(path.join(outside, "secret.txt"), link);
    } catch {
      return; // symlinks need extra privileges on some Windows setups
    }
    await expect(resolveAttachments([{ localPath: link }], { allowedDirs: [allowed] })).rejects.toThrow(
      /outside SENDSCAPE_ALLOWED_DIRS/,
    );
  });

  it("requires exactly one source", async () => {
    await expect(resolveAttachments([{ localPath: "a.png", content: "AA==", filename: "a.png" }])).rejects.toThrow(
      AttachmentError,
    );
    await expect(resolveAttachments([{ filename: "a.png" }])).rejects.toThrow(/exactly one/);
  });

  it("passes https urls through as path and refuses http", async () => {
    const [a] = await resolveAttachments([{ url: "https://cdn.example.com/files/report%202026.pdf" }]);
    expect(a.api).toEqual({ filename: "report 2026.pdf", path: "https://cdn.example.com/files/report%202026.pdf" });
    await expect(resolveAttachments([{ url: "http://x.com/a.png" }])).rejects.toThrow(/https/);
  });

  it("strips data URL prefix from base64 content", async () => {
    const [a] = await resolveAttachments([{ content: "data:image/png;base64,iVBORw0K", filename: "a.png" }]);
    expect(a.api.content).toBe("iVBORw0K");
    expect(a.api.content_type).toBe("image/png");
  });

  it("caps attachment count", async () => {
    const many = Array.from({ length: 11 }, () => ({ content: "AA==", filename: "a.txt" }));
    await expect(resolveAttachments(many)).rejects.toThrow(/Too many/);
  });
});

describe("parseAllowedDirs", () => {
  it("splits on commas or the platform delimiter", () => {
    expect(parseAllowedDirs(undefined)).toEqual([]);
    expect(parseAllowedDirs(" /a , /b ")).toEqual(["/a", "/b"]);
    expect(parseAllowedDirs(["/a", "/b"].join(path.delimiter))).toEqual(["/a", "/b"]);
  });
});
