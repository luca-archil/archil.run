/**
 * Strips archil.run OSC 777 prompt markers from a PTY stream (emitted by commandScript in serverless/scripts.ts), handling
 * markers split across chunks. Everything else passes through untouched.
 */
export interface PromptMarker {
  exitCode: number;
  historyNumber: number;
  cwd: string;
  /** The command line that just finished. In memory only (step checks); never logged. */
  command: string;
  /** Serverless mode only: `git status --porcelain` output captured in the VM after the command. */
  status?: string;
}

const START = "\x1b]777;archilrun;";
const END = "\x07";

export class MarkerParser {
  private pending = "";

  /** Returns display text (markers removed) and any complete markers found. */
  push(chunk: string): { text: string; markers: PromptMarker[] } {
    let s = this.pending + chunk;
    this.pending = "";
    const markers: PromptMarker[] = [];
    let text = "";
    for (;;) {
      const i = s.indexOf(START);
      if (i === -1) {
        // Hold back a tail that could be the beginning of a marker.
        const keep = partialPrefixLength(s, START);
        text += s.slice(0, s.length - keep);
        this.pending = s.slice(s.length - keep);
        break;
      }
      const j = s.indexOf(END, i + START.length);
      if (j === -1) {
        text += s.slice(0, i);
        this.pending = s.slice(i);
        if (this.pending.length > 4096) {
          // Not actually a marker (or garbage): flush rather than buffer forever.
          text += this.pending;
          this.pending = "";
        }
        break;
      }
      text += s.slice(0, i);
      const m = parse(s.slice(i + START.length, j));
      if (m) markers.push(m);
      s = s.slice(j + END.length);
    }
    return { text, markers };
  }
}

function parse(body: string): PromptMarker | null {
  const [ec, n, cwd64, cmd64, st64] = body.split(";");
  const exitCode = Number(ec);
  const historyNumber = Number(n);
  if (!Number.isFinite(exitCode) || !Number.isFinite(historyNumber)) return null;
  const b64 = (v: string | undefined) => {
    try {
      return Buffer.from(v ?? "", "base64").toString("utf8");
    } catch {
      return "";
    }
  };
  const m: PromptMarker = { exitCode, historyNumber, cwd: b64(cwd64), command: b64(cmd64).slice(0, 2000) };
  if (st64 !== undefined) m.status = b64(st64).slice(0, 20_000);
  return m;
}

function partialPrefixLength(s: string, prefix: string): number {
  const max = Math.min(s.length, prefix.length - 1);
  for (let k = max; k > 0; k--) {
    if (s.endsWith(prefix.slice(0, k))) return k;
  }
  return 0;
}
