import { mkdir, readdir, rmdir, stat, unlink } from "fs/promises";
import type { Dirent } from "fs/promises";
import { homedir } from "os";
import { basename, dirname, join } from "path";
import processModule, { run } from "process";
import { platform } from "os";
import { fileURLToPath } from "url";
import { sanitizeFilename } from "./urls";

/**
 * `fileURLToPath` keeps the URL's leading slash before a Windows drive
 * (`/C:/…`), and no `capabilities.fs` root matches that form.
 */
export function filePathFromUrl(url: string | URL): string {
  const path = fileURLToPath(url);
  if (platform() !== "windows") return path;
  return /^\/[A-Za-z]:[\\/]/.test(path) ? path.slice(1) : path;
}

/** `~/Downloads`, the desktop convention for a download manager. */
export function defaultDownloadDir(): string {
  try {
    return join(homedir(), "Downloads");
  } catch {
    // A browser has no home: the app's own storage is rooted, so the path is absolute.
    return "/Downloads";
  }
}

export function safeHomedir(): string {
  try {
    return homedir();
  } catch {
    return ".";
  }
}

/** "~/Downloads/a.mp4" for a path under home, else the path as it is. */
export function prettyPath(path: string): string {
  const home = safeHomedir();
  if (!path.startsWith(home)) return path;
  const rest = path.slice(home.length);
  return rest ? `~${rest}` : "~";
}

/** The directory the app may write to: the one asked for, else the host's data directory. */
export async function writableDir(preferred: string): Promise<string> {
  try {
    await ensureDir(preferred);
    return preferred;
  } catch {
    const fallback = processModule.dataDir;
    if (fallback && fallback !== preferred) {
      await ensureDir(fallback);
      return fallback;
    }
    throw new Error(`没有写入权限：${preferred}`);
  }
}

export async function ensureDir(path: string): Promise<void> {
  if (!path) return;
  await mkdir(path, { recursive: true });
}

/** A torrent's own folder: `name`, `name (1)`, … — the first that is free. */
export async function uniqueDir(parent: string, name: string): Promise<string> {
  const base = sanitizeFilename(name) || "torrent";
  for (let index = 0; index < 500; index += 1) {
    const candidate = join(parent, index === 0 ? base : `${base} (${index})`);
    if (!(await exists(candidate))) return candidate;
  }
  return join(parent, `${base}-${Date.now()}`);
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

/** Everything under a path: a file's size, or every file's bytes in a folder, three levels deep. */
export async function pathSize(path: string): Promise<number> {
  const info = await stat(path).catch(() => null);
  if (!info) return 0;
  if (info.isFile()) return info.size;
  if (!info.isDirectory()) return 0;
  return folderSize(path, 3);
}

async function folderSize(path: string, depth: number): Promise<number> {
  if (depth < 0) return 0;
  const entries = await readdir(path, { withFileTypes: true }).catch(() => []);
  let total = 0;
  for (const entry of entries.slice(0, 10000)) {
    const child = join(path, entry.name);
    if (entry.isDirectory()) total += await folderSize(child, depth - 1);
    else total += await fileSize(child);
  }
  return total;
}

/** The entry's size in bytes, 0 when it does not exist or is not a regular file. */
export async function fileSize(path: string): Promise<number> {
  try {
    const info = await stat(path);
    return info.isFile() ? info.size : 0;
  } catch {
    return 0;
  }
}


/**
 * The string the file system compares by: APFS and NTFS ignore case, and APFS
 * also folds Unicode normalization, so a raw compare misses aliases.
 */
function pathKey(value: string): string {
  return platform() === "linux" ? value : value.normalize("NFC").toLowerCase();
}

/**
 * `name`, `name (1)`, `name (2)` … — the first no row claims and nothing sits
 * at. A folder or an empty file counts as taken: writing over either loses it.
 */
export async function uniquePath(
  dir: string,
  name: string,
  reserved: ReadonlySet<string> = new Set(),
): Promise<string> {
  const claimed = new Set([...reserved].map(pathKey));
  const free = async (candidate: string) => !claimed.has(pathKey(candidate)) && !(await exists(candidate));
  let candidate = join(dir, name);
  if (await free(candidate)) return candidate;
  const dot = name.lastIndexOf(".");
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : "";
  for (let index = 1; index < 500; index += 1) {
    candidate = join(dir, `${stem} (${index})${ext}`);
    if (await free(candidate)) return candidate;
  }
  return join(dir, `${stem}-${Date.now()}${ext}`);
}

export function filenameOf(path: string): string {
  return basename(path);
}

export function dirOf(path: string): string {
  return dirname(path);
}

/** Shows the file's folder with the file selected, where the desktop's file manager can. */
export async function revealInFolder(path: string): Promise<void> {
  const os = platform();
  if (os === "macos") {
    await run("open", ["-R", path]).catch(() => undefined);
    return;
  }
  if (os === "windows") {
    await run("explorer.exe", [`/select,${path}`]).catch(() => undefined);
    return;
  }
  await run("xdg-open", [dirOf(path)]).catch(() => undefined);
}

/**
 * The command that opens a downloaded file with its registered app on `os`.
 * The path is one argument and never parsed: a server-chosen name with `&` in
 * it must not start a second program, so no shell is involved on any platform.
 */
export function openerFor(os: string, path: string): { command: string; args: string[] } {
  if (os === "windows") return { command: "explorer.exe", args: [path] };
  if (os === "macos") return { command: "open", args: [path] };
  return { command: "xdg-open", args: [path] };
}

/** Opens a downloaded file with the system's default app. */
export async function openDownloaded(path: string): Promise<void> {
  const { command, args } = openerFor(platform(), path);
  await run(command, args).catch(() => undefined);
}

export async function removeIfPresent(path: string): Promise<void> {
  try {
    await unlink(path);
  } catch {
    // Already gone.
  }
}

/** Removes a download's temporary segments directory and what it holds. */
export async function removePartsDir(path: string): Promise<void> {
  try {
    const names = await readdir(path);
    for (const name of names) await removeIfPresent(join(path, name));
    await rmdir(path);
  } catch {
    // Already gone.
  }
}

/** Deletes a file, or a folder with everything under it. A missing path is fine. */
export async function removeTree(path: string): Promise<void> {
  try {
    // A link goes itself here, never what it points at.
    await unlink(path);
    return;
  } catch {
    // A folder refuses to unlink: empty it first, then remove it.
  }
  let entries: Dirent[] = [];
  try {
    entries = await readdir(path, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const child = join(path, entry.name);
    if (entry.isDirectory()) await removeTree(child);
    else await removeIfPresent(child);
  }
  await rmdir(path).catch(() => undefined);
}
