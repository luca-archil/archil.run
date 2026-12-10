"use client";

import { Check, CheckCircle2, Circle, Copy, HardDrive, Loader2, Play, SkipForward, Sparkles, BookOpen } from "lucide-react";
import { useState } from "react";
import type { Tour, TourStep } from "@/lib/types";

export interface StepDone {
  skipped: boolean;
}

interface Props {
  tour?: Tour;
  description?: string | null;
  completed: Map<string, StepDone>;
  /** A shell is attached and the prompt is up: commands can be run. */
  canRun: boolean;
  /** No session yet: show the tour as a preview. */
  preview: boolean;
  revealValues: Record<string, string>;
  onRun: (command: string) => void;
  onSkip: (stepId: string) => void;
}

export function currentStep(tour: Tour | undefined, completed: Map<string, StepDone>): TourStep | undefined {
  return tour?.steps.find((s) => !completed.has(s.id));
}

function fill(text: string, values: Record<string, string>) {
  return text.replace(/\{(\w+)\}/g, (_, k) => values[k] ?? "…");
}

export function MissionPanel({ tour, description, completed, canRun, preview, revealValues, onRun, onSkip }: Props) {
  const current = currentStep(tour, completed);
  const total = tour?.steps.length ?? 0;
  const doneCount = tour ? tour.steps.filter((s) => completed.has(s.id)).length : 0;
  const stepNo = current ? tour!.steps.indexOf(current) + 1 : total;

  return (
    <div className="flex h-full flex-col">
      <header className="border-b border-line px-5 pb-4 pt-5">
        <div className="flex items-center gap-2 text-xs font-medium uppercase tracking-wider text-dim">
          <BookOpen className="size-3.5" aria-hidden />
          Test drive
          {tour && (
            <span
              className="ml-auto inline-flex items-center gap-1 rounded-full border border-line px-2 py-0.5 text-[11px] normal-case tracking-normal text-faint"
              title={
                tour.source === "config"
                  ? "Steps written by the repo's maintainers in .archil.json"
                  : tour.source === "claude"
                    ? "Steps written by Claude from the README and project files"
                    : "Steps found in the README and package scripts"
              }
            >
              {tour.source === "claude" ? <Sparkles className="size-3" aria-hidden /> : null}
              {tour.source === "config" ? "from .archil.json" : tour.source === "claude" ? "from the README, by Claude" : "from the README"}
            </span>
          )}
        </div>
        <p className="mt-2 text-sm leading-relaxed text-stone-300">{tour?.summary ?? description ?? "Loading what this repo does…"}</p>

        {tour && (
          <div className="mt-4">
            <div className="flex items-baseline justify-between text-xs">
              <span className="font-medium text-fg">{doneCount === total ? "All steps done" : `Step ${stepNo} of ${total}`}</span>
              <span className="font-mono text-faint">
                {doneCount}/{total}
              </span>
            </div>
            <div
              className="mt-1.5 h-1.5 overflow-hidden rounded-full bg-muted"
              role="progressbar"
              aria-valuemin={0}
              aria-valuemax={total}
              aria-valuenow={doneCount}
              aria-label="Tour progress"
            >
              <div className="h-full rounded-full bg-run transition-[width] duration-300 ease-out" style={{ width: `${total ? (doneCount / total) * 100 : 0}%` }} />
            </div>
          </div>
        )}
      </header>

      <ol className="thin-scroll flex-1 space-y-2 overflow-y-auto px-3 py-3">
        {!tour &&
          [0, 1, 2, 3].map((i) => (
            <li key={i} className="h-14 animate-pulse rounded-lg bg-card/60" aria-hidden />
          ))}
        {tour?.steps.map((step, i) => {
          const done = completed.get(step.id);
          const isCurrent = step === current;
          return (
            <StepCard
              key={step.id}
              n={i + 1}
              step={step}
              done={done}
              current={isCurrent}
              preview={preview}
              canRun={canRun}
              revealValues={revealValues}
              onRun={onRun}
              onSkip={onSkip}
            />
          );
        })}
        {tour && doneCount === total && total > 0 && (
          <li className="rounded-lg border border-run/30 bg-run-soft p-4 text-sm text-stone-200">
            <p className="font-medium text-fg">You test-drove it.</p>
            <p className="mt-1 text-dim">Keep exploring in the terminal. When you leave, your changes are deleted; the repo disk stays ready for the next person.</p>
          </li>
        )}
      </ol>
    </div>
  );
}

function StepCard({
  n,
  step,
  done,
  current,
  preview,
  canRun,
  revealValues,
  onRun,
  onSkip,
}: {
  n: number;
  step: TourStep;
  done?: StepDone;
  current: boolean;
  preview: boolean;
  canRun: boolean;
  revealValues: Record<string, string>;
  onRun: (c: string) => void;
  onSkip: (id: string) => void;
}) {
  const expanded = current && !preview;
  const waitingFor =
    step.check.kind === "prompt" ? "Waiting for your shell…" : step.check.kind === "file_changed" ? "Completes when you change a file" : "Completes when you run it";

  return (
    <li
      className={`rounded-lg border transition-colors duration-200 ${
        expanded ? "border-run/40 bg-card" : done ? "border-transparent bg-transparent" : "border-line/60 bg-card/40"
      }`}
      aria-current={current ? "step" : undefined}
    >
      <div className="flex items-start gap-3 px-3 py-2.5">
        <span className="mt-0.5 shrink-0" aria-hidden>
          {done && !done.skipped ? (
            <CheckCircle2 className="size-4.5 text-run" />
          ) : done?.skipped ? (
            <SkipForward className="size-4.5 text-faint" />
          ) : expanded ? (
            <span className="flex size-4.5 items-center justify-center rounded-full border-2 border-run font-mono text-[10px] text-run">{n}</span>
          ) : (
            <Circle className="size-4.5 text-line-strong" />
          )}
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <h3 className={`text-sm font-medium ${done ? "text-dim" : expanded ? "text-fg" : "text-stone-300"}`}>
              <span className="sr-only">{done ? (done.skipped ? "Skipped: " : "Done: ") : current ? "Current step: " : ""}</span>
              {step.title}
            </h3>
            {step.kind === "archil" && (
              <span className="inline-flex items-center gap-1 rounded bg-disk-soft px-1.5 py-0.5 text-[10px] font-medium text-disk" title="Shows what Archil is doing">
                <HardDrive className="size-2.5" aria-hidden />
                Archil
              </span>
            )}
          </div>

          {(expanded || (preview && current)) && <p className="mt-1 text-[13px] leading-relaxed text-dim">{step.explain}</p>}

          {expanded && step.command && <CommandChip command={step.command} canRun={canRun} onRun={onRun} />}

          {expanded && (
            <div className="mt-2.5 flex items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1.5 text-[11px] text-faint">
                {step.check.kind === "prompt" && !canRun ? <Loader2 className="size-3 motion-safe:animate-spin" aria-hidden /> : null}
                {waitingFor}
              </span>
              <button
                onClick={() => onSkip(step.id)}
                className="inline-flex min-h-8 cursor-pointer items-center gap-1 rounded px-2 text-xs text-dim transition-colors duration-150 hover:bg-muted hover:text-fg"
              >
                Skip <SkipForward className="size-3" aria-hidden />
              </button>
            </div>
          )}

          {done && !done.skipped && step.reveal && (
            <p className="mt-1.5 border-l-2 border-disk/60 pl-2.5 text-[12.5px] leading-relaxed text-stone-300">{fill(step.reveal, revealValues)}</p>
          )}
        </div>
      </div>
    </li>
  );
}

function CommandChip({ command, canRun, onRun }: { command: string; canRun: boolean; onRun: (c: string) => void }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="mt-2.5 flex items-stretch overflow-hidden rounded-md border border-line bg-ink">
      <code className="thin-scroll min-w-0 flex-1 overflow-x-auto whitespace-nowrap px-3 py-2 font-mono text-xs text-stone-200">
        <span className="select-none text-run">$ </span>
        {command}
      </code>
      <button
        onClick={() => {
          void navigator.clipboard.writeText(command);
          setCopied(true);
          setTimeout(() => setCopied(false), 1200);
        }}
        className="flex w-9 cursor-pointer items-center justify-center border-l border-line text-faint transition-colors duration-150 hover:bg-muted hover:text-fg"
        aria-label="Copy command"
      >
        {copied ? <Check className="size-3.5 text-run" aria-hidden /> : <Copy className="size-3.5" aria-hidden />}
      </button>
      <button
        onClick={() => onRun(command)}
        disabled={!canRun}
        className="flex cursor-pointer items-center gap-1.5 bg-run px-3 text-xs font-semibold text-ink transition-colors duration-150 hover:bg-green-400 disabled:cursor-not-allowed disabled:opacity-40"
      >
        <Play className="size-3 fill-current" aria-hidden />
        Run
      </button>
    </div>
  );
}
