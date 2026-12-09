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
  /** Type text into the shell (click-to-paste for suggested commands / tutorial steps). */
  paste(text: string): void;
  end(): void;
  focus(): void;
  /** Send a control message on the session socket (skip / diff / peek). */
  send(msg: Record<string, unknown>): void;
}

/** Non-terminal, non-event replies on the socket ({t:"diff"} / {t:"peek"}). */
export type ControlMessage = { t: string; [k: string]: unknown };

interface Props {
  wsUrl: string;
  onEvent?: (e: SessionEvent) => void;
  onClose?: () => void;
  onMessage?: (m: ControlMessage) => void;
  ref?: Ref<TerminalHandle>;
}

/**
 * xterm.js bound to a session WebSocket on the orchestrator. One socket carries both the terminal
 * bytes ({t:"out"}) and the session event stream ({t:"ev"}).
 */
export function Terminal({ wsUrl, onEvent, onClose, onMessage, ref }: Props) {
  const host = useRef<HTMLDivElement>(null);
  const ws = useRef<WebSocket | null>(null);
  const term = useRef<import("@xterm/xterm").Terminal | null>(null);
  const onEventRef = useRef(onEvent);
  const onCloseRef = useRef(onClose);
  onEventRef.current = onEvent;
  onCloseRef.current = onClose;
  const onMessageRef = useRef(onMessage);
  onMessageRef.current = onMessage;

  useImperativeHandle(ref, () => ({
    paste(text) {
      if (ws.current?.readyState === WebSocket.OPEN) ws.current.send(JSON.stringify({ t: "in", d: text }));
      term.current?.focus();
    },
    end() {
      if (ws.current?.readyState === WebSocket.OPEN) ws.current.send(JSON.stringify({ t: "end" }));
    },
    focus() {
      term.current?.focus();
    },
    send(msg) {
      if (ws.current?.readyState === WebSocket.OPEN) ws.current.send(JSON.stringify(msg));
    },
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
      if (disposed || !host.current) return;

      const t = new XTerm({
        cursorBlink: true,
        fontFamily: "var(--font-jetbrains-mono), ui-monospace, SFMono-Regular, Menlo, monospace",
        fontSize: 13,
        lineHeight: 1.2,
        scrollback: 5000,
        allowProposedApi: false,
        theme: {
          background: "#0b1120",
          foreground: "#e2e8f0",
          cursor: "#22c55e",
          selectionBackground: "#334155",
        },
      });
      const fit = new FitAddon();
      t.loadAddon(fit);
      t.loadAddon(new WebLinksAddon());
      t.open(host.current);
      fit.fit();
      term.current = t;

      // Copy/paste: Cmd-C/V work natively on macOS; add Ctrl-Shift-C/V for Linux/Windows.
      t.attachCustomKeyEventHandler((e) => {
        if (e.type !== "keydown" || !e.ctrlKey || !e.shiftKey) return true;
        if (e.code === "KeyC") {
          const sel = t.getSelection();
          if (sel) void navigator.clipboard.writeText(sel);
          return false;
        }
        if (e.code === "KeyV") {
          void navigator.clipboard.readText().then((txt) => sendInput(txt));
          return false;
        }
        return true;
      });

      const sock = new WebSocket(wsUrl);
      ws.current = sock;
      const sendInput = (d: string) => sock.readyState === WebSocket.OPEN && sock.send(JSON.stringify({ t: "in", d }));
      const sendSize = () => sock.readyState === WebSocket.OPEN && sock.send(JSON.stringify({ t: "resize", c: t.cols, r: t.rows }));

      sock.onopen = () => sendSize();
      sock.onmessage = (msg) => {
        const m = JSON.parse(msg.data);
        if (m.t === "out") t.write(m.d);
        else if (m.t === "ev") onEventRef.current?.(m.e);
        else onMessageRef.current?.(m);
      };
      sock.onclose = () => onCloseRef.current?.();
      const dataSub = t.onData(sendInput);

      let resizeTimer: ReturnType<typeof setTimeout> | undefined;
      const ro = new ResizeObserver(() => {
        clearTimeout(resizeTimer);
        resizeTimer = setTimeout(() => {
          fit.fit();
          sendSize();
        }, 80);
      });
      ro.observe(host.current);
      t.focus();

      cleanup = () => {
        ro.disconnect();
        dataSub.dispose();
        sock.close();
        t.dispose();
      };
    })();
    return () => {
      disposed = true;
      cleanup();
    };
  }, [wsUrl]);

  return <div ref={host} className="h-full w-full overflow-hidden bg-ink p-2" />;
}
