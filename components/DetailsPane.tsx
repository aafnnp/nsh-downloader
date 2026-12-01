import { Clipboard, Scroll, Text, View } from "nsh";
import { Button, Input, Progress } from "nsh/base";
import {
  formatBytes,
  formatEta,
  formatPercent,
  formatSpeed,
  hostOf,
  percentOf,
  timeAgo,
} from "../lib/format";
import { engineLabel } from "../lib/engines";
import { historySamples, historyVersion } from "../lib/history";
import { openDownloaded, prettyPath, revealInFolder } from "../lib/paths";
import { confirmRemove } from "../lib/removeTasks";
import {
  effectiveLimitKb,
  notify,
  pause,
  resume,
  retry,
  selectedItem,
  setItemLimit,
  setPriority,
} from "../store";
import {
  CATEGORY_META,
  PRIORITY_ORDER,
  priorityLabel,
  statusLabel,
  statusTone,
  type Item,
} from "../model";
import { SpeedSparkline } from "./SpeedSparkline";

function InfoRow(props: { label: string; value: string; tone?: string }) {
  return (
    <View class="flex-row items-start gap-2 py-0.5">
      <Text class="w-14 text-[10px] text-muted-foreground">{props.label}</Text>
      <Text class={`flex-1 text-[11px] ${props.tone ?? "text-foreground"}`} style={{ numberOfLines: 3, textOverflow: "ellipsis" }}>
        {props.value}
      </Text>
    </View>
  );
}

function engineText(item: Item): string {
  const base = item.engine ? engineLabel(item.engine) : "等待调度";
  return item.playlist ? `${base} · ${item.playlist.toUpperCase()} 分片` : base;
}

function DetailsBody(props: { item: () => Item }) {
  const item = () => props.item();
  const meta = () => CATEGORY_META[item().category];
  const target = () => (item().torrent ? item().dir : `${item().dir}/${item().filename}`);

  const amount = () => {
    const it = item();
    if (it.total <= 0) return `${formatBytes(it.received)} / 未知`;
    if (it.received <= 0) return formatBytes(it.total);
    return `${formatBytes(it.received)} / ${formatBytes(it.total)} · ${formatPercent(it.received, it.total)}`;
  };

  const followGlobal = () => {
    const kb = effectiveLimitKb();
    return kb > 0 ? `跟随全局 · ${formatBytes(kb * 1024)}/s` : "跟随全局 · 不限";
  };

  return (
    <View class="flex-1">
      <Scroll class="flex-1">
        <View class="gap-2 p-3">
          <View class="flex-row items-start gap-2">
            <View class={`size-9 items-center justify-center rounded-(--radius-card) ${meta().tone}`}>
              <Text class="text-[9px] font-bold tracking-wide">{meta().badge}</Text>
            </View>
            <View class="flex-1 gap-1" style={{ minWidth: 0 }}>
              <Text class="text-[12px] font-semibold text-foreground" style={{ numberOfLines: 2, textOverflow: "ellipsis" }}>
                {item().filename}
              </Text>
              <View class="flex-row items-center gap-1">
                <View class={`rounded-(--radius-pill) px-1.5 py-0.5 ${statusTone(item().status)}`}>
                  <Text class="text-[9px] font-medium">{statusLabel(item().status)}</Text>
                </View>
                <Text class="text-[9px] text-muted-foreground">{meta().label}</Text>
              </View>
            </View>
          </View>

          <SpeedSparkline
            class="h-14 w-full"
            height={56}
            redraw={() => historyVersion()}
            samples={() => historySamples(item().id)}
          />

          <View class="gap-1">
            <Progress
              value={percentOf(item().received, item().total)}
              indeterminate={item().total === 0 && item().status === "running"}
              accessibilityLabel={`${item().filename} 的进度`}
              trackClass="h-1.5 rounded-(--radius-pill) bg-track overflow-hidden"
              indicatorClass="h-1.5 rounded-(--radius-pill) bg-primary"
            />
            <Text class="text-[10px] text-muted-foreground" style={{ fontVariant: ["tabular-nums"] }}>
              {amount()}
            </Text>
          </View>

          <View class="flex-row gap-2">
            <View class="flex-1 gap-0.5">
              <Text class="text-[10px] text-muted-foreground">速度</Text>
              <Text class="text-[11px] text-foreground" style={{ fontVariant: ["tabular-nums"] }}>
                {item().status === "running" ? formatSpeed(item().speed) : "—"}
              </Text>
            </View>
            <View class="flex-1 gap-0.5">
              <Text class="text-[10px] text-muted-foreground">剩余</Text>
              <Text class="text-[11px] text-foreground" style={{ fontVariant: ["tabular-nums"] }}>
                {item().status === "running" && item().total > 0 && item().speed > 1
                  ? formatEta((item().total - item().received) / item().speed)
                  : "—"}
              </Text>
            </View>
            <View class="flex-1 gap-0.5">
              <Text class="text-[10px] text-muted-foreground">已接收</Text>
              <Text class="text-[11px] text-foreground" style={{ fontVariant: ["tabular-nums"] }}>
                {formatBytes(item().received)}
              </Text>
            </View>
          </View>

          <View class="rounded-(--radius) bg-raised px-2 py-1.5">
            <InfoRow label="来源" value={item().torrent ? "BitTorrent" : hostOf(item().url)} />
            <InfoRow label="保存到" value={prettyPath(item().dir)} />
            <InfoRow label="引擎" value={engineText(item())} />
            <View class="flex-row items-center gap-2 py-0.5">
              <Text class="w-14 text-[10px] text-muted-foreground">优先级</Text>
              <View class="flex-1 flex-row gap-1">
                <Each of={PRIORITY_ORDER} key={(priority) => priority}>
                  {(priority) => (
                    <Button
                      onPress={() => setPriority(item().id, priority())}
                      style={{ minHeight: 24 }}
                      class={
                        item().priority === priority()
                          ? "rounded-(--radius) bg-accent px-2 py-0.5"
                          : "rounded-(--radius) px-2 py-0.5 hover:bg-muted active:opacity-60"
                      }
                    >
                      <Text
                        class={
                          item().priority === priority()
                            ? "text-[10px] font-medium text-accent-foreground"
                            : "text-[10px] text-muted-foreground"
                        }
                      >
                        {priorityLabel(priority())}
                      </Text>
                    </Button>
                  )}
                </Each>
              </View>
            </View>
            <View class="flex-row items-center gap-2 py-0.5">
              <Text class="w-14 text-[10px] text-muted-foreground">限速</Text>
              <View class="flex-1 flex-row items-center gap-1" style={{ minWidth: 0 }}>
                <Input
                  value={item().limitKb === null ? "" : String(item().limitKb)}
                  onChange={(event) => {
                    const digits = event.value.replace(/[^0-9]/g, "");
                    setItemLimit(item().id, digits ? Number(digits) : null);
                  }}
                  keyboardType="number-pad"
                  placeholder="跟随全局"
                  style={{ width: 64, minHeight: 24 }}
                  class="rounded-(--radius) border border-input bg-background px-1.5 py-0.5 text-[10px] text-foreground"
                />
                <Text class="text-[10px] text-muted-foreground">KB/s</Text>
                <Text
                  class="flex-1 text-[10px] text-muted-foreground"
                  style={{ numberOfLines: 1, textOverflow: "ellipsis" }}
                >
                  {followGlobal()}
                </Text>
              </View>
            </View>
            <InfoRow label="添加" value={timeAgo(item().createdAt)} />
            <If when={item().finishedAt !== null}>
              <InfoRow label="完成" value={timeAgo(item().finishedAt ?? item().createdAt)} />
            </If>
            <If when={!!item().description}>
              <InfoRow label="备注" value={item().description} />
            </If>
          </View>

          <View class="gap-1">
            <Text class="text-[10px] font-medium text-foreground">链接</Text>
            <Text class="text-[10px] text-muted-foreground" style={{ numberOfLines: 3, textOverflow: "ellipsis" }}>
              {item().url}
            </Text>
            <Button
              onPress={() => {
                void Clipboard.writeText(item().url);
                notify("链接已复制");
              }}
              class="self-start rounded-(--radius) border border-border px-2 py-0.5 hover:bg-muted active:opacity-60"
            >
              <Text class="text-[10px] text-foreground">复制链接</Text>
            </Button>
          </View>
        </View>
      </Scroll>

      <View class="flex-row flex-wrap items-center gap-1 border-t border-border p-3">
        <If when={item().status === "running"}>
          <Button onPress={() => pause(item().id)} class="rounded-(--radius) border border-border px-2 py-1 hover:bg-muted active:opacity-60">
            <Text class="text-[10px] text-foreground">暂停</Text>
          </Button>
        </If>
        <If when={item().status === "paused" || item().status === "queued" || item().status === "preparing"}>
          <Button onPress={() => resume(item().id)} class="rounded-(--radius) border border-border px-2 py-1 hover:bg-muted active:opacity-60">
            <Text class="text-[10px] text-foreground">继续</Text>
          </Button>
        </If>
        <If when={item().status === "failed"}>
          <Button onPress={() => retry(item().id)} class="rounded-(--radius) border border-border px-2 py-1 hover:bg-muted active:opacity-60">
            <Text class="text-[10px] text-foreground">重试</Text>
          </Button>
        </If>
        <If when={item().status === "done"}>
          <Button onPress={() => void openDownloaded(target())} class="rounded-(--radius) border border-border px-2 py-1 hover:bg-muted active:opacity-60">
            <Text class="text-[10px] text-foreground">打开</Text>
          </Button>
          <Button onPress={() => void revealInFolder(target())} class="rounded-(--radius) border border-border px-2 py-1 hover:bg-muted active:opacity-60">
            <Text class="text-[10px] text-foreground">目录</Text>
          </Button>
        </If>
        <View class="flex-1" />
        <Button
          onPress={() => void confirmRemove([item().id])}
          class="rounded-(--radius) border border-destructive px-2 py-1 hover:bg-muted active:opacity-60"
        >
          <Text class="text-[10px] text-destructive">移除</Text>
        </Button>
      </View>
    </View>
  );
}

export function DetailsPane(props: { open: boolean; onClose: () => void }) {
  const item = () => selectedItem();
  return (
    <View
      class={
        props.open
          ? "flex w-64 flex-col border-l border-border bg-card"
          : "hidden w-64 flex-col border-l border-border bg-card 2xl:flex"
      }
    >
      <View class="flex-row items-center gap-2 border-b border-border px-3 py-2">
        <Text class="flex-1 text-[11px] font-semibold text-foreground">详细信息</Text>
        <Button
          onPress={props.onClose}
          accessibilityLabel="关闭详细信息"
          class="rounded-(--radius) px-1.5 py-0.5 hover:bg-muted active:opacity-60"
        >
          <Text class="text-[11px] text-muted-foreground">✕</Text>
        </Button>
      </View>

      <If when={!item()}>
        <View class="flex-1 items-center justify-center px-4">
          <Text class="text-center text-[10px] text-muted-foreground">
            选择一个下载，查看它的链接、分类、引擎和传输详情。
          </Text>
        </View>
      </If>
      <If when={!!item()}>
        <DetailsBody item={() => item() as Item} />
      </If>
    </View>
  );
}
