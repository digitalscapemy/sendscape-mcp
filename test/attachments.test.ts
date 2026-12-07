import { mkdtempSync, mkdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { AttachmentError, isSensitivePath, parseAllowedDirs, resolveAttachments } from "../src/attachments.js";

let root: string;
let allowed: string;
let outside: string;
/** Explicit allow-list covering both test folders, for tests that are not about the allow-list itself. */
let inRoot: { allowedDirs: string[] };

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
  mkdirSync(path.join(allowed, ".ssh"));
  writeFileSync(path.join(allowed, ".ssh", "notes.txt"), "PRIVATE");
  writeFileSync(path.join(allowed, ".env"), "SECRET=1");
  writeFileSync(path.join(allowed, ".env.production"), "SECRET=1");
  writeFileSync(path.join(allowed, "server.pem"), "-----BEGIN PRIVATE KEY-----");
  writeFileSync(path.join(allowed, "id_ed25519"), "-----BEGIN OPENSSH PRIVATE KEY-----");
  inRoot = { allowedDirs: [root] };
});

describe("resolveAttachments", () => {
  it("reads a local file into base64 with guessed type", async () => {
    const [a] = await resolveAttachments([{ localPath: path.join(allowed, "photo.png"), content_id: "logo" }], inRoot);
    expect(a.api).toEqual({
      filename: "photo.png",
      content: Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]).toString("base64"),
      content_type: "image/png",
      content_id: "logo",
    });
    expect(a.summary).toEqual({
      filename: "photo.png",
      source: "localPath",
      bytes: 7,
      content_id: "logo",
      path: realpathSync.native(path.join(allowed, "photo.png")),
    });
  });

  it("resolves relative paths against cwd", async () => {
    const [a] = await resolveAttachments([{ localPath: "photo.png" }], { cwd: allowed });
    expect(a.api.filename).toBe("photo.png");
  });

  it("rejects a missing file", async () => {
    await expect(resolveAttachments([{ localPath: path.join(allowed, "nope.png") }], inRoot)).rejects.toThrow(/not found/);
  });

  it("rejects a directory", async () => {
    await expect(resolveAttachments([{ localPath: allowed }], inRoot)).rejects.toThrow(/not a regular file/);
  });

  it("rejects blocked extensions", async () => {
    await expect(resolveAttachments([{ localPath: path.join(allowed, "run.exe") }], inRoot)).rejects.toThrow(/not allowed/);
    await expect(resolveAttachments([{ content: "TVo=", filename: "x.JS" }])).rejects.toThrow(/not allowed/);
  });

  it("rejects over 10 MiB", async () => {
    await expect(resolveAttachments([{ localPath: path.join(allowed, "big.bin") }], inRoot)).rejects.toThrow(/10 MiB/);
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

  it("fails closed without SENDSCAPE_ALLOWED_DIRS: only the working folder is readable", async () => {
    await expect(resolveAttachments([{ localPath: path.join(allowed, "photo.png") }], { cwd: allowed })).resolves.toHaveLength(1);
    await expect(resolveAttachments([{ localPath: path.join(outside, "secret.txt") }], { cwd: allowed })).rejects.toThrow(
      /outside the working folder.*SENDSCAPE_ALLOWED_DIRS/,
    );
    await expect(resolveAttachments([{ localPath: "../outside/secret.txt" }], { cwd: allowed })).rejects.toThrow(
      /outside the working folder/,
    );
  });

  it("does not treat the filesystem root or home folder as an implicit allow-list", async () => {
    const file = path.join(outside, "secret.txt");
    await expect(resolveAttachments([{ localPath: file }], { cwd: path.parse(file).root })).rejects.toThrow(
      /outside the working folder/,
    );
    if (isInsideDir(realpathSync.native(file), realpathSync.native(homedir()))) {
      await expect(resolveAttachments([{ localPath: file }], { cwd: homedir() })).rejects.toThrow(/outside the working folder/);
      // A parent of the home folder (/Users, /home, C:\Users) is just as broad.
      const parentOfHome = path.dirname(realpathSync.native(homedir()));
      await expect(resolveAttachments([{ localPath: file }], { cwd: parentOfHome })).rejects.toThrow(
        /outside the working folder/,
      );
    }
  });

  it("always refuses credential and key files, even inside an allowed folder", async () => {
    const opts = { allowedDirs: [allowed] };
    for (const f of [path.join(".ssh", "notes.txt"), ".env", ".env.production", "server.pem", "id_ed25519"]) {
      await expect(resolveAttachments([{ localPath: path.join(allowed, f) }], opts)).rejects.toThrow(/credential or key/);
    }
  });

  it("checks sensitive names and extensions on the real path behind a symlink", async () => {
    const toKey = path.join(allowed, "harmless.txt");
    const toExe = path.join(allowed, "notes.pdf");
    try {
      symlinkSync(path.join(allowed, "id_ed25519"), toKey);
      symlinkSync(path.join(allowed, "run.exe"), toExe);
    } catch {
      return; // symlinks need extra privileges on some Windows setups
    }
    const opts = { allowedDirs: [allowed] };
    await expect(resolveAttachments([{ localPath: toKey }], opts)).rejects.toThrow(/credential or key/);
    await expect(resolveAttachments([{ localPath: toExe }], opts)).rejects.toThrow(/not allowed/);
  });

  it("checks the real file's extension even when filename is overridden", async () => {
    await expect(
      resolveAttachments([{ localPath: path.join(allowed, "run.exe"), filename: "invoice.pdf" }], inRoot),
    ).rejects.toThrow(/not allowed/);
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

describe("isSensitivePath", () => {
  it("flags credential locations and leaves ordinary files alone", () => {
    for (const p of [
      "/home/a/.ssh/id_rsa", "/home/a/.aws/credentials", "C:\\Users\\a\\.gnupg\\pubring.kbx", "/srv/app/.env",
      "/srv/app/.env.local", "/x/cert.PEM", "/x/tls.key", "/x/id_ed25519.pub", "/x/.netrc", "/x/.git-credentials",
    ]) {
      expect(isSensitivePath(p), p).toBe(true);
    }
    for (const p of ["/home/a/Desktop/invoice.pdf", "/x/environment.md", "/x/keys.txt", "/x/monkey.png"]) {
      expect(isSensitivePath(p), p).toBe(false);
    }
  });
});

function isInsideDir(child: string, parent: string): boolean {
  const rel = path.relative(parent, child);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}
