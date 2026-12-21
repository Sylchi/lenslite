import { For, Show, JSX, createEffect, createMemo, createSignal, on } from "solid-js";
import { ArrowDown, ArrowUp, ArrowUpDown, ChevronLeft, ChevronRight, Search } from "lucide-solid";

export interface TableColumn<T> {
  key: string;
  label?: string;
  sortBy?: (row: T) => any;
  text?: (row: T) => string;
}

export interface TableController<T> {
  query: () => string;
  setQuery: (v: string) => void;
  sortKey: () => string;
  sortDir: () => "asc" | "desc";
  toggleSort: (key: string) => void;
  page: () => number;
  setPage: (n: number) => void;
  pageSize: () => number;
  setPageSize: (n: number) => void;
  pageCount: () => number;
  total: () => number;
  sourceTotal: () => number;
  pageRows: () => T[];
  filtered: () => T[];
  pageSizeOptions: number[];
}

export function createTableController<T>(opts: {
  rows: () => T[];
  columns: TableColumn<T>[];
  initialSort?: string;
  initialDir?: "asc" | "desc";
  pageSize?: number;
  pageSizeOptions?: number[];
}): TableController<T> {
  const [query, setQuery] = createSignal("");
  const [sortKey, setSortKey] = createSignal(opts.initialSort || "");
  const [sortDir, setSortDir] = createSignal<"asc" | "desc">(opts.initialDir || "asc");
  const [page, setPage] = createSignal(1);
  const [pageSize, setPageSize] = createSignal(opts.pageSize || 10);

  const textOf = (row: T, col: TableColumn<T>) => {
    if (col.text) return col.text(row);
    const v = (row as any)?.[col.key];
    return v == null ? "" : typeof v === "object" ? JSON.stringify(v) : String(v);
  };

  const filtered = createMemo(() => {
    const q = query().trim().toLowerCase();
    let out = opts.rows();
    if (q) {
      out = out.filter((row) => opts.columns.some((col) => textOf(row, col).toLowerCase().includes(q)));
    }
    const k = sortKey();
    if (k) {
      const col = opts.columns.find((c) => c.key === k);
      if (col) {
        const dir = sortDir() === "asc" ? 1 : -1;
        const val = (row: T) => (col.sortBy ? col.sortBy(row) : (row as any)?.[col.key]);
        out = out.slice().sort((a, b) => {
          const va = val(a);
          const vb = val(b);
          if (va == null && vb == null) return 0;
          if (va == null) return 1;
          if (vb == null) return -1;
          if (typeof va === "number" && typeof vb === "number") return (va - vb) * dir;
          return String(va).localeCompare(String(vb), undefined, { numeric: true, sensitivity: "base" }) * dir;
        });
      }
    }
    return out;
  });

  const total = () => filtered().length;
  const sourceTotal = () => opts.rows().length;
  const pageCount = () => Math.max(1, Math.ceil(total() / pageSize()));

  createEffect(on(query, () => setPage(1), { defer: true }));
  createEffect(on(pageSize, () => setPage(1), { defer: true }));
  createEffect(on(total, () => { if (page() > pageCount()) setPage(pageCount()); }, { defer: true }));

  const pageRows = () => {
    const size = pageSize();
    const start = (page() - 1) * size;
    return filtered().slice(start, start + size);
  };

  function toggleSort(key: string) {
    if (sortKey() === key) {
      if (sortDir() === "asc") setSortDir("desc");
      else {
        setSortKey("");
        setSortDir("asc");
      }
    } else {
      setSortKey(key);
      setSortDir("asc");
    }
    setPage(1);
  }

  return {
    query, setQuery, sortKey, sortDir, toggleSort, page, setPage, pageSize, setPageSize,
    pageCount, total, sourceTotal, pageRows, filtered, pageSizeOptions: opts.pageSizeOptions || [10, 25, 50, 100],
  };
}

export function TableToolbar<T>(props: {
  table: TableController<T>;
  placeholder?: string;
  children?: JSX.Element;
  class?: string;
}) {
  return (
    <div class={"flex flex-wrap items-center gap-2 border-b border-border bg-background/30 px-3 py-2 " + (props.class || "")}>
      <div class="relative min-w-[140px] flex-1 sm:max-w-[260px]">
        <span class="pointer-events-none absolute top-1/2 left-2 -translate-y-1/2 text-muted-foreground/70">
          <Search class="size-3.5" />
        </span>
        <input
          value={props.table.query()}
          placeholder={props.placeholder || "Filter…"}
          aria-label={props.placeholder || "Filter table"}
          autocomplete="off"
          onInput={(e) => props.table.setQuery(e.currentTarget.value)}
          class="h-8 w-full rounded-md border border-input bg-background/60 pr-7 pl-7 text-[12px] text-foreground shadow-xs outline-none transition placeholder:text-muted-foreground/60 focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/40"
        />
        <Show when={props.table.query()}>
          <button
            type="button"
            title="Clear filter"
            aria-label="Clear filter"
            onClick={() => props.table.setQuery("")}
            class="absolute top-1/2 right-1.5 -translate-y-1/2 rounded px-1 font-mono text-[11px] text-muted-foreground hover:bg-secondary hover:text-foreground"
          >
            ×
          </button>
        </Show>
      </div>
      {props.children}
      <div class="ml-auto flex items-center gap-2 font-mono text-[10.5px] text-muted-foreground">
        <span class="whitespace-nowrap">
          {props.table.total()}<Show when={props.table.query()}> of {props.table.sourceTotal()}</Show>
        </span>
      </div>
    </div>
  );
}

export function TableFooter<T>(props: { table: TableController<T>; noun?: string; class?: string }) {
  const from = () => (props.table.total() === 0 ? 0 : (props.table.page() - 1) * props.table.pageSize() + 1);
  const to = () => Math.min(props.table.total(), props.table.page() * props.table.pageSize());
  return (
    <div class={"flex flex-wrap items-center justify-between gap-2 border-t border-border bg-background/30 px-3 py-2 text-[11px] text-muted-foreground " + (props.class || "")}>
      <div class="font-mono text-[10.5px] whitespace-nowrap">
        <Show when={props.table.total() > 0} fallback={<>0 {props.noun || "rows"}</>}>
          {from()}–{to()} of {props.table.total()} {props.noun || "rows"}
        </Show>
      </div>
      <div class="flex items-center gap-2">
        <label class="flex items-center gap-1.5 whitespace-nowrap">
          <span class="hidden sm:inline">Rows</span>
          <select
            class="h-7 rounded-md border border-input bg-background/60 px-1.5 font-mono text-[10.5px] text-foreground outline-none focus-visible:border-ring"
            aria-label="Rows per page"
            value={String(props.table.pageSize())}
            onChange={(e) => props.table.setPageSize(parseInt(e.currentTarget.value, 10) || 10)}
          >
            <For each={props.table.pageSizeOptions}>{(n) => <option value={String(n)}>{n}</option>}</For>
          </select>
        </label>
        <div class="flex items-center gap-1">
          <button
            type="button"
            title="Previous page"
            aria-label="Previous page"
            disabled={props.table.page() <= 1}
            onClick={() => props.table.setPage(Math.max(1, props.table.page() - 1))}
            class="grid size-7 place-items-center rounded-md border border-border bg-background/50 text-muted-foreground transition hover:bg-secondary hover:text-foreground disabled:pointer-events-none disabled:opacity-40"
          >
            <ChevronLeft class="size-3.5" />
          </button>
          <span class="min-w-[72px] text-center font-mono text-[10.5px] whitespace-nowrap">
            Page {props.table.page()} / {props.table.pageCount()}
          </span>
          <button
            type="button"
            title="Next page"
            aria-label="Next page"
            disabled={props.table.page() >= props.table.pageCount()}
            onClick={() => props.table.setPage(Math.min(props.table.pageCount(), props.table.page() + 1))}
            class="grid size-7 place-items-center rounded-md border border-border bg-background/50 text-muted-foreground transition hover:bg-secondary hover:text-foreground disabled:pointer-events-none disabled:opacity-40"
          >
            <ChevronRight class="size-3.5" />
          </button>
        </div>
      </div>
    </div>
  );
}

export function SortTh<T>(props: {
  table: TableController<T>;
  col: string;
  children: JSX.Element;
  class?: string;
  title?: string;
  defaultDir?: "asc" | "desc";
}) {
  const active = () => props.table.sortKey() === props.col;
  return (
    <th
      class={props.class}
      aria-sort={active() ? (props.table.sortDir() === "asc" ? "ascending" : "descending") : "none"}
    >
      <button
        type="button"
        title={props.title || "Sort"}
        onClick={() => props.table.toggleSort(props.col)}
        class={"inline-flex items-center gap-1 font-medium tracking-wide whitespace-nowrap uppercase transition hover:text-foreground " + (active() ? "text-foreground" : "text-muted-foreground")}
      >
        {props.children}
        <Show when={active()} fallback={<ArrowUpDown class="size-3 opacity-40" />}>
          {props.table.sortDir() === "asc" ? <ArrowUp class="size-3 text-primary" /> : <ArrowDown class="size-3 text-primary" />}
        </Show>
      </button>
    </th>
  );
}
