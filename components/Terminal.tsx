"use client";

import { useEffect, useImperativeHandle, useRef, type Ref } from "react";
import "@xterm/xterm/css/xterm.css";

export interface SessionEvent {
  ts: string;
  session: string;
  type: string;
  ms?: number;
  [k: string]: unknown;
}

export interface TerminalHandle {
  /** Type text into the shell (click-to-run for suggested commands and tour steps). */
  paste(text: string): void;
  focus(): void;
  /** Ask Claude ran a command (server-side): show it like a typed one, then its output, then the prompt again. */
  claudeBegin(command: string): void;
  claudeOut(data: string): void;
  claudeEnd(cwd?: string): void;
  /** A command (typed or Claude's) is running. */
  busy(): boolean;
  size(): { cols: number; rows: number };
}

interface Props {
  sessionId: string;
  /** The prompt is ready: print the banner and start accepting commands. */
  ready: boolean;
  repo: { owner: string; name: string };
  onEvent: (e: SessionEvent) => void;
  /** Typing `exit` (or Ctrl-D on an empty line). */
  onExit: () => void;
  /** The server says the session is over (idle or time limit hit while the tab was open). */
  onGone: () => void;
  /** Any keystroke (for the idle timer). */
  onActivity?: () => void;
  ref?: Ref<TerminalHandle>;
}

const WORKDIR = "/workspace/repo";
const C = { reset: "\x1b[0m", dim: "\x1b[2m", green: "\x1b[32m", blue: "\x1b[34m", red: "\x1b[31m", coral: "\x1b[38;2;244;165;155m" };

/**
 * xterm.js plus a small line editor that runs here in the browser (there is no machine to talk to between
 * commands). Each submitted command is one POST that streams its VM's output back as NDJSON. While it runs,
 * keystrokes go to that VM's terminal through /input (REPLs, prompts, Ctrl-C).
 */
export function Terminal({ sessionId, ready, repo, onEvent, onExit, onGone, onActivity, ref }: Props) {
  const host = useRef<HTMLDivElement>(null);
  const shell = useRef<Shell | null>(null);
  const cb = useRef({ onEvent, onExit, onGone, onActivity });
  cb.current = { onEvent, onExit, onGone, onActivity };

  useImperativeHandle(ref, () => ({
    paste(text) {
      shell.current?.input(text);
      shell.current?.focus();
    },
    focus() {
      shell.current?.focus();
    },
    claudeBegin: (c) => shell.current?.claudeBegin(c),
    claudeOut: (d) => shell.current?.claudeOut(d),
    claudeEnd: (cwd) => shell.current?.claudeEnd(cwd),
    busy: () => shell.current?.busy() ?? false,
    size: () => shell.current?.size() ?? { cols: 100, rows: 30 },
  }));

  useEffect(() => {
    let disposed = false;
    let cleanup = () => {};
    (async () => {
      const [{ Terminal: XTerm }, { FitAddon }, { WebLinksAddon }] = await Promise.all([
        import("@xterm/xterm"),
        import("@xterm/addon-fit"),
        import("@xterm/addon-web-links"),
      ]);
      // xterm measures glyphs itself and can't resolve CSS variables, so pass the real font names (from next/font) and
      // wait for the font to load: measuring a fallback font gives too-wide cells and early line wraps.
      const mono = getComputedStyle(document.documentElement).getPropertyValue("--font-jetbrains-mono").trim();
      const fontFamily = `${mono ? `${mono}, ` : ""}ui-monospace, SFMono-Regular, Menlo, monospace`;
      await document.fonts.load(`13px ${fontFamily}`).catch(() => {});
      if (disposed || !host.current) return;
      const t = new XTerm({
        cursorBlink: true,
        fontFamily,
        fontSize: 13,
        lineHeight: 1.2,
        scrollback: 5000,
        theme: { background: "#100e0d", foreground: "#f2e8e3", cursor: "#22c55e", selectionBackground: "#4d4542" },
      });
      const fit = new FitAddon();
      t.loadAddon(fit);
      t.loadAddon(new WebLinksAddon());
      t.open(host.current);
      fit.fit();
      const sh = new Shell(t, sessionId, repo, cb);
      shell.current = sh;

      // Copy/paste: Cmd-C/V work natively on macOS; add Ctrl-Shift-C/V for Linux/Windows.
      t.attachCustomKeyEventHandler((e) => {
        if (e.type !== "keydown" || !e.ctrlKey || !e.shiftKey) return true;
        if (e.code === "KeyC") {
          const sel = t.getSelection();
          if (sel) void navigator.clipboard.writeText(sel);
          return false;
        }
        if (e.code === "KeyV") {
          void navigator.clipboard.readText().then((txt) => sh.input(txt));
          return false;
        }
        return true;
      });
      const dataSub = t.onData((d) => {
        cb.current.onActivity?.();
        sh.input(d);
      });
      const sizeSub = t.onResize(() => sh.resized());
      let resizeTimer: ReturnType<typeof setTimeout> | undefined;
      const ro = new ResizeObserver(() => {
        clearTimeout(resizeTimer);
        resizeTimer = setTimeout(() => fit.fit(), 80);
      });
      ro.observe(host.current);
      t.focus();
      cleanup = () => {
        ro.disconnect();
        dataSub.dispose();
        sizeSub.dispose();
        sh.dispose();
        t.dispose();
      };
    })();
    return () => {
      disposed = true;
      shell.current = null;
      cleanup();
    };
    // The terminal lives for one session.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId]);

  useEffect(() => {
    if (!ready) return;
    // The xterm import is async; wait for it.
    const id = setInterval(() => {
      if (shell.current) {
        shell.current.start();
        clearInterval(id);
      }
    }, 20);
    return () => clearInterval(id);
  }, [ready, sessionId]);

  return <div ref={host} className="h-full w-full overflow-hidden bg-ink p-2" />;
}

type Callbacks = { current: Pick<Props, "onEvent" | "onExit" | "onGone" | "onActivity"> };

class Shell {
  private ready = false;
  private line = "";
  private cursor = 0;
  private history: string[] = [];
  private histIdx = -1;
  private typeahead = "";
  private cwd = WORKDIR;
  private running?: AbortController;
  private gone = false;
  // Input for a running command, coalesced so keystrokes arrive in order.
  private pendingInput = "";
  private sending = false;
  // A command Claude is running: its output is written here; the visitor's typing waits in typeahead.
  private claude = false;
  private claudeLast = "\n";

  constructor(
    private t: import("@xterm/xterm").Terminal,
    private id: string,
    private repo: { owner: string; name: string },
    private cb: Callbacks,
  ) {}

  focus() {
    this.t.focus();
  }

  dispose() {
    this.gone = true;
    this.running?.abort();
  }

  start() {
    if (this.ready) return;
    this.ready = true;
    this.t.write(
      `${C.dim}Serverless shell: every command boots a fresh microVM.\r\n` +
        `Repo disk read-only, your own disk read-write.${C.reset}\r\n\r\n`,
    );
    this.prompt();
    this.drain();
  }

  busy() {
    return !!this.running || this.claude;
  }

  size() {
    return { cols: this.t.cols, rows: this.t.rows };
  }

  claudeBegin(command: string) {
    if (this.gone) return;
    this.claude = true;
    this.claudeLast = "\n";
    const shown = command.length > 300 ? `${command.slice(0, 300)}…` : command;
    this.t.write(`\r\x1b[K${this.promptText()}${shown.replace(/\n/g, "\r\n> ")}  ${C.coral}(Claude)${C.reset}\r\n`);
  }

  claudeOut(data: string) {
    if (this.gone || !this.claude || !data) return;
    this.t.write(data);
    this.claudeLast = data.at(-1)!;
  }

  claudeEnd(cwd?: string) {
    if (this.gone || !this.claude) return;
    if (this.claudeLast !== "\n") this.t.write(`${C.dim}⏎${C.reset}\r\n`);
    this.claude = false;
    if (cwd && !this.running) this.cwd = cwd;
    if (this.running) return;
    // Back to the prompt, with whatever the visitor had half-typed.
    this.t.write(this.promptText());
    const keep = this.line;
    this.line = "";
    this.cursor = 0;
    this.edit(keep);
    this.drain();
  }

  input(data: string) {
    if (this.gone) return;
    if (this.claude) {
      this.typeahead += data;
      return;
    }
    if (this.running) {
      this.pendingInput += data;
      void this.flushInput();
      return;
    }
    if (!this.ready) {
      this.typeahead += data;
      return;
    }
    this.edit(data);
  }

  resized() {
    if (this.running) void this.post("input", { c: this.t.cols, r: this.t.rows });
  }

  private async flushInput() {
    if (this.sending || !this.pendingInput) return;
    this.sending = true;
    while (this.pendingInput && this.running) {
      const d = this.pendingInput;
      this.pendingInput = "";
      await this.post("input", { d });
    }
    this.sending = false;
  }

  private post(path: string, body: unknown) {
    return fetch(`/api/session/${this.id}/${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }).catch(() => null);
  }

  private promptText() {
    const rel = this.cwd === WORKDIR ? "" : this.cwd.startsWith(WORKDIR + "/") ? this.cwd.slice(WORKDIR.length) : ` ${this.cwd}`;
    return `${C.green}visitor@archil${C.reset}:${C.blue}${this.repo.name}${rel}${C.reset}$ `;
  }
  private prompt() {
    this.line = "";
    this.cursor = 0;
    this.histIdx = -1;
    this.t.write(this.promptText());
  }
  private redraw() {
    const back = this.line.length - this.cursor;
    this.t.write(`\r${this.promptText()}${this.line}\x1b[K${back ? `\x1b[${back}D` : ""}`);
  }

  private drain() {
    if (!this.typeahead || this.running || this.claude || !this.ready || this.gone) return;
    const t = this.typeahead;
    this.typeahead = "";
    this.edit(t);
  }

  /** Minimal readline: insert, backspace, delete, ←/→, home/end, ↑/↓ history, ^A ^E ^C ^D ^L ^U ^W. */
  private edit(data: string) {
    for (let i = 0; i < data.length; i++) {
      const ch = data[i];
      if (ch === "\x1b") {
        const m = /^\x1b(?:\[([0-9;]*)([A-Za-z~])|O([A-Za-z]))/.exec(data.slice(i));
        if (!m) continue;
        i += m[0].length - 1;
        const key = (m[2] ?? m[3]) + (m[1] ? `:${m[1]}` : "");
        if (key === "D" && this.cursor > 0) this.cursor--;
        else if (key === "C" && this.cursor < this.line.length) this.cursor++;
        else if (key === "H" || key === "~:1") this.cursor = 0;
        else if (key === "F" || key === "~:4") this.cursor = this.line.length;
        else if (key === "~:3" && this.cursor < this.line.length) this.line = this.line.slice(0, this.cursor) + this.line.slice(this.cursor + 1);
        else if (key === "A" || key === "B") {
          if (!this.history.length) continue;
          if (key === "A") this.histIdx = this.histIdx === -1 ? this.history.length - 1 : Math.max(0, this.histIdx - 1);
          else this.histIdx = this.histIdx === -1 ? -1 : this.histIdx + 1;
          if (this.histIdx >= this.history.length) this.histIdx = -1;
          this.line = this.histIdx === -1 ? "" : this.history[this.histIdx];
          this.cursor = this.line.length;
        }
        this.redraw();
        continue;
      }
      if (ch === "\r" || ch === "\n") {
        if (ch === "\r" && data[i + 1] === "\n") i++;
        const line = this.line;
        this.t.write("\r\n");
        this.typeahead = data.slice(i + 1) + this.typeahead;
        void this.submit(line);
        return;
      }
      if (ch === "\x7f" || ch === "\b") {
        if (this.cursor > 0) {
          this.line = this.line.slice(0, this.cursor - 1) + this.line.slice(this.cursor);
          this.cursor--;
          this.redraw();
        }
        continue;
      }
      if (ch === "\x03") {
        this.t.write("^C\r\n");
        this.prompt();
        continue;
      }
      if (ch === "\x04") {
        if (!this.line) {
          this.t.write("exit\r\n");
          this.gone = true;
          this.cb.current.onExit();
          return;
        }
        continue;
      }
      if (ch === "\x0c") {
        this.t.write("\x1b[H\x1b[2J");
        this.redraw();
        continue;
      }
      if (ch === "\x15") {
        this.line = this.line.slice(this.cursor);
        this.cursor = 0;
        this.redraw();
        continue;
      }
      if (ch === "\x17") {
        const before = this.line.slice(0, this.cursor).replace(/\S+\s*$/, "");
        this.line = before + this.line.slice(this.cursor);
        this.cursor = before.length;
        this.redraw();
        continue;
      }
      if (ch === "\x01") {
        this.cursor = 0;
        this.redraw();
        continue;
      }
      if (ch === "\x05") {
        this.cursor = this.line.length;
        this.redraw();
        continue;
      }
      if (ch === "\t") {
        this.t.write("\x07"); // no completion: each keystroke would need a VM
        continue;
      }
      if (ch < " ") continue;
      this.line = this.line.slice(0, this.cursor) + ch + this.line.slice(this.cursor);
      this.cursor++;
      if (this.cursor === this.line.length) this.t.write(ch);
      else this.redraw();
    }
  }

  private async submit(raw: string) {
    const line = raw.trim();
    if (!line) {
      this.prompt();
      this.drain();
      return;
    }
    if (this.history.at(-1) !== line) this.history.push(line);
    if (this.history.length > 200) this.history.shift();
    if (line === "exit" || line === "logout") {
      this.gone = true;
      this.cb.current.onExit();
      return;
    }
    if (line === "clear") {
      this.t.write("\x1b[H\x1b[2J");
    } else {
      await this.run(raw);
    }
    if (this.gone) return;
    this.prompt();
    this.drain();
  }

  private async run(command: string) {
    const ac = new AbortController();
    this.running = ac;
    let lastChar = "\n";
    try {
      const res = await fetch(`/api/session/${this.id}/run`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ command, cols: this.t.cols, rows: this.t.rows }),
        signal: ac.signal,
      });
      if (!res.ok || !res.body) {
        const j = await res.json().catch(() => ({}));
        this.t.write(`${C.red}archil.run: ${j.error ?? `request failed (${res.status})`}${C.reset}\r\n`);
        if (res.status === 401) this.gone = true;
        return;
      }
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let buf = "";
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let nl: number;
        while ((nl = buf.indexOf("\n")) >= 0) {
          const raw = buf.slice(0, nl);
          buf = buf.slice(nl + 1);
          if (!raw) continue;
          const l = JSON.parse(raw);
          if (l.t === "out") {
            this.t.write(l.d);
            if (l.d) lastChar = l.d.at(-1);
          } else if (l.t === "ev") {
            if (l.e.type === "command_finished" && typeof l.e.cwd === "string") this.cwd = l.e.cwd;
            this.cb.current.onEvent(l.e);
          } else if (l.t === "error") {
            if (lastChar !== "\n") this.t.write("\r\n");
            this.t.write(`${C.red}archil.run: ${l.message}${C.reset}\r\n`);
            lastChar = "\n";
            if (l.status === 410) {
              this.gone = true;
              this.cb.current.onGone();
            }
          }
        }
      }
    } catch (e) {
      if (!this.gone) this.t.write(`\r\n${C.red}archil.run: lost the connection to that command (${(e as Error).message})${C.reset}\r\n`);
    } finally {
      this.running = undefined;
      this.pendingInput = "";
    }
  }
}
