import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

/** Mirrors backend EmailPayload::BLOCKED_EXTENSIONS - the server refuses these too. */
export const BLOCKED_EXTENSIONS = new Set([
  "exe", "dll", "com", "bat", "cmd", "msi", "msp", "scr", "pif", "cpl", "hta", "reg", "lnk",
  "vbs", "vbe", "js", "jse", "wsf", "wsh", "ps1", "psm1", "jar", "app", "apk", "dmg", "iso",
  "sh", "ade", "adp", "chm", "ins", "isp", "mst", "sct", "shb",
]);

/** Mirrors SendCore::MAX_ATTACHMENTS_PER_MESSAGE / MAX_ATTACHMENT_TOTAL_BYTES. */
export const MAX_ATTACHMENTS = 10;
export const MAX_TOTAL_BYTES = 10 * 1024 * 1024;

const MIME: Record<string, string> = {
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp",
  svg: "image/svg+xml", bmp: "image/bmp", ico: "image/x-icon", heic: "image/heic", avif: "image/avif",
  pdf: "application/pdf", txt: "text/plain", csv: "text/csv", md: "text/markdown", html: "text/html",
  htm: "text/html", json: "application/json", xml: "application/xml", ics: "text/calendar",
  zip: "application/zip", gz: "application/gzip", "7z": "application/x-7z-compressed",
  doc: "application/msword",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xls: "application/vnd.ms-excel",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ppt: "application/vnd.ms-powerpoint",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  mp3: "audio/mpeg", wav: "audio/wav", mp4: "video/mp4", mov: "video/quicktime",
};

export interface AttachmentInput {
  localPath?: string;
  url?: string;
  content?: string;
  filename?: string;
  content_type?: string;
  content_id?: string;
}

/** The shape POST /v1/emails accepts. */
export interface ApiAttachment {
  filename: string;
  content?: string;
  path?: string;
  content_type?: string;
  content_id?: string;
}

export interface ResolvedAttachment {
  api: ApiAttachment;
  /** Returned to the model instead of the bytes. */
  summary: {
    filename: string;
    source: "localPath" | "url" | "content";
    bytes?: number;
    content_id?: string;
    /** localPath only: the resolved real path that was read, so the user can see exactly which file went out. */
    path?: string;
  };
}

export class AttachmentError extends Error {}

export function extensionOf(filename: string): string {
  return path.extname(filename.replace(/\.+$/, "")).slice(1).toLowerCase();
}

export function guessContentType(filename: string): string | undefined {
  return MIME[extensionOf(filename)];
}

/** SENDSCAPE_ALLOWED_DIRS: path-delimited list (";" on Windows, ":" elsewhere) or comma-separated. */
export function parseAllowedDirs(raw: string | undefined): string[] {
  if (!raw || !raw.trim()) return [];
  return raw
    .split(raw.includes(",") ? "," : path.delimiter)
    .map((d) => d.trim())
    .filter(Boolean);
}

function isInside(child: string, parent: string): boolean {
  const rel = path.relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function normaliseForCompare(p: string): string {
  return process.platform === "win32" ? p.toLowerCase() : p;
}

/**
 * Folders that hold credentials. A path with any of these segments is never read,
 * whatever SENDSCAPE_ALLOWED_DIRS says.
 */
const SENSITIVE_DIRS = new Set([".ssh", ".aws", ".gnupg", ".azure", ".kube", ".docker", ".password-store", "gcloud"]);

/** File names that hold credentials (compared lower-case). */
const SENSITIVE_FILES = new Set([
  "credentials", "credentials.json", "credentials.csv", ".netrc", "_netrc", ".npmrc", ".pypirc", ".git-credentials",
  ".pgpass", ".htpasswd", ".my.cnf", "authorized_keys", "known_hosts",
]);

/** Extensions of key and certificate stores. */
const SENSITIVE_EXTENSIONS = new Set(["pem", "key", "p12", "pfx", "jks", "keystore", "ppk", "kdbx", "gpg"]);

/** True when a path points at (or into) something that typically holds secrets. */
export function isSensitivePath(p: string): boolean {
  const parts = p.split(/[\\/]+/).filter(Boolean).map((s) => s.toLowerCase());
  if (parts.length === 0) return false;
  const base = parts[parts.length - 1];
  if (parts.slice(0, -1).some((d) => SENSITIVE_DIRS.has(d))) return true;
  if (SENSITIVE_DIRS.has(base)) return true;
  if (base.startsWith(".env")) return true; // .env, .env.local, .env.production, .envrc
  if (/^id_(rsa|dsa|ecdsa|ed25519)/.test(base)) return true;
  if (SENSITIVE_FILES.has(base)) return true;
  return SENSITIVE_EXTENSIONS.has(extensionOf(base));
}

/**
 * The folder is the filesystem root, the user's home, or a parent of the home (e.g. /Users, /home,
 * C:\Users): too broad to be an implicit default.
 */
async function isTooBroad(realDir: string): Promise<boolean> {
  const norm = normaliseForCompare(path.resolve(realDir));
  if (norm === normaliseForCompare(path.parse(norm).root)) return true;
  try {
    return isInside(normaliseForCompare(await fs.realpath(os.homedir())), norm);
  } catch {
    return false;
  }
}

async function checkAllowed(real: string, allowedDirs: string[], cwd: string): Promise<void> {
  if (allowedDirs.length === 0) {
    // Fail closed: with no SENDSCAPE_ALLOWED_DIRS only files under the working folder may be read,
    // and never when that folder is the filesystem root or the home folder.
    let realCwd: string;
    try {
      realCwd = await fs.realpath(path.resolve(cwd));
    } catch {
      realCwd = "";
    }
    if (realCwd && !(await isTooBroad(realCwd)) &&isInside(normaliseForCompare(real), normaliseForCompare(realCwd))) return;
    throw new AttachmentError(
      `"${real}" is outside the working folder${realCwd ? ` (${realCwd})` : ""}. ` +
        "Set SENDSCAPE_ALLOWED_DIRS to the folders attachments may be read from.",
    );
  }
  for (const dir of allowedDirs) {
    let realDir: string;
    try {
      realDir = await fs.realpath(path.resolve(dir));
    } catch {
      continue; // a configured dir that does not exist allows nothing
    }
    if (isInside(normaliseForCompare(real), normaliseForCompare(realDir))) return;
  }
  throw new AttachmentError(
    `"${real}" is outside SENDSCAPE_ALLOWED_DIRS. Move the file into an allowed folder or update that setting.`,
  );
}

function assertExtension(filename: string): void {
  if (BLOCKED_EXTENSIONS.has(extensionOf(filename))) {
    throw new AttachmentError(`Attachment type not allowed: ${filename} (executables and scripts are refused).`);
  }
}

/**
 * Turn tool input into API attachments. Local files are read, size-checked and
 * base64-encoded here; URLs are passed through as `path` for the server to fetch.
 */
export async function resolveAttachments(
  inputs: AttachmentInput[] | undefined,
  opts: { allowedDirs?: string[]; cwd?: string } = {},
): Promise<ResolvedAttachment[]> {
  if (!inputs || inputs.length === 0) return [];
  if (inputs.length > MAX_ATTACHMENTS) {
    throw new AttachmentError(`Too many attachments: ${inputs.length} (max ${MAX_ATTACHMENTS}).`);
  }

  const allowedDirs = opts.allowedDirs ?? [];
  const cwd = opts.cwd ?? process.cwd();
  let total = 0;
  const out: ResolvedAttachment[] = [];

  for (const [i, a] of inputs.entries()) {
    const sources = [a.localPath, a.url, a.content].filter((v) => v !== undefined && v !== "");
    if (sources.length !== 1) {
      throw new AttachmentError(`Attachment ${i + 1}: give exactly one of localPath, url or content.`);
    }

    if (a.localPath) {
      const abs = path.resolve(cwd, a.localPath);
      let real: string;
      try {
        real = await fs.realpath(abs);
      } catch {
        throw new AttachmentError(`Attachment ${i + 1}: file not found: ${abs}`);
      }
      if (isSensitivePath(abs) || isSensitivePath(real)) {
        throw new AttachmentError(
          `Attachment ${i + 1}: refusing to read ${real}: it looks like a credential or key file (.ssh, .aws, .env, *.pem, *.key, id_rsa ...).`,
        );
      }
      await checkAllowed(real, allowedDirs, cwd);
      const stat = await fs.stat(real);
      if (!stat.isFile()) {
        throw new AttachmentError(`Attachment ${i + 1}: not a regular file: ${real}`);
      }

      const filename = a.filename || path.basename(real);
      assertExtension(path.basename(real)); // the real file, not just the (possibly symlinked or overridden) name
      assertExtension(filename);
      total += stat.size;
      if (total > MAX_TOTAL_BYTES) {
        throw new AttachmentError(`Attachments exceed 10 MiB in total (reached ${(total / 1048576).toFixed(1)} MiB at ${filename}).`);
      }

      const bytes = await fs.readFile(real);
      out.push({
        api: clean({
          filename,
          content: bytes.toString("base64"),
          content_type: a.content_type || guessContentType(filename),
          content_id: a.content_id,
        }),
        summary: clean({ filename, source: "localPath" as const, bytes: stat.size, content_id: a.content_id, path: real }),
      });
      continue;
    }

    if (a.url) {
      let u: URL;
      try {
        u = new URL(a.url);
      } catch {
        throw new AttachmentError(`Attachment ${i + 1}: invalid URL.`);
      }
      if (u.protocol !== "https:") {
        throw new AttachmentError(`Attachment ${i + 1}: url must be https.`);
      }
      const filename = a.filename || decodeURIComponent(path.posix.basename(u.pathname)) || "attachment";
      assertExtension(filename);
      out.push({
        api: clean({ filename, path: a.url, content_type: a.content_type, content_id: a.content_id }),
        summary: clean({ filename, source: "url" as const, content_id: a.content_id }),
      });
      continue;
    }

    // base64 content
    if (!a.filename) {
      throw new AttachmentError(`Attachment ${i + 1}: filename is required with content.`);
    }
    assertExtension(a.filename);
    const content = a.content!.replace(/^data:[^;]+;base64,/, "").replace(/\s+/g, "");
    const bytes = Math.floor((content.length * 3) / 4) - (content.endsWith("==") ? 2 : content.endsWith("=") ? 1 : 0);
    total += bytes;
    if (total > MAX_TOTAL_BYTES) {
      throw new AttachmentError(`Attachments exceed 10 MiB in total (at ${a.filename}).`);
    }
    out.push({
      api: clean({
        filename: a.filename,
        content,
        content_type: a.content_type || guessContentType(a.filename),
        content_id: a.content_id,
      }),
      summary: clean({ filename: a.filename, source: "content" as const, bytes, content_id: a.content_id }),
    });
  }

  return out;
}

function clean<T extends object>(o: T): T {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== "")) as T;
}
