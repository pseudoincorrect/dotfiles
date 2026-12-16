// Where the cells of a tab pane are, in window pixels. Herdr does not report
// it, so it is computed from the layout tree and, for a split tab, from the
// tab's own tree of rows and columns. The terminal's cols and rows then give
// the cell size. A result that does not agree with them is null.

import { exec, layout, layoutOptions, panes, settings, spaces, terminals } from "herdr";

// layout() is the tree as written: apply the `set` patches of the options.
function patches(root) {
  const chosen = layoutOptions();
  const out = {};
  for (const [key, option] of Object.entries(root.options ?? {})) {
    const value = typeof chosen[key] === "boolean" ? (chosen[key] ? "on" : "off") : chosen[key];
    for (const [id, patch] of Object.entries(option.set?.[value] ?? {})) (out[id] ??= []).push(patch);
  }
  return out;
}

function patched(node, list) {
  let out = node;
  for (const { content, ...fields } of list ?? []) {
    out = { ...out, ...fields };
    if (!content?.pane) continue;
    const pane = { ...out.content?.pane, ...content.pane };
    if (content.pane.header) pane.header = { ...out.content?.pane?.header, ...content.pane.header };
    out.content = { ...out.content, pane };
  }
  return out;
}

const inset = (box, dx, dy) => ({ x: box.x + dx, y: box.y + dy, w: box.w - 2 * dx, h: box.h - 2 * dy });

// The sizes of `nodes` along a row or column that has `total` pixels.
function shares(nodes, total, zoom) {
  const sizes = nodes.map((n) => (n.size?.px != null ? n.size.px * zoom : null));
  let open = nodes.map((_, i) => i).filter((i) => sizes[i] === null);
  let left = total - sizes.reduce((sum, s) => sum + (s ?? 0), 0);
  const weight = (i) => nodes[i].size?.weight ?? 1;
  // A child that its min or max stops gives the difference to the others.
  while (open.length) {
    const sum = open.reduce((s, i) => s + weight(i), 0);
    const clamped = open.filter((i) => {
      const want = (left * weight(i)) / sum;
      const size = Math.min(Math.max(want, (nodes[i].min ?? 0) * zoom), (nodes[i].max ?? Infinity) * zoom);
      sizes[i] = size;
      return size !== want;
    });
    if (!clamped.length) break;
    for (const i of clamped) left -= sizes[i];
    open = open.filter((i) => !clamped.includes(i));
  }
  return sizes;
}

// The box of the first node that `wanted` accepts, with that node, or null.
// `gap`: the space between children when the node sets none.
function locate(raw, box, zoom, wanted, patch = {}, gap = 0) {
  const node = patched(raw, patch[raw.id]);
  if (wanted(node)) return { node, box };
  const pad = [node.padding ?? 0].flat();
  const border = node.border?.width ?? 0;
  const inner = inset(box, ((pad[1] ?? pad[0]) + border) * zoom, (pad[0] + border) * zoom);
  const all = node.children ?? [];
  if (node.type === "stack") {
    const shown = all.find((c) => c.id === node.active) ?? all[0];
    return shown ? locate(shown, inner, zoom, wanted, patch, gap) : null;
  }
  const kids = all.filter((c) => !patched(c, patch[c.id]).hidden);
  const row = node.type === "row";
  const between = ((node.gap ?? gap) + (node.divider?.width ?? 0)) * zoom;
  const total = (row ? inner.w : inner.h) - between * (kids.length - 1);
  const sizes = shares(kids.map((c) => patched(c, patch[c.id])), total, zoom);
  let at = row ? inner.x : inner.y;
  for (let i = 0; i < kids.length; i++) {
    const kid = row ? { ...inner, x: at, w: sizes[i] } : { ...inner, y: at, h: sizes[i] };
    const found = locate(kids[i], kid, zoom, wanted, patch, gap);
    if (found) return found;
    at += sizes[i] + between;
  }
  return null;
}

// The cell size that puts `count` cells in `space`. Herdr rounds a cell to
// device pixels (halves at 2x); `guess`, from the font size, settles a tie.
function cellSize(space, count, guess) {
  let best = null;
  for (let size = Math.ceil((2 * (space - 1)) / (count + 1)) / 2; size * count <= space + 1; size += 0.5) {
    if (best === null || Math.abs(size - guess) < Math.abs(best - guess)) best = size;
  }
  return best;
}

// The tree of the splits in the tab of `pane`, or null for a pane that is
// alone or zoomed. herdr-core keeps it in its `herdr-app` document.
export async function readSplits(pane) {
  const self = panes().find((p) => p.pane === pane);
  if (!self || self.zoomed || panes().filter((p) => p.tab === self.tab).length < 2) return null;
  const on = spaces().find((s) => s.tabs.some((t) => t.id === self.tab))?.machine ?? null;
  const request = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "doc.get", params: { name: "herdr-app", on } });
  const { stdout } = await exec("sh", ["-c", `printf '%s\\n' "$1" | hc connect`, "sh", request]);
  const reply = stdout.split("\n").filter(Boolean).map((l) => JSON.parse(l)).find((m) => m.id === 1);
  // This app writes the ids of another machine as `<machine>/<id>`.
  const local = (id) => (on && id.startsWith(on + "/") ? id.slice(on.length + 1) : id);
  const tabs = (reply?.result?.value?.spaces ?? []).flatMap((s) => s.tabs);
  const root = tabs.find((t) => t.id === local(self.tab))?.root;
  return root ? { root, pane: local(pane) } : null;
}

// { x, y, w, h, cols, rows }: the first cell's corner, the cell size and the
// grid size. `splits` comes from readSplits, `viewport` is the window's size.
export function paneGrid(pane, splits, viewport) {
  const root = layout();
  const self = panes().find((p) => p.pane === pane);
  const term = terminals().find((t) => t.address === self?.terminal);
  if (!root || !term?.cols || !term?.rows) return null;
  const alone = self.zoomed || panes().filter((p) => p.tab === self.tab).length < 2;
  if (!alone && !splits) return null;

  const s = /** @type {any} */ (settings());
  const zoom = s.zoom;
  const screen = { x: 0, y: 0, w: viewport.width, h: viewport.height };
  const main = locate(root, screen, zoom, (n) => n.content?.tab === "active", patches(root));
  if (!main) return null;
  const look = main.node.content.pane ?? {};
  let box = main.box;
  if (!alone) {
    box = locate(splits.root, box, zoom, (n) => n.id === splits.pane, {}, look.gap ?? 0)?.box;
    if (!box) return null;
  }
  if (!alone || look.lone) {
    const line = (look.border?.width ?? 0) * zoom;
    box = inset(box, line, line);
    if (look.header && look.header.reveal !== "hover") {
      const height = (look.header.height ?? 0) * zoom;
      box = { ...box, y: box.y + (look.header.position === "bottom" ? 0 : height), h: box.h - height };
    }
  }
  const [padX, padY] = s.terminal_padding;
  box = inset(box, padX * zoom, padY * zoom);
  const font = s.font_size * zoom;
  const w = cellSize(box.w, term.cols, font * 0.6 * s.terminal_cell_width);
  const h = cellSize(box.h, term.rows, font * 1.32 * s.terminal_line_height);
  if (!w || !h) return null;
  // Herdr centers the rows in the space that they do not fill, not the columns.
  const y = box.y + Math.max(0, Math.floor((box.h - term.rows * h) / 2));
  return { x: box.x, y, w, h, cols: term.cols, rows: term.rows };
}
