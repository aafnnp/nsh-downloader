import processModule from "process";
import { expect, test } from "nsh/test";
import { mkdir, writeFile } from "fs/promises";
import { join } from "path";
import { removeTree, uniqueDir, uniquePath } from "../lib/paths";

// The test module's own `platform` is the headless default (ios); the file
// system whose rules these assert is the machine's.
const NATIVE = processModule.platform;
const WINDOWS = NATIVE === "windows";
const LINUX = NATIVE === "linux";

// These read and write real files, so they run here (run-e2e.sh grants a
// temporary directory) rather than in the headless unit suite.
const DIR = `/tmp/nsh-paths-${Date.now()}`;

test("an empty file or a folder is a taken name, and so is a name another row claims", async () => {
  if (WINDOWS) return;
  await mkdir(DIR, { recursive: true });
  await writeFile(join(DIR, "empty.mp4"), new Uint8Array(0));
  await mkdir(join(DIR, "folder.mp4"), { recursive: true });
  // A 0-byte file used to read as free, and a folder made the download fail later.
  expect(await uniquePath(DIR, "empty.mp4")).toBe(join(DIR, "empty (1).mp4"));
  expect(await uniquePath(DIR, "folder.mp4")).toBe(join(DIR, "folder (1).mp4"));
  // A queued row's file does not exist on disk yet: the claim alone keeps the name.
  expect(await uniquePath(DIR, "queued.mp4", new Set([join(DIR, "queued.mp4")]))).toBe(join(DIR, "queued (1).mp4"));
  expect(await uniquePath(DIR, "free.mp4")).toBe(join(DIR, "free.mp4"));
});

test("a claimed name stays claimed through case and Unicode aliasing", async () => {
  // APFS and NTFS answer the same file for both spellings; ext4 does not.
  if (LINUX || WINDOWS) return;
  await mkdir(DIR, { recursive: true });
  expect(await uniquePath(DIR, "QUEUED.mp4", new Set([join(DIR, "queued.mp4")]))).toBe(
    join(DIR, "QUEUED (1).mp4"),
  );
  const composed = "café.mp4"; // é as one code point
  const decomposed = `cafe\u0301.mp4`; // e followed by the combining accent
  expect(await uniquePath(DIR, decomposed, new Set([join(DIR, composed)]))).toBe(
    join(DIR, `cafe\u0301 (1).mp4`),
  );
});

test("a long torrent name keeps the folder path within the file system's bound", async () => {
  if (WINDOWS) return;
  await mkdir(DIR, { recursive: true });
  const path = await uniqueDir(DIR, `${"x".repeat(400)}.mkv`);
  expect(path.endsWith(".mkv")).toBe(true);
  expect(path.length - DIR.length).toBeLessThanOrEqual(181);
  await removeTree(DIR);
});
