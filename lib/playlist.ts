import { mkdir, stat, writeFile } from "fs/promises";
import { join } from "path";
import { platform } from "os";
import { run } from "process";
import { powerShellCommand } from "./aria2";
import { removeIfPresent } from "./paths";
import { messageOf } from "./probe";
import { requestHeaders, type Outcome, type Transfer, type TransferHooks, type TransferSpec } from "./transfer";

/** One write stays under the runtime's `writeFile` limit. */
const MAX_PART = 7 * 1024 * 1024;
const PARALLEL = 4;

export interface PlaylistSpec extends TransferSpec {
  playlist: "hls" | "dash";
  /** Where the segments are written before they are joined. */
  partsDir: string;
}

function absolute(base: string, path: string): string {
  try {
    return new URL(path, base).toString();
  } catch {
    return path;
  }
}

function textAttribute(line: string, name: string): string | null {
  const match = new RegExp(`${name}=("[^"]*"|[^,]*)`).exec(line);
  return match ? match[1].replace(/^"|"$/g, "") : null;
}

export interface HlsKey {
  method: string;
  uri: string;
  iv: Uint8Array | null;
}

function parseIv(value: string | null): Uint8Array | null {
  if (!value) return null;
  const hex = value.replace(/^0x/i, "").padStart(32, "0").slice(-32);
  const out = new Uint8Array(16);
  for (let index = 0; index < 16; index += 1) out[index] = parseInt(hex.slice(index * 2, index * 2 + 2), 16);
  return out;
}

/** The media playlist a master playlist points at: its highest-bandwidth variant. */
export function pickVariant(playlistUrl: string, text: string): string | null {
  const lines = text.split(/\r?\n/);
  let best: { bandwidth: number; url: string } | null = null;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index].trim();
    if (!line.startsWith("#EXT-X-STREAM-INF")) continue;
    const bandwidth = Number(textAttribute(line, "BANDWIDTH") ?? 0);
    for (let next = index + 1; next < lines.length; next += 1) {
      const candidate = lines[next].trim();
      if (!candidate || candidate.startsWith("#")) continue;
      if (!best || bandwidth > best.bandwidth) best = { bandwidth, url: absolute(playlistUrl, candidate) };
      break;
    }
  }
  return best ? best.url : null;
}

export interface Segment {
  url: string;
  key: HlsKey | null;
  sequence: number;
}

export interface Plan {
  initSegment: string | null;
  segments: Segment[];
}

export function parseHls(playlistUrl: string, text: string): Plan {
  const plan: Plan = { initSegment: null, segments: [] };
  let key: HlsKey | null = null;
  let sequence = 0;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith("#EXT-X-MEDIA-SEQUENCE:")) {
      sequence = Number(line.slice("#EXT-X-MEDIA-SEQUENCE:".length)) || 0;
      continue;
    }
    if (line.startsWith("#EXT-X-KEY:")) {
      const method = textAttribute(line, "METHOD") ?? "NONE";
      const uri = textAttribute(line, "URI");
      key = method !== "NONE" && uri
        ? { method, uri: absolute(playlistUrl, uri), iv: parseIv(textAttribute(line, "IV")) }
        : null;
      continue;
    }
    if (line.startsWith("#EXT-X-MAP:")) {
      const uri = textAttribute(line, "URI");
      if (uri) plan.initSegment = absolute(playlistUrl, uri);
      continue;
    }
    if (line.startsWith("#")) continue;
    plan.segments.push({ url: absolute(playlistUrl, line), key, sequence });
    sequence += 1;
  }
  return plan;
}

function fillTemplate(template: string, values: Record<string, string>): string {
  return template.replace(/\$(\w+)(?:%0(\d+)d)?\$/g, (whole, name: string, width: string | undefined) => {
    const value = values[name];
    if (value === undefined) return whole;
    if (width && name === "Number") return value.padStart(Number(width), "0");
    return value;
  });
}

interface DashRepresentation {
  attributes: string;
  body: string;
  /** The block around it: a `SegmentTemplate` may live on the `AdaptationSet`. */
  context: string;
  bandwidth: number;
}

/** Every `<Representation>`, self-closing or not, with the block it sits in. */
function dashRepresentations(xml: string): DashRepresentation[] {
  const found: DashRepresentation[] = [];
  const collect = (block: string, context: string) => {
    const pattern = /<Representation\b([^>]*?)(\/>|>([\s\S]*?)<\/Representation>)/gi;
    for (let match = pattern.exec(block); match; match = pattern.exec(block)) {
      found.push({
        attributes: match[1],
        body: match[3] ?? "",
        context,
        bandwidth: Number(/bandwidth="([^"]*)"/i.exec(match[1])?.[1] ?? 0),
      });
    }
  };
  const sets = /<AdaptationSet\b([^>]*)>([\s\S]*?)<\/AdaptationSet>/gi;
  for (let set = sets.exec(xml); set; set = sets.exec(xml)) collect(set[2], set[2]);
  if (found.length === 0) collect(xml, xml);
  return found;
}

/**
 * The representation a DASH download keeps: the highest bandwidth. The first
 * one is usually the lowest quality, and a separate audio track carries less
 * bandwidth than any video track.
 */
function pickRepresentation(xml: string): DashRepresentation {
  const found = dashRepresentations(xml);
  let best = found[0];
  if (!best) return { attributes: "", body: xml, context: xml, bandwidth: 0 };
  for (const candidate of found) if (candidate.bandwidth > best.bandwidth) best = candidate;
  return best;
}

/** An ISO-8601 duration (`PT1H2M3S`) in seconds; 0 when it is not one. */
function isoDurationSeconds(value: string): number {
  const text = value.trim();
  // Some manifests write plain seconds, which the old digit strip read the same way.
  if (/^\d+(?:\.\d+)?$/.test(text)) return Number(text);
  const match = /^P(?:(\d+(?:\.\d+)?)D)?(?:T(?:(\d+(?:\.\d+)?)H)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)S)?)?$/i.exec(text);
  if (!match) return 0;
  const [days, hours, minutes, seconds] = match.slice(1).map((part) => Number(part ?? 0));
  return days * 86400 + hours * 3600 + minutes * 60 + seconds;
}

/** A best-effort MPD reader: `SegmentList`, or `SegmentTemplate` with a duration or a timeline. */
export function parseDash(mpdUrl: string, xml: string): Plan {
  const plan: Plan = { initSegment: null, segments: [] };
  const representation = pickRepresentation(xml);
  const attributesOfRepresentation = representation.attributes;
  const body = representation.body || representation.context;

  const values = {
    RepresentationID: /id="([^"]*)"/.exec(attributesOfRepresentation)?.[1] ?? "",
    Bandwidth: /bandwidth="([^"]*)"/.exec(attributesOfRepresentation)?.[1] ?? "",
    Time: "0",
    Number: "1",
  };
  const base =
    /<BaseURL>([^<]+)<\/BaseURL>/i.exec(body)?.[1] ?? /<BaseURL>([^<]+)<\/BaseURL>/i.exec(xml)?.[1] ?? "";
  const mediaBase = base ? absolute(mpdUrl, base.trim()) : mpdUrl;
  // A template may sit on the representation, its adaptation set, or higher.
  const scopes = [body, representation.context, xml];
  const pick = (pattern: RegExp) =>
    scopes.map((text) => pattern.exec(text)).find((match) => match !== null) ?? null;

  const segmentList = pick(/<SegmentList\b[^>]*>([\s\S]*?)<\/SegmentList>/i);
  if (segmentList) {
    const init = /<Initialization\b[^>]*sourceURL="([^"]+)"/i.exec(segmentList[1])?.[1];
    if (init) plan.initSegment = absolute(mediaBase, init);
    const media = /<SegmentURL\b[^>]*media="([^"]+)"/gi;
    for (let match = media.exec(segmentList[1]); match; match = media.exec(segmentList[1])) {
      plan.segments.push({ url: absolute(mediaBase, match[1]), key: null, sequence: plan.segments.length });
    }
    return plan;
  }

  const template = pick(/<SegmentTemplate\b([^>]*)\/?>/i);
  if (!template) return plan;
  const attributes = template[1];
  const init = /initialization="([^"]+)"/i.exec(attributes)?.[1];
  if (init) plan.initSegment = absolute(mediaBase, fillTemplate(init, values));
  const media = /media="([^"]+)"/i.exec(attributes)?.[1];
  if (!media) return plan;

  const startNumber = Number(/startNumber="(\d+)"/i.exec(attributes)?.[1] ?? 1);
  const timescale = Number(/timescale="(\d+)"/i.exec(attributes)?.[1] ?? 1);
  const push = (number: number, time: number) => {
    const url = fillTemplate(media, { ...values, Number: String(number), Time: String(time) });
    plan.segments.push({ url: absolute(mediaBase, url), key: null, sequence: plan.segments.length });
  };

  const timeline = pick(/<SegmentTimeline>([\s\S]*?)<\/SegmentTimeline>/i);
  if (timeline) {
    let time = 0;
    let number = startNumber;
    const steps = /<S\b([^>]*)\/?>/gi;
    for (let match = steps.exec(timeline[1]); match; match = steps.exec(timeline[1])) {
      const duration = Number(/d="(\d+)"/.exec(match[1])?.[1] ?? 0);
      const repeat = Number(/r="(-?\d+)"/.exec(match[1])?.[1] ?? 0);
      const startTime = /t="(\d+)"/.exec(match[1])?.[1];
      if (startTime) time = Number(startTime);
      // `r="-1"` repeats until the period ends: one segment would cut the video short.
      if (repeat < 0) throw new Error('DASH 时间线用 r="-1"（重复到结尾），暂不支持；请用 aria2 或其他工具下载');
      const count = repeat + 1;
      for (let index = 0; index < count && index < 5000; index += 1) {
        push(number, time);
        time += duration;
        number += 1;
      }
    }
    return plan;
  }

  const periodDuration = /<Period\b[^>]*duration="([^"]+)"/.exec(xml)?.[1];
  const segmentDuration = Number(/duration="(\d+)"/.exec(attributes)?.[1] ?? 0);
  // PT1H2M3S is 3723 s, not 123: dropping the letters would keep ~3% of the segments.
  const periodSeconds = periodDuration ? isoDurationSeconds(periodDuration) : 0;
  if (periodSeconds > 0 && segmentDuration > 0) {
    const total = Math.max(1, Math.round((periodSeconds * timescale) / segmentDuration));
    for (let index = 0; index < Math.min(total, 5000); index += 1) push(startNumber + index, 0);
  }
  return plan;
}

async function fetchBytes(
  url: string,
  referer: string | null,
  extra: string[],
  signal: AbortSignal,
): Promise<Uint8Array> {
  const response = await fetch(url, { headers: requestHeaders(referer, extra), redirect: "follow", signal });
  if (!response.ok) throw new Error(`分片下载失败 HTTP ${response.status}`);
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.length > MAX_PART) throw new Error("单个分片超过内置写入上限");
  return bytes;
}

/** The key bytes for a URI, fetched once per download (the workers share this map). */
function keyFor(
  key: HlsKey,
  referer: string | null,
  extra: string[],
  signal: AbortSignal,
  cache: Map<string, Promise<Uint8Array>>,
): Promise<Uint8Array> {
  let pending = cache.get(key.uri);
  if (!pending) {
    pending = fetchBytes(key.uri, referer, extra, signal);
    cache.set(key.uri, pending);
    void pending.catch(() => cache.delete(key.uri));
  }
  return pending;
}

async function decrypt(
  bytes: Uint8Array,
  key: HlsKey,
  iv: Uint8Array,
  referer: string | null,
  extra: string[],
  signal: AbortSignal,
  cache: Map<string, Promise<Uint8Array>>,
): Promise<Uint8Array> {
  if (key.method !== "AES-128") throw new Error(`不支持的分片加密：${key.method}`);
  // The key request needs the same Referer the segments did, or a protecting
  // site answers 403 and every segment behind it fails.
  const keyBytes = await keyFor(key, referer, extra, signal, cache);
  const cryptoKey = await crypto.subtle.importKey("raw", keyBytes, { name: "AES-CBC" }, false, ["decrypt"]);
  const plain = await crypto.subtle.decrypt({ name: "AES-CBC", iv }, cryptoKey, bytes);
  return new Uint8Array(plain);
}

function sequenceIv(sequence: number): Uint8Array {
  const iv = new Uint8Array(16);
  let value = sequence;
  for (let index = 15; index >= 12; index -= 1) {
    iv[index] = value & 0xff;
    value = Math.floor(value / 256);
  }
  return iv;
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * The PowerShell script that concatenates the parts in name order. `cmd /c
 * copy /b` is not usable: nsh escapes an argument's `"` as `\"`, which cmd.exe
 * does not read back, and cmd treats an unquoted `&` in a path as a new command.
 */
export function joinPartsScript(partsDir: string, outPath: string): string {
  const quote = (value: string) => `'${value.replace(/'/g, "''")}'`;
  return [
    `$out = [System.IO.File]::Create(${quote(outPath)})`,
    "try {",
    `  Get-ChildItem -LiteralPath ${quote(partsDir)} -Filter 'part-*.bin' | Sort-Object Name | ForEach-Object {`,
    "    $in = [System.IO.File]::OpenRead($_.FullName)",
    "    try { $in.CopyTo($out) } finally { $in.Dispose() }",
    "  }",
    "} finally { $out.Dispose() }",
  ].join("\n");
}

/** Joins the numbered parts in name order with the platform's own tool. */
async function joinParts(partsDir: string, outPath: string): Promise<void> {
  await removeIfPresent(outPath);
  if (platform() === "windows") {
    const { command, args } = powerShellCommand(joinPartsScript(partsDir, outPath));
    const result = await run(command, args, { timeoutMs: 300000 });
    if (result.code !== 0) throw new Error(result.stderr.trim() || "合并分片失败");
    return;
  }
  const result = await run("sh", ["-c", `cd ${shellQuote(partsDir)} && cat part-*.bin > ${shellQuote(outPath)}`], {
    timeoutMs: 300000,
  });
  if (result.code !== 0) throw new Error(result.stderr.trim() || "合并分片失败");
}

interface Task {
  url: string;
  name: string;
  key: HlsKey | null;
  iv: Uint8Array | null;
}

/** HLS and DASH: the segments are fetched, numbered in playback order, then joined into one file. */
export function startPlaylist(spec: PlaylistSpec, hooks: TransferHooks): Transfer {
  const controller = new AbortController();
  let canceled = false;
  let resolveDone: (outcome: Outcome) => void = () => undefined;
  const done = new Promise<Outcome>((resolve) => {
    resolveDone = resolve;
  });

  void (async () => {
    try {
      hooks.phase("读取播放列表");
      await mkdir(spec.partsDir, { recursive: true });
      const headers = requestHeaders(spec.referer, spec.headers);

      const response = await fetch(spec.url, { headers, redirect: "follow", signal: controller.signal });
      if (!response.ok) throw new Error(`读取播放列表失败 HTTP ${response.status}`);
      const text = await response.text();
      // A short link or a signed CDN address moves the playlist: its segments
      // are relative to the address that answered, not the link the user typed.
      const playlistUrl = response.url || spec.url;

      let plan: Plan;
      if (spec.playlist === "dash") {
        plan = parseDash(playlistUrl, text);
      } else if (/#EXT-X-STREAM-INF/.test(text)) {
        hooks.phase("选择清晰度");
        const variant = pickVariant(playlistUrl, text);
        if (!variant) throw new Error("主播放列表里没有可用清晰度");
        const nested = await fetch(variant, { headers, redirect: "follow", signal: controller.signal });
        if (!nested.ok) throw new Error(`读取媒体播放列表失败 HTTP ${nested.status}`);
        plan = parseHls(nested.url || variant, await nested.text());
      } else {
        plan = parseHls(playlistUrl, text);
      }

      if (plan.segments.length === 0) throw new Error("播放列表里没有分片");

      const tasks: Task[] = [];
      if (plan.initSegment) tasks.push({ url: plan.initSegment, name: "part-00000.bin", key: null, iv: null });
      plan.segments.forEach((segment, index) => {
        tasks.push({
          url: segment.url,
          name: `part-${String(index + 1).padStart(5, "0")}.bin`,
          key: segment.key,
          iv: segment.key ? segment.key.iv ?? sequenceIv(segment.sequence) : null,
        });
      });

      let next = 0;
      let completed = 0;
      let written = 0;
      const keys = new Map<string, Promise<Uint8Array>>();
      const worker = async () => {
        for (;;) {
          const position = next;
          if (position >= tasks.length || canceled) return;
          next += 1;
          const task = tasks[position];
          let bytes = await fetchBytes(task.url, spec.referer, spec.headers, controller.signal);
          if (task.key && task.iv) {
            bytes = await decrypt(bytes, task.key, task.iv, spec.referer, spec.headers, controller.signal, keys);
          }
          await writeFile(join(spec.partsDir, task.name), bytes);
          completed += 1;
          written += bytes.length;
          hooks.phase(`分片 ${completed}/${tasks.length}`);
          hooks.progress(written, 0);
        }
      };

      await Promise.all(Array.from({ length: Math.min(PARALLEL, tasks.length) }, () => worker()));
      if (canceled) {
        resolveDone({ ok: false, error: "已暂停", canceled: true });
        return;
      }

      hooks.phase("合并分片");
      await joinParts(spec.partsDir, spec.path);
      const size = await stat(spec.path).then((info) => info.size).catch(() => written);
      hooks.progress(size, size);
      resolveDone({ ok: true });
    } catch (error) {
      if (canceled) resolveDone({ ok: false, error: "已暂停", canceled: true });
      else resolveDone({ ok: false, error: messageOf(error), canceled: false });
    }
  })();

  return {
    cancel() {
      canceled = true;
      controller.abort();
      resolveDone({ ok: false, error: "已暂停", canceled: true });
    },
    done,
  };
}
