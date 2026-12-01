import { platform } from "nsh";
import { expect, test } from "nsh/test";
import { aria2Triple, powerShellCommand, powerShellScript, shellCommand, windowsShellCommand } from "./lib/aria2";
import { filePathFromUrl, openerFor } from "./lib/paths";
import { joinPartsScript, parseDash, parseHls, pickVariant } from "./lib/playlist";
import {
  extractUrls,
  magnetInfo,
  magnetWithTrackers,
  normalizeMagnet,
  normalizeProxy,
  normalizeUrl,
} from "./lib/urls";
import { Aria2Progress, parseAria2Summary, shouldRestart } from "./lib/transfer";
import { SpeedMeter } from "./lib/speed";
import { parseGnomeProxy, parseKdeProxy, parseScutilProxy, parseWindowsProxy } from "./lib/systemProxy";
import { formatSpeed, formatVolume } from "./lib/format";
import { advance, samplesFor, type History } from "./lib/history";
import { sparklinePoints } from "./lib/sparkline";
import {
  arrangeRows,
  categoryOfKind,
  groupOf,
  inScheduleWindow,
  isTorrentUrl,
  kindBadge,
  kindOfName,
  speedLimitKb,
  speedModeLabel,
  validClock,
  type Item,
  type Status,
} from "./model";

test("a proxy takes a bare host:port, a scheme, and refuses a value with no port", () => {
  expect(normalizeProxy("127.0.0.1:7890")).toBe("http://127.0.0.1:7890");
  expect(normalizeProxy("  socks5://127.0.0.1:1080 ")).toBe("socks5://127.0.0.1:1080");
  expect(normalizeProxy("http://proxy.example.com:8080/")).toBe("http://proxy.example.com:8080");
  expect(normalizeProxy("")).toBe("");
  expect(normalizeProxy("nonsense")).toBe("");
  expect(normalizeProxy("ftp://127.0.0.1:21")).toBe("");
});

test("a magnet link keeps its parameters and yields a name and hash", () => {
  const magnet =
    "magnet:?xt=urn:btih:ABCDEF0123456789ABCDEF0123456789ABCDEF01&dn=Ubuntu%2024.04%20ISO&tr=udp%3A%2F%2Ftracker.example%3A1337";
  expect(normalizeMagnet(magnet)).toBe(magnet);
  expect(normalizeMagnet("https://example.com/a.mp4")).toBe(null);
  const info = magnetInfo(magnet);
  expect(info.name).toBe("Ubuntu 24.04 ISO");
  expect(info.hash).toBe("abcdef0123456789abcdef0123456789abcdef01");
  expect(magnetWithTrackers(magnet)).toBe(magnet);
});

test("a magnet without a name falls back to its hash, and gets trackers added", () => {
  const bare = "magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567";
  expect(magnetInfo(bare).name).toBe("torrent-01234567");
  const withTrackers = magnetWithTrackers(bare);
  expect(withTrackers.startsWith(bare)).toBe(true);
  expect(withTrackers.includes("&tr=udp%3A%2F%2Ftracker.opentrackr.org")).toBe(true);
});

test("links in a text include magnets and http links, without duplicates", () => {
  const text = [
    "https://example.com/a.mp4",
    "magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567",
    "https://example.com/a.mp4",
    "example.org/b.zip",
  ].join("\n");
  const found = extractUrls(text);
  expect(found.length).toBe(3);
  expect(found[0]).toBe("https://example.com/a.mp4");
  expect(found[1].startsWith("magnet:?")).toBe(true);
  expect(found[2]).toBe("https://example.org/b.zip");
});

test("a non-web scheme is not a download link", () => {
  expect(normalizeUrl("ftp://example.com/a.mp4")).toBe(null);
  expect(normalizeUrl("javascript:alert(1)")).toBe(null);
  expect(normalizeUrl("file:///etc/passwd")).toBe(null);
});

test("aria2's summary line gives progress for a torrent", () => {
  const tick = parseAria2Summary("[#2089b0 44MiB/190MiB(23%) CN:15 DL:9.9MiB ETA:14s]");
  expect(tick?.received).toBe(44 * 1024 * 1024);
  expect(tick?.total).toBe(190 * 1024 * 1024);
  expect(Math.abs((tick?.speed ?? 0) - 9.9 * 1024 * 1024)).toBeLessThan(1024);
  expect(parseAria2Summary("no progress here")).toBe(null);
  const small = parseAria2Summary("[#abc123 512KiB/1.5MiB(33%) CN:2 DL:128KiB]");
  expect(small?.received).toBe(512 * 1024);
  expect(small?.total).toBe(Math.round(1.5 * 1024 * 1024));
});

test("aria2's summary is the byte count, not the sparse file on disk", () => {
  const progress = new Aria2Progress();
  expect(progress.accept(parseAria2Summary("[#abc123 0B/0B(0%) CN:0 DL:0B]"))).toBe(null);
  const tick = progress.accept(parseAria2Summary("[#abc123 208KiB/512KiB(40%) CN:1 DL:8KiB]"));
  expect(tick).toEqual({ received: 208 * 1024, total: 512 * 1024 });
  // The file on disk already reads 507,904 bytes (97%) when only 40% has arrived.
  expect(progress.finish(507904, false, 0)).toEqual(tick);
  expect(progress.finish(507904, true, 0)).toEqual({ received: 512 * 1024, total: 512 * 1024 });
});

test("without a summary line, the file on disk is the fallback", () => {
  const progress = new Aria2Progress();
  expect(progress.finish(0, false, 0)).toBe(null);
  expect(progress.finish(4096, false, 0)).toEqual({ received: 4096, total: 0 });
  expect(progress.finish(4096, true, 8192)).toEqual({ received: 8192, total: 8192 });
});

test("a .torrent file and a magnet are recognised as BitTorrent", () => {
  expect(kindOfName("debian-13.torrent")).toBe("torrent");
  expect(kindBadge("torrent")).toBe("BT");
});

test("file kinds map to the smart file manager's categories", () => {
  expect(kindOfName("movie.mp4")).toBe("video");
  expect(categoryOfKind(kindOfName("movie.mp4"))).toBe("video");
  expect(categoryOfKind(kindOfName("song.flac"))).toBe("audio");
  expect(categoryOfKind(kindOfName("manual.pdf"))).toBe("document");
  expect(categoryOfKind(kindOfName("setup.dmg"))).toBe("program");
  expect(categoryOfKind(kindOfName("bundle.tar.gz"))).toBe("archive");
  expect(categoryOfKind(kindOfName("anything.bin"))).toBe("other");
});

test("FDM traffic modes turn into KB/s caps, and custom uses the typed value", () => {
  expect(speedLimitKb("unlimited", 999)).toBe(0);
  expect(speedLimitKb("low", 0)).toBe(64);
  expect(speedLimitKb("medium", 0)).toBe(512);
  expect(speedLimitKb("high", 0)).toBe(2048);
  expect(speedLimitKb("custom", 1234)).toBe(1234);
  expect(speedModeLabel("custom")).toBe("自定义");
});

test("the scheduler window handles daytime, overnight and a closed range", () => {
  expect(inScheduleWindow("09:00", "18:00", 9 * 60)).toBe(true);
  expect(inScheduleWindow("09:00", "18:00", 18 * 60)).toBe(false);
  expect(inScheduleWindow("22:00", "06:00", 23 * 60)).toBe(true);
  expect(inScheduleWindow("22:00", "06:00", 5 * 60)).toBe(true);
  expect(inScheduleWindow("22:00", "06:00", 12 * 60)).toBe(false);
  expect(inScheduleWindow("09:00", "09:00", 9 * 60)).toBe(false);
  expect(validClock("7:05")).toBe(true);
  expect(validClock("24:00")).toBe(false);
});

test("a .torrent URL and a local torrent file are both BitTorrent", () => {
  expect(isTorrentUrl("https://example.com/debian.torrent")).toBe(true);
  expect(isTorrentUrl("https://example.com/debian.iso")).toBe(false);
  expect(kindOfName("debian.torrent")).toBe("torrent");
});

test("a bundled aria2c picks the sidecar for the running desktop", () => {
  expect(aria2Triple("macos", "aarch64")).toBe("macos-arm64");
  expect(aria2Triple("macos", "x86_64")).toBe("macos-x86_64");
  expect(aria2Triple("linux", "aarch64")).toBe("linux-arm64");
  expect(aria2Triple("linux", "x86_64")).toBe("linux-x86_64");
  expect(aria2Triple("windows", "aarch64")).toBe("windows-arm64");
  expect(aria2Triple("windows", "x86_64")).toBe("windows-x86_64");
  expect(aria2Triple("web", "aarch64")).toBe(null);
  expect(aria2Triple("ios", "aarch64")).toBe(null);
  expect(aria2Triple("macos", "mips")).toBe(null);
});

test("the bundled aria2c starts through a shell the manifest can grant", () => {
  const command = shellCommand("/Applications/Downloader.app/aria2c", ["--version"]);
  if (platform.os === "windows") {
    expect(command.command).toBe("powershell.exe");
    expect(command.args.slice(0, 3)).toEqual(["-NoProfile", "-NonInteractive", "-EncodedCommand"]);
  } else {
    expect(command.command).toBe("sh");
    expect(command.args).toEqual(["-c", '"$0" "$@"', "/Applications/Downloader.app/aria2c", "--version"]);
  }
});

test("Windows gets the whole command line as one encoded argument, so no shell parses it again", () => {
  const path = "C:\\Users\\Ann Lee\\AppData\\Roaming\\dev.nsh.downloader\\engines\\windows-x86_64\\aria2c.exe";
  const args = ["--dir=C:\\Users\\Ann Lee\\Downloads", "--header=Referer: https://a.test/?q=1&b=2", "https://a.test/a%20b%20c.iso"];
  const command = windowsShellCommand(path, args);
  expect(command.command).toBe("powershell.exe");
  // Base64 has no quotes, spaces or percent signs: every layer below passes it through unchanged.
  const encoded = command.args[command.args.length - 1] ?? "";
  expect(/^[A-Za-z0-9+/=]+$/.test(encoded)).toBe(true);

  const script = powerShellScript(path, args);
  expect(script.includes(`'${path}'`)).toBe(true);
  expect(script.includes(`'${args[0]}'`)).toBe(true);
  expect(script.includes(`'${args[2]}'`)).toBe(true);
  expect(script.includes("exit $code")).toBe(true);
  // nsh gives the child no PATHEXT, and PowerShell then calls the .exe a document.
  expect(script.includes("$env:PATHEXT = ")).toBe(true);
  // `%` and `&` reach aria2c as typed instead of being expanded (cmd) or split (a shell).
  const decoded = atob(encoded);
  let utf16 = "";
  for (let index = 0; index + 1 < decoded.length; index += 2) {
    utf16 += String.fromCharCode(decoded.charCodeAt(index) | (decoded.charCodeAt(index + 1) << 8));
  }
  expect(utf16).toBe(script);
});

test("a PowerShell argument keeps its text when it contains a quote", () => {
  expect(powerShellScript("C:\\it's\\aria2c.exe", [])).toBe(
    "$env:PATHEXT = '.COM;.EXE;.BAT;.CMD'\n& 'C:\\it''s\\aria2c.exe'\n$code = $LASTEXITCODE\nif ($null -eq $code) { exit 1 } else { exit $code }",
  );
});

test("an asset URL becomes a path a Windows fs grant matches", () => {
  if (platform.os !== "windows") return;
  const path = filePathFromUrl("file:///C:/Users/Ann%20Lee/aria2c.exe");
  expect(path.startsWith("C:/") || path.startsWith("C:\\")).toBe(true);
  expect(path.endsWith("aria2c.exe")).toBe(true);
});

test("speed comes from ticks closer together than the smoothing gap", () => {
  const meter = new SpeedMeter(0, 0);
  expect(meter.sample(0, 0)).toBe(0);
  // A 300 ms poll is under the 400 ms gap; the next sample covers the whole 600 ms.
  expect(meter.sample(256 * 1024, 300)).toBe(0);
  const steady = meter.sample(512 * 1024, 600);
  expect(Math.round(steady)).toBe(Math.round((512 * 1024) / 0.6));

  const faster = meter.sample(1536 * 1024, 1200);
  expect(Math.round(faster)).toBe(Math.round(steady * 0.6 + ((1024 * 1024) / 0.6) * 0.4));

  // No new bytes: the reading decays instead of holding the old rate.
  expect(meter.sample(1536 * 1024, 1800)).toBeLessThan(faster);
});

test("a stalled transfer reads 0 B/s rather than a dash", () => {
  expect(formatSpeed(0)).toBe("0 B/s");
  expect(formatSpeed(0.4)).toBe("0 B/s");
  expect(formatSpeed(Number.NaN)).toBe("0 B/s");
  expect(formatSpeed(1536)).toBe("1.50 KB/s");
});

test("the list volume shares one unit so it stays on one line", () => {
  expect(formatVolume(3006477107, 4294967296)).toBe("2.80 / 4.00 GB · 70%");
  expect(formatVolume(512, 1024)).toBe("512 B / 1.00 KB · 50%");
  expect(formatVolume(0, 4294967296)).toBe("4.00 GB");
  expect(formatVolume(0, 0)).toBe("—");
});

test("a macOS system proxy is the enabled HTTPS, HTTP or SOCKS entry", () => {
  const scutil = [
    "<dictionary> {",
    "  ExceptionsList : <array> {",
    "    0 : *.local",
    "    1 : 127.0.0.1",
    "  }",
    "  HTTPEnable : 1",
    "  HTTPPort : 7890",
    "  HTTPProxy : 127.0.0.1",
    "  HTTPSEnable : 1",
    "  HTTPSPort : 7891",
    "  HTTPSProxy : 127.0.0.1",
    "  ProxyAutoConfigEnable : 0",
    "  SOCKSEnable : 0",
    "}",
  ].join("\n");
  expect(parseScutilProxy(scutil)).toBe("http://127.0.0.1:7891");
  const socks = ["SOCKSEnable : 1", "SOCKSPort : 1080", "SOCKSProxy : 127.0.0.1", "HTTPEnable : 0"].join("\n");
  expect(parseScutilProxy(socks)).toBe("socks5://127.0.0.1:1080");
  expect(parseScutilProxy("HTTPEnable : 0")).toBe("");
});

test("a Windows system proxy is the bare host:port or the https entry", () => {
  expect(parseWindowsProxy("127.0.0.1:7890")).toBe("http://127.0.0.1:7890");
  expect(parseWindowsProxy("http=127.0.0.1:7890;https=127.0.0.1:7891;ftp=127.0.0.1:7890")).toBe(
    "http://127.0.0.1:7891",
  );
  expect(parseWindowsProxy("socks=127.0.0.1:1080")).toBe("socks5://127.0.0.1:1080");
  expect(parseWindowsProxy("")).toBe("");
});

test("GNOME's manual proxy uses HTTP, then SOCKS, and nothing outside manual", () => {
  expect(parseGnomeProxy("'manual'", "'127.0.0.1'", "7890", "''", "0")).toBe("http://127.0.0.1:7890");
  expect(parseGnomeProxy("'manual'", "''", "0", "'127.0.0.1'", "1080")).toBe("socks5://127.0.0.1:1080");
  expect(parseGnomeProxy("'none'", "'127.0.0.1'", "7890", "''", "0")).toBe("");
});

test("KDE's kioslaverc is read only in manual proxy mode", () => {
  const manual = "[Proxy Settings]\nProxyType=1\nhttpProxy=http://127.0.0.1:7890\nhttpsProxy=http://127.0.0.1:7891\n";
  expect(parseKdeProxy(manual)).toBe("http://127.0.0.1:7891");
  expect(parseKdeProxy("[Proxy Settings]\nProxyType=1\nsocksProxy=socks://127.0.0.1:1080\n")).toBe(
    "socks5://127.0.0.1:1080",
  );
  expect(parseKdeProxy("[Proxy Settings]\nProxyType=0\nhttpProxy=http://127.0.0.1:7890\n")).toBe("");
});

test("a master playlist keeps its highest-bandwidth variant", () => {
  const master = [
    "#EXTM3U",
    "#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360",
    "low/index.m3u8",
    "#EXT-X-STREAM-INF:BANDWIDTH=2400000,RESOLUTION=1280x720",
    "high/index.m3u8",
    "",
  ].join("\n");
  expect(pickVariant("https://cdn.test/hls/master.m3u8", master)).toBe("https://cdn.test/hls/high/index.m3u8");
});

test("an AES-128 media playlist keeps its key, IV and media sequence", () => {
  const media = [
    "#EXTM3U",
    "#EXT-X-VERSION:3",
    "#EXT-X-TARGETDURATION:4",
    "#EXT-X-MEDIA-SEQUENCE:7",
    '#EXT-X-KEY:METHOD=AES-128,URI="keys/key.bin",IV=0x000102030405060708090a0b0c0d0e0f',
    "#EXTINF:4.0,",
    "seg7.ts",
    "#EXTINF:4.0,",
    "seg8.ts",
    "#EXT-X-ENDLIST",
    "",
  ].join("\n");
  const plan = parseHls("https://cdn.test/hls/enc/index.m3u8", media);
  expect(plan.segments).toEqual([
    {
      url: "https://cdn.test/hls/enc/seg7.ts",
      key: {
        method: "AES-128",
        uri: "https://cdn.test/hls/enc/keys/key.bin",
        iv: new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15]),
      },
      sequence: 7,
    },
    {
      url: "https://cdn.test/hls/enc/seg8.ts",
      key: {
        method: "AES-128",
        uri: "https://cdn.test/hls/enc/keys/key.bin",
        iv: new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15]),
      },
      sequence: 8,
    },
  ]);
});

test("a DASH timeline yields every segment of its highest video representation", () => {
  const mpd = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static" mediaPresentationDuration="PT12S">',
    "  <Period>",
    '    <AdaptationSet mimeType="video/mp4" segmentAlignment="true">',
    '      <SegmentTemplate timescale="90000" startNumber="1"',
    '        initialization="v/$RepresentationID$/init-$RepresentationID$.mp4"',
    '        media="v/$RepresentationID$/seg-$Number$.m4s">',
    "        <SegmentTimeline>",
    '          <S t="0" d="180000" r="2"/>',
    '          <S d="90000"/>',
    "        </SegmentTimeline>",
    "      </SegmentTemplate>",
    '      <Representation id="v0" bandwidth="500000" width="640" height="360"/>',
    '      <Representation id="v1" bandwidth="2400000" width="1280" height="720"/>',
    "    </AdaptationSet>",
    '    <AdaptationSet mimeType="audio/mp4">',
    '      <SegmentTemplate timescale="48000" startNumber="1"',
    '        initialization="a/$RepresentationID$/init.mp4"',
    '        media="a/$RepresentationID$/seg-$Number$.m4s">',
    '        <SegmentTimeline><S t="0" d="192000" r="2"/></SegmentTimeline>',
    "      </SegmentTemplate>",
    '      <Representation id="a0" bandwidth="128000"/>',
    "    </AdaptationSet>",
    "  </Period>",
    "</MPD>",
  ].join("\n");
  const plan = parseDash("https://cdn.test/mpd/manifest.mpd", mpd);
  expect(plan.initSegment).toBe("https://cdn.test/mpd/v/v1/init-v1.mp4");
  expect(plan.segments.map((segment) => segment.url)).toEqual([
    "https://cdn.test/mpd/v/v1/seg-1.m4s",
    "https://cdn.test/mpd/v/v1/seg-2.m4s",
    "https://cdn.test/mpd/v/v1/seg-3.m4s",
    "https://cdn.test/mpd/v/v1/seg-4.m4s",
  ]);
});

test("a DASH timeline that repeats to the end refuses instead of keeping one segment", () => {
  const mpd = [
    "<MPD><Period><AdaptationSet>",
    '<SegmentTemplate media="s-$Number$.m4s">',
    '<SegmentTimeline><S t="0" d="4" r="-1"/></SegmentTimeline>',
    "</SegmentTemplate>",
    '<Representation id="v" bandwidth="1"/>',
    "</AdaptationSet></Period></MPD>",
  ].join("");
  expect(() => parseDash("https://cdn.test/x.mpd", mpd)).toThrow('r="-1"');
});

test("a DASH period duration is read as ISO-8601, not as its digits", () => {
  // PT1H2M3S is 3723 s; stripping to "123" kept ~3% of the segments.
  const mpd = [
    '<MPD><Period duration="PT1H2M3S"><AdaptationSet>',
    '<SegmentTemplate timescale="1" startNumber="1" media="s-$Number$.m4s" duration="6"/>',
    '<Representation id="v" bandwidth="1"/>',
    "</AdaptationSet></Period></MPD>",
  ].join("");
  const plan = parseDash("https://cdn.test/x.mpd", mpd);
  expect(plan.segments.length).toBe(621);
  expect(plan.segments.at(-1)?.url).toBe("https://cdn.test/s-621.m4s");
  // A manifest that writes plain seconds still counts them as seconds.
  const bare = mpd.replace("PT1H2M3S", "93");
  expect(parseDash("https://cdn.test/x.mpd", bare).segments.length).toBe(16);
});

test("Windows joins HLS parts without cmd reading the path again", () => {
  const partsDir = "C:\\Users\\A & B\\out\\.v.mp4.parts";
  const outPath = "C:\\Users\\A & B\\out\\x&calc&x.pdf";
  const script = joinPartsScript(partsDir, outPath);
  expect(script.includes(`-LiteralPath '${partsDir}'`)).toBe(true);
  expect(script.includes(`'${outPath}'`)).toBe(true);
  expect(script.includes("cmd")).toBe(false);
  const command = powerShellCommand(script);
  expect(command.command).toBe("powershell.exe");
  expect(command.args.slice(0, 3)).toEqual(["-NoProfile", "-NonInteractive", "-EncodedCommand"]);
});

test("a failed transfer restarts once when the server keeps refusing ranges", () => {
  // aria2 says 8 ("服务器不支持断点续传") and never mentions "range" in the text.
  expect(shouldRestart(0, "aria2", 8, "服务器不支持断点续传")).toBe(true);
  expect(shouldRestart(0, "aria2", 6, "HTTP 416")).toBe(true);
  expect(shouldRestart(0, "curl", 33, "服务器返回错误")).toBe(true);
  // Only once: a second failure is reported, not retried forever.
  expect(shouldRestart(1, "aria2", 8, "服务器不支持断点续传")).toBe(false);
  expect(shouldRestart(0, "aria2", 3, "资源不存在（404）")).toBe(false);
  expect(shouldRestart(0, "curl", 22, "HTTP 404")).toBe(false);
});

test("a Windows download opens with explorer, the path kept as one argument", () => {
  // The server names the file: `&` would start a second command through a shell.
  const path = 'C:\\Users\\A & B\\x&calc&x.pdf';
  expect(openerFor("windows", path)).toEqual({ command: "explorer.exe", args: [path] });
  expect(openerFor("macos", "/Users/a/x & y.pdf")).toEqual({ command: "open", args: ["/Users/a/x & y.pdf"] });
  expect(openerFor("linux", "/home/a/x.pdf")).toEqual({ command: "xdg-open", args: ["/home/a/x.pdf"] });
});

function download(id: string, status: Status, changes: Partial<Item> = {}): Item {
  return {
    id,
    url: `https://example.com/${id}.mp4`,
    filename: `${id}.mp4`,
    dir: "/tmp",
    kind: "video",
    category: "video",
    status,
    total: 100,
    received: 0,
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

test("history appends one sample per running tick and keeps the last 60", () => {
  let history: History = new Map();
  for (let tick = 0; tick < 70; tick++) {
    history = advance(history, [download("a", "running", { speed: tick, received: tick })]);
  }
  const samples = samplesFor(history, "a");
  expect(samples.length).toBe(60);
  expect(samples[0]).toBe(10);
  expect(samples.at(-1)).toBe(69);
});

test("a received count that goes backwards restarts the curve", () => {
  let history = advance(new Map(), [download("a", "running", { speed: 1, received: 100 })]);
  history = advance(history, [download("a", "running", { speed: 2, received: 200 })]);
  expect(samplesFor(history, "a")).toEqual([1, 2]);
  history = advance(history, [download("a", "running", { speed: 3, received: 0 })]);
  expect(samplesFor(history, "a")).toEqual([3]);
});

test("a paused row freezes its curve, and a continuing resume appends to it", () => {
  let history = advance(new Map(), [download("a", "running", { speed: 4, received: 100 })]);
  history = advance(history, [download("a", "paused", { speed: 0, received: 100 })]);
  expect(samplesFor(history, "a")).toEqual([4]);
  history = advance(history, [download("a", "running", { speed: 5, received: 100 })]);
  expect(samplesFor(history, "a")).toEqual([4, 5]);
});

test("queued and preparing keep the record; paused and failed do not move it", () => {
  let history = advance(new Map(), [download("a", "running", { speed: 7, received: 10 })]);
  for (const status of ["queued", "preparing", "paused", "failed"] as Status[]) {
    history = advance(history, [download("a", status, { speed: 0, received: 20 })]);
    expect(samplesFor(history, "a")).toEqual([7]);
    expect(history.get("a")?.received).toBe(10);
  }
});

test("done and canceled drop the record, and so does a removed id", () => {
  const running = advance(new Map(), [download("a", "running", { speed: 1, received: 1 })]);
  expect(samplesFor(advance(running, [download("a", "done")]), "a")).toEqual([]);
  expect(samplesFor(advance(running, [download("a", "canceled")]), "a")).toEqual([]);
  expect(samplesFor(advance(running, []), "a")).toEqual([]);
});

test("a sparkline scales its samples to the peak; an empty one has no points", () => {
  expect(sparklinePoints([], 10, 10)).toEqual([]);
  expect(sparklinePoints([0], 10, 10)).toEqual([
    [0, 10],
    [10, 10],
  ]);
  expect(sparklinePoints([10, 5], 10, 11)).toEqual([
    [0, 1],
    [10, 6],
  ]);
  expect(sparklinePoints([0, 0], 10, 11)).toEqual([
    [0, 11],
    [10, 11],
  ]);
});

test("every status lands in one of six groups", () => {
  expect(groupOf("running")).toBe("running");
  expect(groupOf("queued")).toBe("queued");
  expect(groupOf("preparing")).toBe("queued");
  expect(groupOf("paused")).toBe("paused");
  expect(groupOf("failed")).toBe("failed");
  expect(groupOf("done")).toBe("done");
  expect(groupOf("canceled")).toBe("canceled");
});

test("groups keep their order and their rows' order, and empty ones are hidden", () => {
  const groups = arrangeRows(
    [
      download("done", "done"),
      download("run", "running"),
      download("queue", "queued"),
      download("pause", "paused"),
    ],
    new Map(),
  );
  expect(groups.map((group) => group.group)).toEqual(["running", "queued", "paused", "done"]);
  expect(groups[0].items.map((item) => item.id)).toEqual(["run"]);
});

test("a row that just finished stays in the group it came from", () => {
  const groups = arrangeRows([download("a", "done")], new Map([["a", "running"]]));
  expect(groups.length).toBe(1);
  expect(groups[0].group).toBe("running");
});
