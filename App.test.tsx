import { expect, open, test, type AccessibilityNode, type App, type OpenOptions } from "nsh/test";
import { join } from "path";
import { hasExtensionArchive } from "./lib/extension";

const KEY = "downloader.state.v1";
// The app joins dir and name with the platform's separator; Windows uses `\`.
const CLIP = join("/tmp/downloader-nsh-test", "clip.mp4");

function seeded(items: unknown[] = [], dir = "/tmp/downloader-nsh-test", settings: Record<string, unknown> = {}) {
  return { [KEY]: JSON.stringify({ settings: { dir, autoStart: true, ...settings }, items }) };
}

const OK_RESPONSE = {
  status: 200,
  headers: {
    "content-type": "video/mp4",
    "content-length": "2048",
    "accept-ranges": "bytes",
    "content-disposition": 'attachment; filename="clip.mp4"',
  },
};

const STUB = {
  "HEAD http://files.test/clip.mp4": OK_RESPONSE,
  "GET http://files.test/clip.mp4": { ...OK_RESPONSE, body: "x".repeat(2048) },
};

/** A headless engine grants no file system; this stand-in keeps just sizes, enough for the queue. */
function fakeFs(files: Map<string, number>) {
  return {
    "fs/promises": {
      mkdir: () => undefined,
      stat: (path: string) => {
        if (!files.has(path)) throw new Error("ENOENT");
        return { isFile: () => true, isDirectory: () => false, size: files.get(path) ?? 0 };
      },
      exists: (path: string) => files.has(path),
      readdir: () => [],
      rmdir: () => undefined,
      unlink: (path: string) => {
        files.delete(path);
      },
      writeFile: (path: string, data: string | Uint8Array) => {
        // The engine hands the bytes over as a native array, which exposes no length here.
        const size = typeof data === "string" ? data.length : Number((data as { byteLength?: number })?.byteLength ?? 0);
        files.set(path, size);
      },
      readFile: () => "",
    },
  };
}

function inApp(
  network: OpenOptions["network"],
  clipboard?: string,
  items: unknown[] = [],
  extraModules: NonNullable<OpenOptions["modules"]> = {},
  disk: Map<string, number> = new Map<string, number>(),
  settings: Record<string, unknown> = {},
) {
  const files = disk;
  return open("./App.tsx", {
    platform: "macos",
    width: 1400,
    height: 900,
    storage: seeded(items, "/tmp/downloader-nsh-test", settings),
    network,
    clipboard: clipboard ?? null,
    modules: { ...fakeFs(files), ...extraModules },
  });
}

async function addLink(app: App, url: string) {
  await app.press("id:tool-add");
  await app.waitFor("id:dialog-links", { timeout: 5000 });
  await app.type("id:dialog-links", url);
  await app.press("id:dialog-submit");
}

function storedSettings(app: App): Record<string, unknown> {
  const raw = app.storage()[KEY];
  if (!raw) return {};
  const parsed = JSON.parse(raw) as { settings?: Record<string, unknown> };
  return parsed.settings ?? {};
}

function storedItems(app: App): { priority?: string; limitKb?: number | null }[] {
  const raw = app.storage()[KEY];
  if (!raw) return [];
  const parsed = JSON.parse(raw) as { items?: { priority?: string; limitKb?: number | null }[] };
  return parsed.items ?? [];
}

test("the empty queue explains where links come from", async () => {
  const app = await inApp(STUB);
  expect(app.texts()).toContain("没有下载任务");
  expect(app.texts()).toContain("全部下载");
});

test("a link the server refuses lands in the failed list, and 重试 is offered", async () => {
  const app = await inApp({
    "HEAD http://files.test/broken.zip": { status: 404, headers: {} },
    "GET http://files.test/broken.zip": { status: 404, headers: {} },
  });
  await addLink(app, "http://files.test/broken.zip");
  await app.waitUntil(() => app.count("text:失败") >= 2, { timeout: 10000 });
  expect(app.count("label:重试 broken.zip")).toBeGreaterThan(0);
});

test("a file name from content-disposition names the row", async () => {
  const app = await inApp(STUB);
  await addLink(app, "http://files.test/clip.mp4");
  await app.waitFor("text:clip.mp4", { timeout: 10000 });
  expect(app.texts()).toContain("VID");
  await app.waitUntil(() => app.count("text:已完成") >= 2, { timeout: 10000 });
});

test("two links pasted together that share a server name keep different files", async () => {
  const headers = {
    "content-type": "video/mp4",
    "content-length": "1024",
    "content-disposition": 'attachment; filename="video.mp4"',
  };
  const app = await open("./App.tsx", {
    platform: "macos",
    width: 1400,
    height: 900,
    // Nothing starts, so neither file exists yet: the name has to be reserved.
    storage: { [KEY]: JSON.stringify({ settings: { dir: "/tmp/downloader-nsh-test", autoStart: false }, items: [] }) },
    network: {
      "HEAD http://files.test/a": { status: 200, headers },
      "HEAD http://files.test/b": { status: 200, headers },
    },
    modules: fakeFs(new Map()),
  });
  // One paste: both probes run together, so both rows may pick a name at once.
  await addLink(app, "http://files.test/a http://files.test/b");
  await app.waitFor("text:video (1).mp4", { timeout: 10000 });
  await app.wait(900);
  const state = JSON.parse(app.storage()[KEY] ?? "{}") as { items?: { filename: string }[] };
  expect((state.items ?? []).map((item) => item.filename).sort()).toEqual(["video (1).mp4", "video.mp4"]);
});

test("a playlist that cannot be probed is refused instead of saved as its text", async () => {
  const app = await inApp({
    "HEAD http://files.test/stream.m3u8": { status: 404, headers: {} },
    "GET http://files.test/stream.m3u8": { status: 404, headers: {} },
  });
  await addLink(app, "http://files.test/stream.m3u8");
  await app.waitUntil(() => app.count("text:失败") >= 2, { timeout: 10000 });
  await app.wait(900);
  const state = JSON.parse(app.storage()[KEY] ?? "{}") as { items?: { status: string; error: string | null }[] };
  expect(state.items?.[0]?.status).toBe("failed");
  expect(state.items?.[0]?.error ?? "").toContain("播放列表链接需要直连探测");
  // The dialog stays open showing the probe error; dismiss it to reach the row.
  await app.press("id:dialog-cancel");
  await app.waitUntil(() => !app.shows("id:dialog-links"), { timeout: 5000 });
  // 重试 keeps the playlist kind: it reads the playlist through the segment
  // engine instead of saving the text as the video file.
  await app.press("label:重试 stream.m3u8");
  const retryError = async () => {
    const saved = JSON.parse(app.storage()[KEY] ?? "{}") as { items?: { status: string; error: string | null }[] };
    return saved.items?.[0]?.error ?? "";
  };
  for (let tries = 0; tries < 50 && !(await retryError()).includes("读取播放列表失败"); tries += 1) {
    await app.wait(100);
  }
  expect(await retryError()).toContain("读取播放列表失败");
});

/** The alert a test answers for, without the native dialog a headless engine draws. */
function alertAnswer(action: string | null) {
  return {
    "nsh/base": {
      "AlertDialog.show": async (options: { actions: { id: string; label: string }[] }) => {
        expect(options.actions.map((entry) => entry.id)).toEqual(["cancel", "task", "files"]);
        return { action };
      },
    },
  };
}

function clipboardAnswer(action: string | null, onPrompt?: () => void) {
  return {
    "nsh/base": {
      "AlertDialog.show": async (options: { title: string; actions: { id: string; label: string }[] }) => {
        expect(options.title).toContain("剪贴板");
        expect(options.actions.map((entry) => entry.id)).toEqual(["cancel", "download"]);
        onPrompt?.();
        return { action };
      },
    },
  };
}

async function pressRemove(answer: string | null, disk: Map<string, number>) {
  const app = await inApp(STUB, undefined, [], alertAnswer(answer), disk);
  await addLink(app, "http://files.test/clip.mp4");
  await app.waitUntil(() => app.count("text:已完成") >= 2, { timeout: 10000 });
  expect(disk.has(CLIP)).toBe(true);
  await app.press("label:移除 clip.mp4");
  return app;
}

test("removing a download asks about the file, and 仅删除任务 keeps it", async () => {
  const disk = new Map<string, number>();
  const app = await pressRemove("task", disk);
  await app.waitUntil(() => app.count("text:clip.mp4") === 0, { timeout: 5000 });
  expect(disk.has(CLIP)).toBe(true);
});

test("the file goes too when the dialog says so", async () => {
  const disk = new Map<string, number>();
  const app = await pressRemove("files", disk);
  await app.waitUntil(() => app.count("text:clip.mp4") === 0, { timeout: 5000 });
  // The row leaves first; the unlink follows the cancel settling.
  await app.waitUntil(() => !disk.has(CLIP), { timeout: 5000 });
});

test("closing the dialog leaves the download in place", async () => {
  const disk = new Map<string, number>();
  const app = await pressRemove(null, disk);
  await app.wait(500);
  expect(app.texts()).toContain("clip.mp4");
});

test("text without a link is refused with a notice", async () => {
  const app = await inApp(STUB, "not a link at all");
  await app.press("id:tool-clipboard");
  await app.waitUntil(() => app.texts().some((text) => text.includes("剪贴板里没有链接")), { timeout: 8000 });
});

test("clipboard import asks before adding the link", async () => {
  const app = await inApp(
    STUB,
    "http://files.test/clip.mp4",
    [],
    clipboardAnswer(null),
    new Map(),
    { autoStart: false, watchClipboard: false },
  );
  await app.press("id:tool-clipboard");
  await app.wait(500);
  const state = JSON.parse(app.storage()[KEY] ?? "{}") as { items?: unknown[] };
  expect(state.items ?? []).toEqual([]);
});

test("clipboard monitoring asks before adding a copied link", async () => {
  let prompted = 0;
  const app = await inApp(
    STUB,
    "http://files.test/clip.mp4",
    [],
    clipboardAnswer(null, () => {
      prompted += 1;
    }),
    new Map(),
    { autoStart: false, watchClipboard: true },
  );
  await app.waitUntil(() => prompted > 0, { timeout: 5000 });
  const state = JSON.parse(app.storage()[KEY] ?? "{}") as { items?: unknown[] };
  expect(state.items ?? []).toEqual([]);
});

test("the advanced dialog takes several links and shows the target folder", async () => {
  const app = await inApp(STUB);
  await app.press("id:tool-add");
  await app.waitFor("id:dialog-links", { timeout: 5000 });
  await app.waitUntil(() => app.texts().some((text) => text.includes("/tmp/downloader-nsh-test")), {
    timeout: 5000,
  });
  await app.type("id:dialog-links", "http://files.test/clip.mp4\nhttp://files.test/clip.mp4");
  await app.waitUntil(() => app.texts().some((text) => text.includes("识别到 1 个链接")), { timeout: 5000 });
  await app.press("id:dialog-advanced");
  await app.waitFor("id:dialog-referer", { timeout: 5000 });
  await app.press("id:dialog-cancel");
  await app.waitUntil(() => !app.shows("id:dialog-links"), { timeout: 5000 });
});

test("the sidebar filters to what finished and back", async () => {
  const app = await inApp(STUB);
  await addLink(app, "http://files.test/clip.mp4");
  await app.waitFor("text:clip.mp4", { timeout: 10000 });
  await app.press("id:nav-finished");
  await app.waitFor("text:clip.mp4", { timeout: 5000 });
  await app.press("id:nav-failed");
  await app.waitFor("text:没有失败的下载", { timeout: 5000 });
  await app.press("id:nav-all");
  await app.waitFor("text:clip.mp4", { timeout: 5000 });
});

test("a magnet link says aria2c is what it needs", async () => {
  const app = await inApp(STUB);
  await addLink(app, "magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567&dn=Demo");
  await app.waitUntil(() => app.texts().some((text) => text.includes("磁力链接需要 aria2c")), { timeout: 8000 });
  expect(app.count("text:Demo")).toBe(0);
});

test("one clipboard payload with the same magnet twice adds it once", async () => {
  const magnet = "magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567&dn=Demo";
  const app = await open("./App.tsx", {
    platform: "macos",
    width: 1400,
    height: 900,
    storage: {
      [KEY]: JSON.stringify({
        settings: { dir: "/tmp/downloader-nsh-test", autoStart: false, watchClipboard: false },
        items: [],
      }),
    },
    // A payload keeps its duplicates; the plain-text path dedupes them first.
    clipboard: JSON.stringify({ items: [{ url: magnet }, { url: magnet }] }),
    network: {},
    modules: {
      ...fakeFs(new Map()),
      ...clipboardAnswer("download"),
      // The engines are found, so the magnet is accepted rather than refused.
      process: { run: () => ({ code: 0, stdout: "aria2 version 1.37.0", stderr: "" }) },
    },
  });
  await app.press("id:tool-clipboard");
  await app.wait(900);
  const state = JSON.parse(app.storage()[KEY] ?? "{}") as { items?: { filename: string }[] };
  // Both copies check the list at the same moment; the second must still see the first.
  expect(state.items?.length).toBe(1);
});

test("a proxy typed in settings is kept and shown when it parses", async () => {
  const app = await inApp(STUB);
  await app.press("id:nav-settings");
  await app.waitFor("id:settings-close", { timeout: 5000 });
  await app.press("id:settings-nav-network");
  await app.waitFor("id:proxy-input", { timeout: 5000 });
  await app.clear("id:proxy-input");
  await app.type("id:proxy-input", "socks5://127.0.0.1:1080");
  await app.waitUntil(() => storedSettings(app).proxy === "socks5://127.0.0.1:1080", { timeout: 8000 });
  await app.press("id:settings-close");
  await app.waitUntil(() => app.texts().includes("socks5://127.0.0.1:1080"), { timeout: 5000 });
});

test("the network settings import the system's proxy", async () => {
  const app = await inApp(STUB, undefined, [], {
    process: {
      run: async (command: string) => {
        if (command === "sh") {
          return { code: 0, stdout: "HTTPEnable : 1\nHTTPPort : 7890\nHTTPProxy : 127.0.0.1\n", stderr: "" };
        }
        return { code: 1, stdout: "", stderr: "not here" };
      },
    },
  });
  await app.press("id:nav-settings");
  await app.waitFor("id:settings-close", { timeout: 5000 });
  await app.press("id:settings-nav-network");
  await app.waitFor("id:proxy-import", { timeout: 5000 });
  await app.press("id:proxy-import");
  await app.waitUntil(() => storedSettings(app).proxy === "http://127.0.0.1:7890", { timeout: 8000 });
});

test("settings show the resolved download folder and engines", async () => {
  const app = await inApp(STUB);
  await app.press("label:切换深浅色");
  await app.waitUntil(() => app.texts().some((text) => text.includes("深色")), { timeout: 5000 });
  await app.press("id:nav-settings");
  await app.waitFor("id:settings-close", { timeout: 5000 });
  await app.press("id:settings-nav-network");
  await app.waitFor("text:aria2c", { timeout: 5000 });
  expect(app.texts()).toContain("curl");
  await app.waitFor("id:proxy-import", { timeout: 5000 });
  await app.waitFor("id:settings-restart", { timeout: 5000 });
  await app.press("id:settings-nav-about");
  await app.waitFor("id:about-aria2-license", { timeout: 5000 });
  await app.waitFor("id:about-openssl-license", { timeout: 5000 });
  await app.waitFor("id:about-check-update", { timeout: 5000 });
  expect(app.texts()).toContain("随包组件");
  expect(app.texts().some((text) => text.includes("开发运行不检查更新"))).toBe(true);
});

test("search narrows the list and clearing it brings the queue back", async () => {
  const app = await inApp(STUB);
  await app.type("id:search-input", "nothing");
  await app.waitFor("text:没有匹配的下载", { timeout: 5000 });
  await app.clear("id:search-input");
  await app.waitFor("text:没有下载任务", { timeout: 5000 });
});

test("category rows filter the queue", async () => {
  const app = await inApp(STUB);
  await addLink(app, "http://files.test/clip.mp4");
  await app.waitFor("text:clip.mp4", { timeout: 10000 });
  await app.press("id:nav-category-video");
  await app.waitFor("text:clip.mp4", { timeout: 5000 });
  await app.press("id:nav-category-audio");
  await app.waitFor("text:还没有音乐下载", { timeout: 5000 });
});

test("the row context menu offers priority and speed limits", async () => {
  const app = await inApp(STUB);
  await addLink(app, "http://files.test/clip.mp4");
  await app.waitFor("text:clip.mp4", { timeout: 10000 });
  await app.rightClick("text:clip.mp4");
  await app.waitUntil(() => !!app.menu(), { timeout: 5000 });
  const labels = (app.menu() ?? []).map((entry) => entry.label);
  expect(labels.some((label) => label.startsWith("优先级 > "))).toBe(true);
  expect(labels.some((label) => label.startsWith("速度限制 > "))).toBe(true);
  expect(labels).toContain("复制链接");
  await app.chooseMenuItem("优先级 > 高");
  await app.waitUntil(() => storedItems(app)[0]?.priority === "high", { timeout: 8000 });
  await app.rightClick("text:clip.mp4");
  await app.waitUntil(() => !!app.menu(), { timeout: 5000 });
  await app.chooseMenuItem("速度限制 > 256 KB/s");
  await app.waitUntil(() => storedItems(app)[0]?.limitKb === 256, { timeout: 8000 });
});

test("a dropped .torrent says aria2c is what it needs", async () => {
  const app = await inApp(STUB);
  await app.dropFiles("id:app-root", ["file:///tmp/downloader-nsh-demo.torrent"]);
  await app.waitUntil(() => app.texts().some((text) => text.includes("种子文件需要 aria2c")), {
    timeout: 8000,
  });
});

test("the scheduler keeps its start time and switch", async () => {
  const app = await inApp(STUB);
  await app.press("id:nav-settings");
  await app.waitFor("id:settings-close", { timeout: 5000 });
  await app.press("id:settings-nav-scheduler");
  await app.waitFor("id:scheduler-start", { timeout: 5000 });
  await app.clear("id:scheduler-start");
  await app.type("id:scheduler-start", "10:30");
  await app.submit("id:scheduler-start");
  await app.press("id:scheduler-enabled");
  await app.waitUntil(
    () => {
      const settings = storedSettings(app) as {
        scheduler?: { enabled?: boolean; start?: string };
      };
      return settings.scheduler?.enabled === true && settings.scheduler?.start === "10:30";
    },
    { timeout: 8000 },
  );
});

test("the list keeps a speed column in a window narrower than 1280", async () => {
  const app = await inApp(STUB);
  await app.setViewport(1100, 900);
  await app.waitFor("text:没有下载任务", { timeout: 5000 });
  expect(app.shows("text:速度")).toBe(true);
});

test("browser integration offers the extension archive and its address", async () => {
  const app = await inApp(STUB);
  await app.press("label:浏览器集成");
  await app.waitFor("id:browser-extension-download", { timeout: 5000 });
  await app.waitUntil(
    () => app.texts().some((text) => text.includes("releases/latest/download/Downloader-extension.zip")),
    { timeout: 5000 },
  );

  await app.press("id:browser-extension-copy");
  await app.waitUntil(() => (app.clipboard() ?? "").includes("Downloader-extension.zip"), { timeout: 5000 });

  await app.press("id:browser-extension-download");
  if (hasExtensionArchive()) {
    // `tools/build-extension.sh` ran first: the bundled archive is written out.
    await app.waitUntil(() => app.texts().some((text) => text.startsWith("已保存到")), { timeout: 5000 });
  } else {
    // A plain checkout ships no archive: the button opens the release download.
    await app.waitUntil(() => app.openedUrls().some((url) => url.includes("Downloader-extension.zip")), {
      timeout: 5000,
    });
  }
});

/** A stored row, shaped as `store.ts` writes it. */
function item(id: string, status: string, changes: Record<string, unknown> = {}) {
  return {
    id,
    url: `https://example.com/${id}.mp4`,
    filename: `${id}.mp4`,
    dir: "/tmp",
    kind: "video",
    category: "video",
    status,
    total: 100,
    received: 100,
    offset: 0,
    speed: 0,
    error: null,
    phase: null,
    engine: null,
    playlist: null,
    torrent: false,
    torrentFile: null,
    referer: null,
    headers: [],
    description: "",
    priority: "normal",
    limitKb: null,
    createdAt: 0,
    startedAt: null,
    finishedAt: null,
    ...changes,
  };
}

function collectNodes(
  node: AccessibilityNode | null | undefined,
  match: (node: AccessibilityNode) => boolean,
  out: AccessibilityNode[] = [],
): AccessibilityNode[] {
  if (!node) return out;
  if (match(node)) out.push(node);
  for (const child of node.children) collectNodes(child, match, out);
  return out;
}

function groupHeaders(app: App): string[] {
  return collectNodes(app.accessibility(), (node) => node.role === "header" && node.level === 2).map((node) => node.name);
}

function checkboxes(app: App): AccessibilityNode[] {
  return collectNodes(app.accessibility(), (node) => node.role === "checkbox");
}

test("the all view groups rows in order and leaves out empty groups", async () => {
  const app = await inApp(STUB, undefined, [
    item("c", "canceled", { createdAt: 4 }),
    item("d", "done", { createdAt: 3, finishedAt: 3 }),
    item("f", "failed", { createdAt: 2, error: "文件不存在" }),
    item("p", "paused", { createdAt: 1 }),
  ]);
  await app.waitUntil(() => groupHeaders(app).length === 4, { timeout: 5000 });
  expect(groupHeaders(app)).toEqual(["已暂停 1", "失败 1", "已完成 1", "已取消 1"]);
});

test("a search narrows the rows but the summary counts the whole queue", async () => {
  const app = await inApp(STUB, undefined, [item("p", "paused"), item("f", "failed")]);
  await app.waitUntil(() => app.texts().includes("暂停 1"), { timeout: 5000 });
  await app.type("id:search-input", "zzz");
  await app.waitFor("text:没有匹配的下载", { timeout: 5000 });
  expect(app.texts()).toContain("暂停 1");
  expect(app.texts()).toContain("失败 1");
});

test("a finished row holds its place for a moment before joining 已完成", async () => {
  const slow = async () => {
    await new Promise((resolve) => setTimeout(resolve, 400));
    return OK_RESPONSE;
  };
  const app = await inApp({
    "HEAD http://files.test/clip.mp4": slow,
    "GET http://files.test/clip.mp4": async () => {
      await new Promise((resolve) => setTimeout(resolve, 400));
      return { ...OK_RESPONSE, body: "x".repeat(2048) };
    },
  });
  await addLink(app, "http://files.test/clip.mp4");
  await app.waitUntil(() => app.count("text:已完成") >= 2, { timeout: 10000 });
  expect(app.count("text:已完成 1")).toBe(0);
  await app.waitUntil(() => app.count("text:已完成 1") === 1, { timeout: 5000 });
});

test("the arrow keys move the list cursor and Enter opens the details of the second row", async () => {
  const app = await inApp(STUB, undefined, [item("a", "paused", { createdAt: 1 }), item("b", "paused", { createdAt: 2 })]);
  await app.waitUntil(() => app.count("text:a.mp4") === 1, { timeout: 5000 });
  await app.press("text:b.mp4");
  await app.keyboard.press("down");
  await app.keyboard.press("enter");
  await app.waitFor("label:关闭详细信息", { timeout: 5000 });
  const texts = app.texts();
  expect(texts).toContain("https://example.com/a.mp4");
  const labels = ["来源", "保存到", "引擎", "优先级", "添加"];
  const positions = labels.map((label) => texts.indexOf(label));
  for (let index = 0; index < positions.length; index++) {
    expect(positions[index]).toBeGreaterThan(positions[index - 1] ?? -1);
  }
});

test("Cmd+A checks every row and Escape clears the selection", async () => {
  const app = await inApp(STUB, undefined, [item("a", "paused", { createdAt: 1 }), item("b", "paused", { createdAt: 2 })]);
  await app.waitUntil(() => checkboxes(app).length === 2, { timeout: 5000 });
  await app.press("text:b.mp4");
  await app.keyboard.press("mod+a");
  await app.waitUntil(() => checkboxes(app).every((node) => node.checked === "true"), { timeout: 5000 });
  await app.keyboard.press("escape");
  await app.waitUntil(() => checkboxes(app).every((node) => node.checked === "false"), { timeout: 5000 });
});

test("the list keys stop working once the search field takes focus", async () => {
  const app = await inApp(STUB, undefined, [item("a", "paused")]);
  await app.waitUntil(() => app.count("text:a.mp4") === 1, { timeout: 5000 });
  await app.press("text:a.mp4");
  await app.type("id:search-input", "z");
  await app.keyboard.press("enter");
  await app.wait(300);
  expect(app.count("label:关闭详细信息")).toBe(0);
});

test("the layout drops the sidebar, source, volume and eta at their breakpoints", async () => {
  const app = await inApp(STUB, undefined, [item("a", "paused", { total: 1024000, received: 0 })]);
  await app.waitUntil(() => app.count("text:a.mp4") === 1, { timeout: 5000 });
  await app.press("text:a.mp4");
  await app.keyboard.press("enter");
  await app.waitFor("label:关闭详细信息", { timeout: 5000 });

  // The table header repeats 已接收 and 剩余, so the details pane adds one to each.
  expect(app.count("text:调度器")).toBe(1);
  expect(app.count("text:example.com · 视频")).toBe(1);
  expect(app.count("text:已接收")).toBe(2);
  expect(app.count("text:剩余")).toBe(2);

  await app.setViewport(1023, 900);
  await app.waitUntil(() => app.count("text:调度器") === 0, { timeout: 5000 });
  expect(app.count("text:已接收")).toBe(2);

  await app.setViewport(768, 900);
  await app.waitUntil(() => app.count("text:example.com · 视频") === 1, { timeout: 5000 });

  await app.setViewport(767, 900);
  await app.waitUntil(() => app.count("text:example.com · 视频") === 0, { timeout: 5000 });

  await app.setViewport(700, 900);
  await app.waitUntil(() => app.count("text:已接收") === 2, { timeout: 5000 });

  await app.setViewport(699, 900);
  await app.waitUntil(() => app.count("text:已接收") === 1, { timeout: 5000 });

  await app.setViewport(1280, 900);
  await app.waitUntil(() => app.count("text:剩余") === 2, { timeout: 5000 });
  await app.setViewport(1279, 900);
  await app.waitUntil(() => app.count("text:剩余") === 1, { timeout: 5000 });
});

test("a row that has not received anything yet shows the total it aims for", async () => {
  const app = await inApp(STUB, undefined, [item("a", "paused", { total: 1024000, received: 0 })]);
  await app.waitUntil(() => app.texts().includes("1000 KB"), { timeout: 5000 });
  expect(app.texts().some((text) => text.startsWith("0 B /"))).toBe(false);
});

test("the more menu clears finished records", async () => {
  const app = await inApp(STUB, undefined, [
    item("d", "done", { createdAt: 1, finishedAt: 1 }),
    item("p", "paused", { createdAt: 2 }),
  ]);
  await app.waitUntil(() => app.count("text:d.mp4") === 1, { timeout: 5000 });
  await app.press("id:menu-more");
  await app.waitFor("text:清除记录", { timeout: 5000 });
  await app.press("text:清除记录");
  await app.waitUntil(() => storedItems(app).length === 1, { timeout: 8000 });
  expect(app.count("text:d.mp4")).toBe(0);
  expect(app.count("text:p.mp4")).toBe(1);
  await app.waitUntil(() => app.texts().includes("已清除 1 条记录"), { timeout: 5000 });
});

test("only the header shows a total speed", async () => {
  const app = await inApp(STUB, undefined, [item("p", "paused")]);
  await app.waitUntil(() => app.count("text:p.mp4") === 1, { timeout: 5000 });
  expect(app.texts().filter((text) => text === "0 B/s")).toHaveLength(1);
});

test("a file dropped on a category view switches to all downloads and clears the search", async () => {
  const disk = new Map([["/tmp/links.txt", 10]]);
  const fs = fakeFs(disk);
  fs["fs/promises"].readFile = () => "http://files.test/clip.mp4";
  const app = await inApp(STUB, undefined, [], { "fs/promises": fs["fs/promises"] }, disk);
  await app.waitFor("text:没有下载任务", { timeout: 5000 });
  await app.press("id:nav-category-audio");
  await app.waitFor("text:还没有音乐下载", { timeout: 5000 });
  await app.type("id:search-input", "zzz");
  await app.waitFor("text:没有匹配的下载", { timeout: 5000 });
  await app.dropFiles("id:app-root", ["file:///tmp/links.txt"]);
  await app.waitUntil(() => app.value("id:search-input") === "" && app.count("text:clip.mp4") > 0, {
    timeout: 15000,
  });
});
