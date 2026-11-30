import { expect, open, test, type App } from "nsh/test";
import { readdir, readFile, stat } from "fs/promises";
import { join } from "path";
import processModule from "process";

const KEY = "downloader.state.v1";
// The test module's own `platform` is the headless default (ios), not the
// machine running it; `process.platform` is the machine.
const NATIVE = processModule.platform;
const WINDOWS = NATIVE === "windows";
// The app must run on the host's own platform: joining the parts uses the
// host's tools, and this is the test that reaches that step on Windows.
const HOST = WINDOWS ? "windows" : NATIVE === "linux" ? "linux" : "macos";
const DIR = WINDOWS ? "C:\\nshdl-out" : "/tmp/nshdl-out";
const FIXTURES = WINDOWS ? "C:\\nshdl-e2e" : "/tmp/nshdl-e2e";
// The fixture server appends a line per key.bin request here.
const KEY_LOG = join(FIXTURES, "hls", "enc-ref", "key-hits.log");

interface StoredItem {
  status: string;
  filename: string;
  dir: string;
  received: number;
  engine: string;
  error: string | null;
  phase: string | null;
}

/** How many key requests the fixture has served so far (0 before it wrote any). */
async function keyHits(): Promise<number> {
  const text = await readFile(KEY_LOG, "utf8").catch(() => "");
  return text.split("\n").filter(Boolean).length;
}

async function openApp(): Promise<App> {
  const app = await open("../App.tsx", {
    platform: HOST,
    width: 1200,
    height: 800,
    storage: { [KEY]: JSON.stringify({ settings: { dir: DIR, autoStart: true }, items: [] }) },
    network: "live",
  });
  await app.wait(4000);
  return app;
}

/** Submits one link through the add dialog, with a Referer when the test needs one. */
async function add(app: App, url: string, referer?: string): Promise<void> {
  await app.press("id:tool-add");
  await app.waitFor("id:dialog-links", { timeout: 5000 });
  await app.type("id:dialog-links", url);
  if (referer) {
    await app.press("id:dialog-advanced");
    await app.waitFor("id:dialog-referer", { timeout: 5000 });
    await app.type("id:dialog-referer", referer);
  }
  await app.press("id:dialog-submit");
}

/** What the merge has produced so far: the output's size and the parts left (`-1` when absent). */
async function mergeState(item: StoredItem): Promise<string> {
  const out = await stat(join(item.dir, item.filename)).then((entry) => entry.size, () => -1);
  const parts = await readdir(join(item.dir, `.${item.filename}.parts`)).then(
    (names) => names.length,
    () => -1,
  );
  return `out=${out} parts=${parts}`;
}

async function waitDone(app: App): Promise<StoredItem> {
  // "已完成" is a sidebar label that is always on screen, so poll the item.
  const deadline = Date.now() + 90000;
  let next = 0;
  let item: StoredItem | undefined;
  while (Date.now() < deadline) {
    const state = JSON.parse(app.storage()[KEY] ?? "{}") as { items?: StoredItem[] };
    item = state.items?.[0];
    if (item?.status === "done" || item?.status === "failed") break;
    // A merge that never settles leaves the item on "合并分片": the output's
    // growth tells a slow join from a stuck one.
    if (item && Date.now() >= next) {
      console.log("WAIT", item.status, item.phase, await mergeState(item));
      next = Date.now() + 2000;
    }
    await app.wait(250);
  }
  console.log("ITEM", JSON.stringify(item));
  expect(item?.status).toBe("done");
  return item as StoredItem;
}

// The AES-128 fixtures are written with openssl, which a Windows runner may not
// have; the clear playlist still exercises the merge (joinParts) there.
const CASES: [string, string][] = [["master", "hls/master.m3u8"]];
if (!WINDOWS) CASES.push(["aes128", "hls/enc/index.m3u8"]);

for (const [label, path] of CASES) {
  // Opening the app takes most of a minute on a cold Windows runner, and the
  // join waits for a shell there; the default 30 s is a unit-test budget.
  test(`an HLS playlist (${label}) becomes one file`, async () => {
    const app = await openApp();
    await add(app, `http://127.0.0.1:8123/${path}`);
    await waitDone(app);
  }, 120_000);
}

if (WINDOWS) {
  // How long a shell takes to start on this machine: the merge waits for one.
  test("the host launches powershell", async () => {
    const started = Date.now();
    try {
      const result = await processModule.run(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-Command", "exit 0"],
        { timeoutMs: 60000 },
      );
      console.log("POWERSHELL", Date.now() - started, "ms", result.code, result.stderr.trim());
    } catch (error) {
      console.log("POWERSHELL", Date.now() - started, "ms", String(error));
    }
  }, 90000);
}

if (!WINDOWS) {
  test("a playlist behind a redirect resolves its segments where it answered", async () => {
    const app = await openApp();
    await add(app, "http://127.0.0.1:8123/hls/redirect.m3u8");
    const item = await waitDone(app);
    // The short link points at hls/v0/index.m3u8; its `segN.ts` names are
    // relative to that folder, so resolving them beside the short link fails.
    const expected = new Uint8Array(3 * 100 * 1024);
    let offset = 0;
    for (const index of [0, 1, 2]) {
      const bytes = await readFile(join(FIXTURES, "hls", "v0", `seg${index}.ts`));
      expected.set(bytes, offset);
      offset += bytes.length;
    }
    const merged = await readFile(join(item.dir, item.filename));
    expect(merged.length).toBe(offset);
    let same = true;
    for (let index = 0; index < merged.length; index += 1) {
      if (merged[index] !== expected[index]) {
        same = false;
        break;
      }
    }
    expect(same).toBe(true);
  });

  test("an encrypted stream's key takes the page's Referer and is fetched once", async () => {
    const app = await openApp();
    const before = await keyHits();
    // The fixture answers key.bin with 403 unless the page is the Referer.
    await add(app, "http://127.0.0.1:8123/hls/enc-ref/ref.m3u8", "https://site.test/watch/1");
    await waitDone(app);
    // Three segments, one key: a per-segment fetch would show three.
    expect((await keyHits()) - before).toBe(1);
  });
}
