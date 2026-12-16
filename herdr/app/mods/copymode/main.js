// Vim-like copy mode for the focused terminal (like Zellij's scrollback mode).
// keys.json: "terminal": { "cmd-e": "mod.open:copymode" }.
//
// The popup takes the keyboard. The cursor is a one-cell terminal selection.
//   h j k l / arrows   move
//   0 ^ $              line start / line end
//   gg G               top of the history / bottom
//   ctrl-u ctrl-d      page up / page down (also ctrl-b ctrl-f)
//   v V                visual (cell / line), again: back to normal
//   e b                end of the next WORD / start of the WORD (vim E B)
//   /                  search (smart case), enter: go to the next match
//   n N                next / previous match, cyclic
//   y                  copy the selection and exit
//   escape             leave visual, else exit; q exits
//
// Search and e/b read the attached view with terminalRows, which uses the same
// cell coordinates as the selection and does not touch it or subscribe to
// output, so reading the text never redraws the window.
//
// Herdr runs commands after the call returns, so a selection read right after
// run() is stale. A move in normal mode is an adjust_selection (Herdr clamps it
// and scrolls the view); when the new selection arrives, settle() shrinks it
// back to one cell at its moving end. Jumps (search, e/b) use terminal.select
// with an exact `to`, one command and one redraw instead of walking there with
// adjust_selection.

import { View, div } from "gpui-kit";
import { h_flex } from "gpui-base";
import { checking, closeOverlay, focused, notify, props, run, terminalRows, terminals, theme } from "herdr";

const MOVES = {
  h: "left", left: "left",
  j: "down", down: "down",
  k: "up", up: "up",
  l: "right", right: "right",
  "0": "line_start", "^": "line_start", home: "line_start",
  $: "line_end", end: "line_end",
  G: "end",
};
const CTRL_MOVES = { u: "page_up", b: "page_up", d: "page_down", f: "page_down" };

const same = (a, b) => a && b && a.row === b.row && a.col === b.col;
const before = (a, b) => a.row < b.row || (a.row === b.row && a.col < b.col);

// The visible text as lines of {ch, row, col}: soft-wrapped rows are joined,
// every cell already carries the coordinates a selection uses. Reads in
// batches of at most 128 rows and never changes the selection.
function readLines(term) {
  let batch = terminalRows(term, 0, 128);
  if (!batch) return [];
  const total = batch.total;
  const lines = [];
  let from = 0;
  let prevWrapped = false;
  while (batch && from < total) {
    for (let i = 0; i < batch.rows.length; i++) {
      const r = batch.rows[i];
      const chars = [];
      let col = 0;
      for (const c of r.cells) {
        const text = c.text || " ";
        for (const ch of Array.from(text)) chars.push({ ch, row: from + i, col });
        col += c.wide ? 2 : 1;
      }
      if (prevWrapped && lines.length) lines[lines.length - 1].push(...chars);
      else lines.push(chars);
      prevWrapped = r.wrapped;
    }
    if (!batch.rows.length) break;
    from += batch.rows.length;
    if (from < total) batch = terminalRows(term, from, Math.min(128, total - from));
    else batch = null;
  }
  for (const chars of lines) {
    while (chars.length && /\s/.test(chars[chars.length - 1].ch)) chars.pop();
  }
  while (lines.length && !lines[lines.length - 1].length) lines.pop();
  return lines;
}

const cell = (c) => ({ row: c.row, col: c.col });

// Every match of `query` (smart case), as cells, in order.
function findMatches(lines, query) {
  const fold = query === query.toLowerCase();
  const needle = Array.from(fold ? query.toLowerCase() : query);
  const out = [];
  for (const chars of lines) {
    const hay = chars.map((c) => (fold ? c.ch.toLowerCase() : c.ch));
    for (let i = 0; i + needle.length <= hay.length; i++) {
      let ok = true;
      for (let j = 0; j < needle.length && ok; j++) ok = hay[i + j] === needle[j];
      if (ok) out.push(cell(chars[i]));
    }
  }
  return out;
}

// Every WORD (a run of characters that are not blank), as {start, end} cells.
function findWords(lines) {
  const out = [];
  for (const chars of lines) {
    let start = -1;
    for (let i = 0; i <= chars.length; i++) {
      const blank = i === chars.length || /\s/.test(chars[i].ch);
      if (!blank && start < 0) start = i;
      if (blank && start >= 0) {
        out.push({ start: cell(chars[start]), end: cell(chars[i - 1]) });
        start = -1;
      }
    }
  }
  return out;
}

export default class CopyMode extends View {
  init(_props, cx) {
    this.mode = "normal"; // "normal" | "visual" | "line"
    this.pendingG = false;
    this.cur = null; // the cursor cell, once Herdr reports it
    this.anchor = null; // visual: where the selection started
    this.vend = null; // visual: the moving end, when known (else read it)
    this.settling = false;
    this.input = null; // the query while it is typed, else null
    this.moves = 0; // invalidates the timer from an older move
    this.query = "";
    this.status = ""; // "3/12", "no match", ...
    this.handle = cx.focus_handle();
    if (checking()) return;

    this.term = focused()?.terminal;
    if (!this.term) {
      notify({ title: "Copy mode", body: "No focused terminal", level: "warning" });
      this.exit();
      return;
    }
    this.handle.focus();
    cx.timer.after(100, () => this.handle.focus());
    this.settling = true;
    this.cmd("terminal.select", { at: "cursor" });
  }

  async close(_cx) {
    if (this.term) run("terminal.clear_selection", { terminal: this.term });
  }

  cmd(name, args = {}) {
    run(name, { terminal: this.term, ...args });
  }

  exit() {
    closeOverlay(props().overlay);
  }

  selection() {
    return terminals().find((t) => t.address === this.term)?.selection ?? null;
  }

  // Normal mode: when a move arrives, keep one cell at its moving end.
  // `force`: the timer after a move; at an edge the selection does not change.
  settle(force = false) {
    if (!this.settling || this.mode !== "normal") return;
    const s = this.selection();
    if (!s) return;
    if (!force && this.cur && same(s.start, this.cur) && same(s.end, this.cur)) return;
    this.settling = false;
    this.cur = s.end;
    if (!same(s.start, s.end)) this.cmd("terminal.select", { at: s.end });
  }

  move(direction, cx) {
    if (this.mode === "normal") {
      if (!this.cur) return;
      this.settling = true;
    }
    this.vend = null;
    this.cmd("terminal.adjust_selection", { direction });
    // A move at the edge changes nothing, so no live update comes: check again.
    // Only the newest move's timer looks, and it never notifies: a real
    // selection change already re-rendered the window.
    const id = ++this.moves;
    cx.timer.after(150, () => {
      if (id !== this.moves) return;
      this.settle(true);
      if (this.mode !== "normal" && !this.vend) this.vend = this.selection()?.end ?? null;
    });
  }

  visual(mode) {
    this.moves++;
    if (this.mode === mode) {
      this.mode = "normal";
      if (this.cur) this.cmd("terminal.select", { at: this.cur });
      return;
    }
    const at = this.here();
    if (!at) return;
    this.mode = mode;
    this.anchor = at;
    this.vend = mode === "visual" ? at : null;
    this.cmd("terminal.select", { at, mode: mode === "line" ? "line" : "cell" });
  }

  // The cell a move starts from: the cursor, or the moving end in visual.
  here() {
    if (this.mode === "normal") return this.cur;
    return this.vend ?? this.selection()?.end ?? null;
  }

  // Read the text, with rows as the selection counts them. terminalRows reads
  // the view without moving the selection, so nothing here redraws or scrolls.
  grid() {
    return readLines(this.term);
  }

  // Run `job(lines, from)` on the text; it returns the cell to go to, or null.
  withText(job) {
    const from = this.here();
    if (!from) return;
    try {
      const lines = this.grid();
      const to = job(lines, from);
      if (!to) return;
      if (this.mode === "normal") this.goTo(to);
      else this.goVisual(to);
    } catch (err) {
      this.status = `failed: ${err?.message ?? err}`;
    }
  }

  // Go to the next match of this.query (`reverse`: the previous one), cyclic.
  search(reverse) {
    if (!this.query) return;
    this.withText((lines, from) => {
      const found = findMatches(lines, this.query);
      if (!found.length) {
        this.status = `no match: ${this.query}`;
        return null;
      }
      let i = -1;
      if (reverse) for (let j = found.length - 1; j >= 0 && i < 0; j--) { if (before(found[j], from)) i = j; }
      else i = found.findIndex((m) => before(from, m));
      const wrapped = i < 0;
      if (wrapped) i = reverse ? found.length - 1 : 0;
      this.status = `${this.query}  ${i + 1}/${found.length}${wrapped ? "  (wrap)" : ""}`;
      return found[i];
    });
  }

  // vim E (`back` false: end of the next WORD) and B (start of the WORD).
  word(back) {
    this.withText((lines, from) => {
      const words = findWords(lines);
      if (!back) return words.find((w) => before(from, w.end))?.end ?? null;
      for (let j = words.length - 1; j >= 0; j--) if (before(words[j].start, from)) return words[j].start;
      return null;
    });
  }

  // Normal mode: put the cursor on `to`. With `to` the view follows the exact
  // moving end, and both endpoints are the same cell: one command, one redraw.
  goTo(to) {
    this.moves++;
    this.settling = false;
    this.cur = to;
    this.cmd("terminal.select", { at: to, to });
  }

  // Visual: move the end to `to`, keeping the anchor. `to` sets both exact
  // endpoints in one command and scrolls the view there, instead of walking
  // there with hundreds of adjust_selection commands.
  goVisual(to) {
    const from = this.anchor ?? this.here();
    if (!from) return;
    this.moves++;
    this.vend = to;
    this.cmd("terminal.select", {
      at: from, to,
      mode: this.mode === "line" ? "line" : "cell",
    });
  }

  onSearchKey(e, cx) {
    const k = e.key;
    if (k === "escape") {
      this.input = null;
    } else if (k === "enter") {
      if (this.input) this.query = this.input;
      this.input = null;
      this.search(false);
      cx.notify();
      return;
    } else if (k === "backspace") {
      if (!this.input) this.input = null;
      else this.input = Array.from(this.input).slice(0, -1).join("");
    } else if (e.key_char && !e.modifiers.control && !e.modifiers.platform) {
      this.input += e.key_char;
    }
    cx.notify();
  }

  yank() {
    if (this.mode === "normal") return;
    run("terminal.copy");
    this.exit();
  }

  onKey(e, cx) {
    const k = e.key_char && !e.modifiers.control ? e.key_char : e.key;
    const ctrl = e.modifiers.control;
    cx.stop_propagation();
    if (this.input !== null) return this.onSearchKey(e, cx);
    const redraw = this.status !== "" || this.pendingG;
    this.status = "";

    if (k === "/" && !ctrl) {
      this.input = "";
      this.pendingG = false;
      return cx.notify();
    }
    if ((k === "n" || k === "N") && !ctrl) {
      this.search(k === "N");
      return cx.notify();
    }
    if (k === "escape") {
      if (this.mode === "normal") return this.exit();
      const end = this.here();
      this.moves++;
      this.mode = "normal";
      this.cur = end ?? this.cur;
      if (this.cur) this.cmd("terminal.select", { at: this.cur });
      return cx.notify();
    }
    if (ctrl && CTRL_MOVES[k]) {
      this.move(CTRL_MOVES[k], cx);
    } else if (ctrl) {
      return;
    } else if (k === "g") {
      if (this.pendingG) this.move("home", cx);
      this.pendingG = !this.pendingG;
      return cx.notify();
    } else if (k === "e" || k === "b") {
      this.word(k === "b");
    } else if (MOVES[k]) {
      this.move(MOVES[k], cx);
    } else if (k === "v") {
      this.visual("visual");
    } else if (k === "V") {
      this.visual("line");
    } else if (k === "y") {
      return this.yank();
    } else if (k === "q") {
      return this.exit();
    }
    this.pendingG = false;
    // Moves change the selection, which already re-renders; only notify to
    // clear an old status or the pending-g indicator.
    if (redraw) cx.notify();
  }

  render(cx) {
    this.settle();
    const t = theme();
    const label = { normal: "COPY", visual: "VISUAL", line: "V-LINE" }[this.mode];
    const color = this.mode === "normal" ? t.accent : t.done;
    const hint = this.input !== null
      ? "/" + this.input + "▏"
      : this.status || (this.mode === "normal"
        ? "hjkl e b 0 $ gg G ^u ^d · / n N · v V · q exit"
        : "move · / n N · y copy · esc back");
    return h_flex()
      .id("copymode")
      .track_focus(this.handle)
      .on_key_down((e, cx) => this.onKey(e, cx))
      .size_full()
      .px(12)
      .gap(10)
      .items_center()
      .bg(t.popover)
      .text_size(12)
      .child(div().px(6).py(1).rounded(4).bg(color).text_color(t.background).font_semibold().child(label))
      .child(div().text_color(t.foreground).child(this.pendingG ? "g" : ""))
      .child(div().flex_1().truncate().text_color(this.input !== null || this.status ? t.foreground : t.muted).child(hint));
  }
}
