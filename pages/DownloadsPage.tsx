import {
  computed,
  effect,
  keymap,
  List,
  platform,
  signal,
  Text,
  untracked,
  View,
  windowSize,
  type ListRef,
  type ViewRef,
} from "nsh";
import { Button, Menu, MenuItem } from "nsh/base";
import { formatBytes, formatSpeed, percentOf } from "../lib/format";
import { confirmRemove } from "../lib/removeTasks";
import { historyTick, resetHistory } from "../lib/history";
import {
  clearFinished,
  clearSelection,
  items,
  notify,
  pauseAll,
  ready,
  resumeAll,
  selectMany,
  selectOnly,
  selection,
  totalSpeed,
  traffic,
  toggleSelect,
} from "../store";
import {
  arrangeRows,
  CATEGORY_META,
  GROUP_LABEL,
  groupOf,
  type Category,
  type GroupKey,
  type Item,
  type Status,
} from "../model";
import { DownloadRow } from "../components/DownloadRow";
import { SpeedSparkline } from "../components/SpeedSparkline";
import type { NavKey } from "../components/Sidebar";

type SortKey = "name" | "progress" | "speed" | "eta" | "added";

const SORT_LABEL: Record<SortKey, string> = {
  name: "文件名",
  progress: "已接收",
  speed: "速度",
  eta: "剩余时间",
  added: "添加时间",
};

function matches(item: Item, nav: NavKey): boolean {
  if (nav === "all") return true;
  if (nav === "unfinished") return item.status !== "done" && item.status !== "failed" && item.status !== "canceled";
  if (nav === "finished") return item.status === "done";
  if (nav === "failed") return item.status === "failed";
  return item.category === nav;
}

/** Whether a download belongs in the current view, search included. */
export function visibleIn(item: Item, nav: NavKey, search: string): boolean {
  if (!matches(item, nav)) return false;
  const query = search.trim().toLowerCase();
  if (!query) return true;
  return (
    item.filename.toLowerCase().includes(query) ||
    item.url.toLowerCase().includes(query) ||
    item.description.toLowerCase().includes(query)
  );
}

function etaOf(item: Item): number {
  if (item.status !== "running" || item.total <= 0 || item.speed <= 0) return Number.POSITIVE_INFINITY;
  return (item.total - item.received) / item.speed;
}

function compare(a: Item, b: Item, key: SortKey): number {
  switch (key) {
    case "name":
      return a.filename.localeCompare(b.filename, "zh-Hans");
    case "progress":
      return percentOf(a.received, a.total) - percentOf(b.received, b.total);
    case "speed":
      return a.speed - b.speed;
    case "eta":
      return etaOf(a) - etaOf(b);
    case "added":
      return a.createdAt - b.createdAt;
  }
}

function navTitle(nav: NavKey): string {
  switch (nav) {
    case "all":
      return "全部下载";
    case "unfinished":
      return "未完成";
    case "finished":
      return "已完成";
    case "failed":
      return "失败";
    default:
      return CATEGORY_META[nav as Category].label;
  }
}


interface GroupRow {
  kind: "group";
  group: GroupKey;
  label: string;
}

interface ItemRow {
  kind: "item";
  item: Item;
}

type Row = GroupRow | ItemRow;

function HeaderCell(props: {
  label: string;
  width: string;
  key?: SortKey;
  sort: SortKey;
  dir: "asc" | "desc";
  onSort: (key: SortKey) => void;
  align?: "left" | "right";
}) {
  const active = () => props.key !== undefined && props.sort === props.key;
  const content = () => (
    <View class={`flex-row items-center gap-0.5 ${props.align === "right" ? "justify-end" : ""}`}>
      <Text class={active() ? "text-[10px] font-semibold text-foreground" : "text-[10px] text-muted-foreground"}>
        {props.label}
      </Text>
      <If when={active()}>
        <Text class="text-[8px] text-primary">{props.dir === "asc" ? "▲" : "▼"}</Text>
      </If>
    </View>
  );
  if (!props.key) {
    return <View class={`${props.width} flex-row items-center justify-end`}>{content()}</View>;
  }
  return (
    <Button
      accessibilityLabel={`按${SORT_LABEL[props.key]}排序`}
      onPress={() => props.onSort(props.key as SortKey)}
      class={`${props.width} flex-row items-center rounded-[3px] px-0.5 py-0.5 hover:bg-muted active:opacity-60 ${props.align === "right" ? "justify-end" : ""}`}
    >
      {content()}
    </Button>
  );
}

export interface DownloadsPageProps {
  nav: NavKey;
  search: string;
  dragActive: boolean;
  onOpenAdd: () => void;
  onPaste: () => void;
  onToggleDetails: () => void;
  detailsOpen: boolean;
}

export function DownloadsPage(props: DownloadsPageProps) {
  const sortKey = signal<SortKey>("added");
  const sortDir = signal<"asc" | "desc">("desc");

  const filtered = computed(() => {
    const list = items().filter((item) => visibleIn(item, props.nav, props.search));
    const key = sortKey();
    const direction = sortDir() === "asc" ? 1 : -1;
    return list.sort((a, b) => compare(a, b, key) * direction);
  });

  const onSort = (key: SortKey) => {
    if (sortKey() === key) {
      sortDir.update((value) => (value === "asc" ? "desc" : "asc"));
      return;
    }
    sortKey.set(key);
    sortDir.set(key === "name" ? "asc" : "desc");
  };

  const allSelected = () => filtered().length > 0 && filtered().every((item) => selection().includes(item.id));

  // Whole-library counts, so a search never hides what the queue is doing.
  const counts = computed(() => {
    const total = { running: 0, queued: 0, paused: 0, failed: 0 };
    for (const item of items()) {
      if (item.status === "running") total.running++;
      else if (item.status === "queued" || item.status === "preparing") total.queued++;
      else if (item.status === "paused") total.paused++;
      else if (item.status === "failed") total.failed++;
    }
    return total;
  });

  const clearRecords = () => {
    const removed = clearFinished();
    notify(removed > 0 ? `已清除 ${removed} 条记录` : "没有可清除的记录");
  };

  const menuItemClass = "rounded-[3px] px-2 py-1.5 hover:bg-raised active:opacity-60 disabled:opacity-40";

  // A finished row stays in its old group for 1.2s, so it does not jump under the pointer.
  const justFinished = signal<ReadonlyMap<string, GroupKey>>(new Map());
  const statusSeen = new Map<string, Status>();
  const finishTimers = new Map<string, number>();

  effect(() => {
    const current = items();
    const present = new Set(current.map((item) => item.id));
    for (const item of current) {
      const before = statusSeen.get(item.id);
      statusSeen.set(item.id, item.status);
      if (item.status !== "done" || before === undefined || before === "done") continue;
      justFinished.update((map) => new Map(map).set(item.id, groupOf(before)));
      const previous = finishTimers.get(item.id);
      if (previous !== undefined) clearTimeout(previous);
      finishTimers.set(
        item.id,
        setTimeout(() => {
          finishTimers.delete(item.id);
          justFinished.update((map) => {
            const next = new Map(map);
            next.delete(item.id);
            return next;
          });
        }, 1200),
      );
    }
    for (const id of [...statusSeen.keys()]) {
      if (present.has(id)) continue;
      statusSeen.delete(id);
      const timer = finishTimers.get(id);
      if (timer === undefined) continue;
      clearTimeout(timer);
      finishTimers.delete(id);
    }
  });

  const hasRunning = computed(() => items().some((item) => item.status === "running"));

  effect(() => {
    if (!hasRunning()) return;
    untracked(() => historyTick(items()));
    const timer = setInterval(() => historyTick(items()), 1000);
    return () => clearInterval(timer);
  });

  // A one-shot effect: its cleanup runs when the page goes away.
  effect(() => () => {
    for (const timer of finishTimers.values()) clearTimeout(timer);
    finishTimers.clear();
    resetHistory();
  });

  const rows = computed<Row[]>(() => {
    const list = filtered();
    if (props.nav !== "all") return list.map((item): ItemRow => ({ kind: "item", item }));
    const result: Row[] = [];
    for (const group of arrangeRows(list, justFinished())) {
      const pending = group.items.reduce(
        (sum, item) => sum + (item.total > 0 ? Math.max(0, item.total - item.received) : 0),
        0,
      );
      const count = `${GROUP_LABEL[group.group]} ${group.items.length}`;
      result.push({
        kind: "group",
        group: group.group,
        label: pending > 0 ? `${count} · 待传 ${formatBytes(pending)}` : count,
      });
      for (const item of group.items) result.push({ kind: "item", item });
    }
    return result;
  });

  const sticky = computed(() => rows().flatMap((row, index) => (row.kind === "group" ? [index] : [])));

  // One cursor owns the list's keyboard; rows are not individually focusable.
  const cursorId = signal<string | null>(null);
  const activeDescendant = signal<ViewRef | null>(null);
  const rowRefs = new Map<string, ViewRef>();
  let listRef: ListRef | null = null;
  let disposers: (() => void)[] = [];

  const setCursor = (id: string) => {
    cursorId.set(id);
    activeDescendant.set(rowRefs.get(id) ?? null);
  };

  const rowRef = (id: string) => (node: ViewRef) => {
    rowRefs.set(id, node);
    if (cursorId() === id) activeDescendant.set(node);
  };

  const itemIndexes = () => rows().flatMap((row, index) => (row.kind === "item" ? [index] : []));

  const moveCursor = (position: number) => {
    const indexes = itemIndexes();
    if (indexes.length === 0) return;
    const index = indexes[Math.max(0, Math.min(indexes.length - 1, position))];
    const row = rows()[index];
    if (row.kind !== "item") return;
    setCursor(row.item.id);
    listRef?.scrollToIndex({ index, viewPosition: 0.5 });
  };

  const cursorPosition = () => {
    const id = cursorId();
    if (id === null) return -1;
    const indexes = itemIndexes();
    return indexes.findIndex((index) => {
      const row = rows()[index];
      return row.kind === "item" && row.item.id === id;
    });
  };

  const handleKey = (keystroke: string) => {
    switch (keystroke) {
      case "up":
        moveCursor(cursorPosition() - 1);
        break;
      case "down":
        moveCursor(cursorPosition() < 0 ? 0 : cursorPosition() + 1);
        break;
      case "home":
        moveCursor(0);
        break;
      case "end":
        moveCursor(Number.POSITIVE_INFINITY);
        break;
      case "enter": {
        const id = cursorId();
        if (id === null || !rows().some((row) => row.kind === "item" && row.item.id === id)) return;
        selectOnly(id);
        if (!props.detailsOpen) props.onToggleDetails();
        break;
      }
      case "mod+a":
        selectMany(filtered().map((item) => item.id));
        break;
      case "escape":
        if (selection().length > 0) clearSelection();
        break;
      case "space": {
        const id = cursorId();
        if (id !== null) toggleSelect(id);
        break;
      }
    }
  };

  const clearBindings = () => {
    for (const dispose of disposers) dispose();
    disposers = [];
  };

  const onListFocus = () => {
    if (disposers.length > 0) return;
    for (const key of ["up", "down", "home", "end", "enter", "mod+a", "space", "escape"]) {
      disposers.push(keymap.bind(key, (event) => handleKey(event.keystroke), { forFocus: true }));
    }
  };

  const onListBlur = () => {
    clearBindings();
  };

  effect(() => () => clearBindings());

  const atLeast = (width: number) => windowSize().width >= width;

  return (
    <View class="flex-1" style={{ minWidth: 0 }}>
      <View
        class="flex-row items-center gap-3 border-b border-border bg-card px-3"
        style={{ height: 66 }}
      >
        <View class="flex-1" style={{ minWidth: 0 }}>
          <If when={ready()}>
            <View class="flex-row items-center gap-1.5">
              <Text class="text-[12px] font-semibold text-foreground">{navTitle(props.nav)}</Text>
              <Text class="text-[10px] text-muted-foreground" style={{ fontVariant: ["tabular-nums"] }}>
                · {filtered().length} 项
              </Text>
            </View>
          </If>
          <If when={!ready()}>
            <Text class="text-[10px] text-muted-foreground">正在恢复会话…</Text>
          </If>
          <Text
            class="text-[21px] font-semibold text-foreground"
            style={{ fontVariant: ["tabular-nums"], numberOfLines: 1 }}
          >
            {formatSpeed(totalSpeed())}
          </Text>
        </View>

        <SpeedSparkline
          class="h-8 w-24 shrink-0"
          height={32}
          redraw={() => traffic()}
          samples={() => traffic()}
        />

        <View class="items-end gap-1.5">
          <View class="flex-row items-center gap-2.5">
            <Text class="text-[10px] text-muted-foreground" style={{ fontVariant: ["tabular-nums"] }}>
              进行中 {counts().running}
            </Text>
            <Text class="text-[10px] text-muted-foreground" style={{ fontVariant: ["tabular-nums"] }}>
              排队 {counts().queued}
            </Text>
            <Text class="text-[10px] text-muted-foreground" style={{ fontVariant: ["tabular-nums"] }}>
              暂停 {counts().paused}
            </Text>
            <Text class="text-[10px] text-muted-foreground" style={{ fontVariant: ["tabular-nums"] }}>
              失败 {counts().failed}
            </Text>
          </View>
          <View class="flex-row items-center gap-1">
            <Button
              onPress={() => pauseAll()}
              accessibilityLabel="全部暂停"
              class="rounded-(--radius) px-2 py-1 hover:bg-muted active:opacity-60"
            >
              <Text class="text-[10px] text-foreground">全部暂停</Text>
            </Button>
            <Button
              onPress={props.onToggleDetails}
              accessibilityLabel="显示或隐藏详细信息"
              class={
                props.detailsOpen
                  ? "rounded-(--radius) bg-accent px-2 py-1"
                  : "rounded-(--radius) px-2 py-1 hover:bg-muted active:opacity-60"
              }
            >
              <Text
                class={
                  props.detailsOpen ? "text-[10px] font-medium text-accent-foreground" : "text-[10px] text-muted-foreground"
                }
              >
                详情
              </Text>
            </Button>
            <Menu
              popupClass="min-w-36 rounded-(--radius) border border-border bg-card p-1"
              trigger={
                <Button
                  testID="menu-more"
                  accessibilityLabel="更多操作"
                  class="rounded-(--radius) px-2 py-1 hover:bg-muted active:opacity-60"
                >
                  <Text class="text-[10px] text-muted-foreground">⋯</Text>
                </Button>
              }
            >
              <MenuItem
                disabled={filtered().length === 0}
                onSelect={() => (allSelected() ? clearSelection() : selectMany(filtered().map((item) => item.id)))}
                class={menuItemClass}
              >
                <Text class="text-[12px] text-foreground">{allSelected() ? "取消全选" : "全选"}</Text>
              </MenuItem>
              <MenuItem onSelect={() => resumeAll()} class={menuItemClass}>
                <Text class="text-[12px] text-foreground">全部开始</Text>
              </MenuItem>
              <MenuItem testID="clear-finished" onSelect={clearRecords} class={menuItemClass}>
                <Text class="text-[12px] text-destructive">清除记录</Text>
              </MenuItem>
            </Menu>
          </View>
        </View>
      </View>

      <View class="flex-row items-center gap-2 border-b border-border bg-raised px-3 py-1">
        <View class="w-5" />
        <If when={atLeast(768)}>
          <View class="w-7" />
        </If>
        <HeaderCell label="文件名" width="flex-1" key="name" sort={sortKey()} dir={sortDir()} onSort={onSort} />
        <If when={atLeast(700)}>
          <HeaderCell
            label="已接收"
            width="w-[132px]"
            key="progress"
            sort={sortKey()}
            dir={sortDir()}
            onSort={onSort}
            align="right"
          />
        </If>
        <View class="flex-row items-center gap-1.5" style={{ width: 142 }}>
          <View class="w-20 items-center justify-end">
            <HeaderCell label="速度" width="flex-1" key="speed" sort={sortKey()} dir={sortDir()} onSort={onSort} align="right" />
          </View>
          <View class="w-14" />
        </View>
        <If when={atLeast(1280)}>
          <View class="w-16 items-center">
            <HeaderCell label="剩余" width="flex-1" key="eta" sort={sortKey()} dir={sortDir()} onSort={onSort} align="right" />
          </View>
        </If>
        <View class="w-20" />
      </View>

      <List
        each={rows()}
        keyExtractor={(row) => (row.kind === "group" ? `group:${row.group}` : row.item.id)}
        estimatedItemSize={44}
        stickyHeaderIndices={sticky()}
        ref={(node) => {
          listRef = node;
        }}
        focusable
        accessibilityLabel="下载列表"
        accessibilityActiveDescendant={activeDescendant()}
        onFocus={onListFocus}
        onBlur={onListBlur}
        class="flex-1 focus-visible:ring-2 focus-visible:ring-ring"
        contentClass="pb-4"
        empty={
          <EmptyState
            nav={props.nav}
            search={props.search}
            dragActive={props.dragActive}
            onOpenAdd={props.onOpenAdd}
            onPaste={props.onPaste}
          />
        }
      >
        {(row) => (
          <View>
            <If when={row().kind === "group"}>
              <View class="border-b border-border bg-raised px-3 py-1" role="header" accessibilityLevel={2}>
                <Text
                  class="text-[10px] font-semibold text-muted-foreground"
                  style={{ fontVariant: ["tabular-nums"], numberOfLines: 1 }}
                >
                  {(row() as GroupRow).label}
                </Text>
              </View>
            </If>
            <If when={row().kind === "item"}>
              <DownloadRow
                item={() => (row() as ItemRow).item}
                selected={selection().includes((row() as ItemRow).item.id)}
                highlight={justFinished().has((row() as ItemRow).item.id)}
                cursor={cursorId() === (row() as ItemRow).item.id}
                rowRef={rowRef((row() as ItemRow).item.id)}
                onToggleSelect={() => toggleSelect((row() as ItemRow).item.id)}
                onSelect={(additive) => {
                  setCursor((row() as ItemRow).item.id);
                  listRef?.focus();
                  if (additive) toggleSelect((row() as ItemRow).item.id);
                  else selectOnly((row() as ItemRow).item.id);
                }}
                onRemove={() => void confirmRemove([(row() as ItemRow).item.id])}
              />
            </If>
          </View>
        )}
      </List>
    </View>
  );
}

function EmptyState(props: {
  nav: NavKey;
  search: string;
  dragActive: boolean;
  onOpenAdd: () => void;
  onPaste: () => void;
}) {
  const searching = () => props.search.trim().length > 0;
  const isCategory = () =>
    props.nav !== "all" && props.nav !== "unfinished" && props.nav !== "finished" && props.nav !== "failed";
  // Dropped files can land in these views; 失败 / 已完成 would hide them, so no target there.
  const showsDrop = () => !searching() && (props.nav === "all" || props.nav === "unfinished" || isCategory());
  const title = () => {
    if (searching()) return "没有匹配的下载";
    if (props.nav === "failed") return "没有失败的下载";
    if (props.nav === "finished") return "还没有完成的下载";
    if (props.nav === "unfinished") return "没有进行中的下载";
    if (props.nav === "all") return "没有下载任务";
    return `还没有${CATEGORY_META[props.nav as Category].label}下载`;
  };
  const pasteLabel = platform.os === "macos" ? "⌘V 粘贴" : platform.os === "windows" ? "Ctrl+V 粘贴" : "粘贴链接";

  return (
    <View class="items-center justify-center gap-3 px-6 py-16">
      <If when={showsDrop()}>
        <View
          class={`w-full items-center justify-center gap-1.5 rounded-(--radius-card) border border-dashed px-6 py-8 ${
            props.dragActive ? "border-primary bg-primary/5" : "border-border bg-card"
          }`}
          style={{ maxWidth: 460 }}
        >
          <View
            class={`size-14 items-center justify-center rounded-(--radius-card) ${props.dragActive ? "bg-primary/10" : "bg-raised"}`}
          >
            <Text class={`text-[24px] ${props.dragActive ? "text-primary" : "text-muted-foreground"}`}>⇩</Text>
          </View>
          <Text class="text-[13px] font-medium text-foreground">
            {props.dragActive ? "松开即可导入" : title()}
          </Text>
          <Text class="text-center text-[11px] text-muted-foreground">
            磁力链接、.torrent 和链接文本文件可以直接拖进窗口
          </Text>
        </View>
        <View class="flex-row items-center gap-2">
          <Button onPress={props.onOpenAdd} class="rounded-(--radius) bg-primary px-4 py-1.5 active:opacity-80">
            <Text class="text-[12px] font-medium text-primary-foreground">＋ 新建下载</Text>
          </Button>
          <Button
            onPress={props.onPaste}
            class="rounded-(--radius) border border-border bg-card px-4 py-1.5 hover:bg-raised active:opacity-60"
          >
            <Text class="text-[12px] text-foreground">{pasteLabel}</Text>
          </Button>
        </View>
      </If>
      <If when={!showsDrop()}>
        <View class="size-14 items-center justify-center rounded-(--radius-card) border border-border bg-card">
          <Text class="text-[24px] text-muted-foreground">⇩</Text>
        </View>
        <Text class="text-[13px] font-medium text-foreground">{title()}</Text>
        <Text class="text-center text-[11px] text-muted-foreground" style={{ maxWidth: 380 }}>
          {searching()
            ? "换个关键词，或清空搜索框看看全部下载。"
            : "把链接粘到输入框，或从浏览器扩展发送过来。"}
        </Text>
        <If when={!searching()}>
          <Button
            onPress={props.onOpenAdd}
            class="mt-1 rounded-(--radius) bg-primary px-4 py-1.5 active:opacity-80"
          >
            <Text class="text-[12px] font-medium text-primary-foreground">＋ 新建下载</Text>
          </Button>
        </If>
      </If>
    </View>
  );
}
