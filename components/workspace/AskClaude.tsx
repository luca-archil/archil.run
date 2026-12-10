"use client";

import { ArrowUp, Check, Loader2, SquareTerminal, X } from "lucide-react";
import { ClawBot } from "../ClawBot";
import { useEffect, useRef, useState, type RefObject } from "react";
import type { SessionEvent, TerminalHandle } from "../Terminal";

type Part = { k: "text"; d: string } | { k: "cmd"; d: string; exit?: number; ms?: number };
type Msg = { role: "user"; text: string } | { role: "claude"; parts: Part[]; error?: string; done?: boolean };

const CALM_AFTER_MS = 60_000; // after this, longer pauses between hops

const STARTERS = ["What does this project do?", "Show me it working", "Run the tests and summarize"];

/**
 * Ask Claude: a floating button over the terminal. Nothing is sent until the visitor asks something. Claude reads the
 * code and runs commands on the visitor's disk (server-side, assistant.ts); each command also appears in the terminal.
 */
export function AskClaude({ sessionId, repoName, term, onEvent }: { sessionId: string; repoName: string; term: RefObject<TerminalHandle | null>; onEvent: (e: SessionEvent) => void }) {
  const [available, setAvailable] = useState(false);
  const [open, setOpen] = useState(false);
  const [msgs, setMsgs] = useState<Msg[]>([]);
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [left, setLeft] = useState<number | null>(null);
  const [notice, setNotice] = useState("");
  const scroller = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const abort = useRef<AbortController | null>(null);
  const launcher = useRef<HTMLButtonElement>(null);
  const mascot = useRef<SVGSVGElement>(null);
  // On every page load, until it's clicked, the launcher hops up and down the terminal's right edge (on the divider,
  // clear of the text), pausing between hops (longer pauses after CALM_AFTER_MS). Clicking docks it in the corner.
  // It sits docked instead while the screen is narrow (no divider) or the visitor prefers reduced motion.
  const [clicked, setClicked] = useState(false);
  const [canHop, setCanHop] = useState(false);
  const docked = clicked || !canHop;
  const hovered = useRef(false);

  useEffect(() => {
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)");
    const wide = window.matchMedia("(min-width: 1024px)");
    const sync = () => setCanHop(!reduced.matches && wide.matches);
    sync();
    reduced.addEventListener("change", sync);
    wide.addEventListener("change", sync);
    return () => {
      reduced.removeEventListener("change", sync);
      wide.removeEventListener("change", sync);
    };
  }, []);

  useEffect(() => {
    const el = launcher.current;
    if (docked || open || !available || !el) return;
    let y = Math.max(24, (el.parentElement?.clientHeight ?? 400) * 0.45);
    el.style.transform = `translateY(${y}px)`;
    let timer: ReturnType<typeof setTimeout>;
    const started = Date.now();
    const hop = () => {
      if (!hovered.current) {
        const h = el.parentElement?.clientHeight ?? 400;
        const lo = 24;
        const hi = Math.max(lo + 1, h - el.offsetHeight - 96); // stay clear of the docked spot at the bottom
        let next = lo + Math.random() * (hi - lo);
        if (Math.abs(next - y) < 90) next = y > (lo + hi) / 2 ? Math.max(lo, y - 140) : Math.min(hi, y + 140);
        const mid = (y + next) / 2 - 18;
        el.animate(
          [{ transform: `translate(0, ${y}px)` }, { transform: `translate(-16px, ${mid}px) rotate(-8deg)` }, { transform: `translate(0, ${next}px)` }],
          { duration: 620, easing: "cubic-bezier(.34,1.4,.64,1)", fill: "forwards" },
        );
        // land with a little squash
        setTimeout(() => mascot.current?.animate([{ transform: "scale(1.18, .82)" }, { transform: "scale(.94, 1.06)" }, { transform: "scale(1)" }], { duration: 320, easing: "ease-out" }), 560);
        y = next;
      }
      const calm = Date.now() - started > CALM_AFTER_MS;
      timer = setTimeout(hop, calm ? 4000 + Math.random() * 3000 : 1500 + Math.random() * 1300);
    };
    timer = setTimeout(hop, 900);
    return () => {
      clearTimeout(timer);
      el.getAnimations().forEach((a) => a.cancel());
      el.style.transform = "";
    };
  }, [docked, open, available]);

  useEffect(() => {
    fetch(`/api/session/${sessionId}/ask`)
      .then((r) => r.json())
      .then((j) => {
        setAvailable(!!j.available);
        setLeft((l) => l ?? j.perSession ?? null);
      })
      .catch(() => {});
    return () => abort.current?.abort();
  }, [sessionId]);

  useEffect(() => {
    scroller.current?.scrollTo({ top: scroller.current.scrollHeight });
  }, [msgs]);

  useEffect(() => {
    if (open) input.current?.focus();
  }, [open]);

  if (!available) return null;

  const update = (fn: (m: Extract<Msg, { role: "claude" }>) => Extract<Msg, { role: "claude" }>) =>
    setMsgs((all) => {
      const last = all.at(-1);
      return last?.role === "claude" ? [...all.slice(0, -1), fn(last)] : all;
    });

  const send = async (question: string) => {
    const q = question.trim();
    if (!q || busy) return;
    if (term.current?.busy()) {
      setNotice("Wait for the command in the terminal to finish.");
      return;
    }
    setNotice("");
    // Earlier questions and answers, text only, for follow-ups.
    const history: { q: string; a: string }[] = [];
    for (let i = 0; i + 1 < msgs.length; i++) {
      const u = msgs[i];
      const c = msgs[i + 1];
      if (u.role === "user" && c.role === "claude") history.push({ q: u.text, a: c.parts.map((p) => (p.k === "text" ? p.d : `[ran \`${p.d.slice(0, 200)}\`, exit ${p.exit ?? "?"}]`)).join("\n") });
    }
    setMsgs((all) => [...all, { role: "user", text: q }, { role: "claude", parts: [] }]);
    setDraft("");
    setBusy(true);
    const ac = new AbortController();
    abort.current = ac;
    let inCmd = false;
    try {
      const res = await fetch(`/api/session/${sessionId}/ask`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ question: q, history: history.slice(-4), ...(term.current?.size() ?? {}) }),
        signal: ac.signal,
      });
      if (!res.ok || !res.body) {
        const j = await res.json().catch(() => ({}));
        update((m) => ({ ...m, error: j.error ?? `Request failed (${res.status}).` }));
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
          if (l.t === "out") term.current?.claudeOut(l.d);
          else if (l.t === "ev") onEvent(l.e);
          else if (l.t === "error") update((m) => ({ ...m, error: l.message }));
          else if (l.t === "bot") {
            const b = l.l;
            if (b.k === "text") update((m) => ({ ...m, parts: [...m.parts, { k: "text", d: b.d }] }));
            else if (b.k === "cmd") {
              inCmd = true;
              term.current?.claudeBegin(b.d);
              update((m) => ({ ...m, parts: [...m.parts, { k: "cmd", d: b.d }] }));
            } else if (b.k === "cmd_done") {
              inCmd = false;
              term.current?.claudeEnd();
              update((m) => {
                const parts = [...m.parts];
                const i = parts.findLastIndex((p) => p.k === "cmd");
                if (i >= 0) parts[i] = { ...(parts[i] as Extract<Part, { k: "cmd" }>), exit: b.exit, ms: b.ms };
                return { ...m, parts };
              });
            } else if (b.k === "done") setLeft(b.left);
          }
        }
      }
    } catch (e) {
      if (!ac.signal.aborted) update((m) => ({ ...m, error: `Lost the connection (${(e as Error).message}).` }));
    } finally {
      if (inCmd) term.current?.claudeEnd();
      update((m) => ({ ...m, done: true }));
      setBusy(false);
      abort.current = null;
    }
  };

  const stop = () => abort.current?.abort();

  return (
    <>
      {open && (
        <div
          role="dialog"
          aria-label="Ask Claude"
          onKeyDown={(e) => e.key === "Escape" && setOpen(false)}
          className="absolute bottom-[4.25rem] right-4 z-20 flex h-[min(480px,calc(100%-5.5rem))] w-[min(370px,calc(100%-2rem))] flex-col overflow-hidden rounded-xl border border-line-strong bg-card shadow-2xl shadow-black/50"
        >
          <div className="flex shrink-0 items-center gap-2 border-b border-line px-3.5 py-2.5">
            <ClawBot className="size-5" />
            <p className="min-w-0 flex-1 truncate text-sm font-medium">
              Ask Claude about <span className="font-mono text-dim">{repoName}</span>
            </p>
            <button onClick={() => setOpen(false)} aria-label="Close" className="cursor-pointer rounded p-1 text-faint transition-colors hover:bg-muted hover:text-fg">
              <X className="size-4" aria-hidden />
            </button>
          </div>

          <div ref={scroller} className="min-h-0 flex-1 space-y-3 overflow-y-auto px-3.5 py-3 text-sm" aria-live="polite">
            {!msgs.length && (
              <div className="space-y-3">
                <p className="leading-relaxed text-dim">
                  Ask anything about this repo. Claude reads the code and runs commands on your disk to answer, each in a fresh VM. You&apos;ll see them in the terminal.
                </p>
                <div className="flex flex-col items-start gap-1.5">
                  {STARTERS.map((s) => (
                    <button
                      key={s}
                      onClick={() => void send(s)}
                      className="cursor-pointer rounded-full border border-line px-3 py-1 text-left text-xs text-stone-300 transition-colors hover:border-disk/50 hover:text-fg"
                    >
                      {s}
                    </button>
                  ))}
                </div>
              </div>
            )}
            {msgs.map((m, i) =>
              m.role === "user" ? (
                <p key={i} className="ml-8 rounded-lg bg-muted px-3 py-2 leading-relaxed">
                  {m.text}
                </p>
              ) : (
                <div key={i} className="space-y-2">
                  {m.parts.map((p, j) =>
                    p.k === "text" ? (
                      <Rich key={j} text={p.d} />
                    ) : (
                      <div key={j} className="flex items-center gap-2 rounded-md border border-line bg-ink px-2.5 py-1.5 font-mono text-[11px] text-dim">
                        <SquareTerminal className="size-3.5 shrink-0 text-faint" aria-hidden />
                        <span className="min-w-0 flex-1 truncate" title={p.d}>
                          $ {p.d}
                        </span>
                        {p.exit === undefined ? (
                          <Loader2 className="size-3.5 shrink-0 text-disk motion-safe:animate-spin" aria-label="running" />
                        ) : p.exit === 0 ? (
                          <Check className="size-3.5 shrink-0 text-run" aria-label="succeeded" />
                        ) : (
                          <span className="shrink-0 text-bad">exit {p.exit}</span>
                        )}
                      </div>
                    ),
                  )}
                  {!m.done && !m.error && (
                    <p className="flex items-center gap-2 text-xs text-faint">
                      <Loader2 className="size-3 motion-safe:animate-spin" aria-hidden />
                      {m.parts.at(-1)?.k === "cmd" && (m.parts.at(-1) as { exit?: number }).exit === undefined ? "Running in a fresh VM…" : "Thinking…"}
                    </p>
                  )}
                  {m.error && <p className="text-xs text-bad">{m.error}</p>}
                </div>
              ),
            )}
          </div>

          <form
            onSubmit={(e) => {
              e.preventDefault();
              void send(draft);
            }}
            className="shrink-0 border-t border-line p-2.5"
          >
            {notice && <p className="mb-1.5 px-1 text-xs text-warn">{notice}</p>}
            <div className="flex items-end gap-2 rounded-lg border border-line bg-ink px-2.5 py-1.5 focus-within:border-disk/50">
              <textarea
                ref={input}
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.shiftKey) {
                    e.preventDefault();
                    void send(draft);
                  }
                }}
                rows={1}
                maxLength={2000}
                placeholder={left === 0 ? "No questions left in this session" : "Ask about this repo…"}
                disabled={left === 0}
                aria-label="Your question"
                className="max-h-28 min-h-6 flex-1 resize-none bg-transparent py-0.5 text-sm text-fg outline-none placeholder:text-faint focus-visible:outline-none! disabled:cursor-not-allowed"
              />
              {busy ? (
                <button type="button" onClick={stop} aria-label="Stop" className="grid size-7 shrink-0 cursor-pointer place-items-center rounded-md bg-muted text-fg transition-colors hover:bg-line-strong">
                  <span className="size-2.5 rounded-[2px] bg-current" />
                </button>
              ) : (
                <button type="submit" disabled={!draft.trim() || left === 0} aria-label="Send" className="grid size-7 shrink-0 cursor-pointer place-items-center rounded-md bg-disk text-ink transition-colors hover:bg-cream disabled:cursor-not-allowed disabled:opacity-40">
                  <ArrowUp className="size-4" aria-hidden />
                </button>
              )}
            </div>
            {left !== null && <p className="mt-1.5 px-1 text-[11px] text-faint">{left} question{left === 1 ? "" : "s"} left in this session</p>}
          </form>
        </div>
      )}

      {docked || open ? (
        <button
          onClick={() => setOpen((o) => !o)}
          aria-expanded={open}
          aria-label={open ? "Close Ask Claude" : "Ask Claude about this repo"}
          className="absolute bottom-4 right-4 z-20 inline-flex h-11 cursor-pointer items-center gap-2 rounded-full border border-[#d97757]/50 bg-card pl-3 pr-4 text-sm font-medium text-fg shadow-lg shadow-black/40 transition-colors duration-150 hover:border-[#d97757] hover:bg-muted"
        >
          {busy ? <Loader2 className="size-4 text-[#d97757] motion-safe:animate-spin" aria-hidden /> : <ClawBot className="size-6" />}
          {open ? "Close" : "Ask Claude"}
        </button>
      ) : (
        <button
          ref={launcher}
          onClick={() => {
            setClicked(true);
            setOpen(true);
          }}
          onMouseEnter={() => (hovered.current = true)}
          onMouseLeave={() => (hovered.current = false)}
          onFocus={() => (hovered.current = true)}
          onBlur={() => (hovered.current = false)}
          aria-label="Ask Claude about this repo"
          className="group absolute left-full top-0 z-30 -ml-6 grid size-12 cursor-pointer place-items-center rounded-full border border-[#d97757]/60 bg-card shadow-lg shadow-[#d97757]/25 transition-[border-color,box-shadow] hover:border-[#d97757] hover:shadow-[#d97757]/45"
        >
          <ClawBot ref={mascot} className="size-8" />
          <span className="pointer-events-none absolute right-full mr-2 whitespace-nowrap rounded-md border border-line bg-card px-2 py-1 text-[11px] text-fg opacity-0 shadow transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100">
            Ask Claude about this repo
          </span>
        </button>
      )}
    </>
  );
}

/** Claude's text: paragraphs and `inline code`, nothing else (it's told to keep formatting plain). */
function Rich({ text }: { text: string }) {
  return (
    <p className="whitespace-pre-wrap break-words leading-relaxed text-stone-200">
      {text.replace(/\*\*/g, "").replace(/^#+\s+/gm, "").split(/(`[^`\n]+`)/g).map((s, i) =>
        s.startsWith("`") && s.endsWith("`") && s.length > 2 ? (
          <code key={i} className="rounded bg-muted px-1 py-px font-mono text-[12px] text-cream">
            {s.slice(1, -1)}
          </code>
        ) : (
          s
        ),
      )}
    </p>
  );
}
