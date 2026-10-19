// The live status line Claude Code draws above its input box while a turn runs (2.1.x; real captures in
// test/fixtures/claude-screens/). One definition, used by the board's WORKING detection (work-active.ts) and by the
// conversation's screen reading (claude-screen.ts):
// - it starts at column 0 with one spinner glyph (✻ ✽ ✶ ✳ ✢ · * …). The message bullet "●" (and the older "⏺") and the
//   prompt marks "❯ › >" are not spinner glyphs: "● Perfecto… ya quedó." is an answer line, never a status;
// - then any text up to an ellipsis: a single verb ("Percolating…"), a TaskCreate/TodoWrite activeForm or subject
//   ("Running the ready gate…"), "Compacting conversation…";
// - then the elapsed time and counters in parentheses ("… (2m 56s · ↓ 1.7k tokens)"), or nothing yet: the first
//   seconds of a turn draw "* Befuddling… " with no timer (running-spinner.txt, live-bypass-running-shells.txt).
// Text after the ellipsis that is not that parenthesis means a sentence, not a status line. A finished turn
// ("✻ Brewed for 11s · done 8:02 AM") has no ellipsis and never matches.
const LIVE = /^(?![●⏺❯›>])[^\p{L}\p{N}\s]\s+(\S.*?)…(?:\s*$|\s+\()/u;
const WAITING = /^(?:[^\p{L}\p{N}\s]\s+)?Waiting for \d+ background agents? to finish\b/u;

/** The phrase of a live status line ("Running the ready gate"), or null when the line is not one. */
export function livePhrase(line: string): string | null {
  return LIVE.exec(line)?.[1] ?? null;
}
/** A live status line, or the "Waiting for N background agents to finish" line that replaces it. */
export function isLiveStatus(line: string): boolean {
  return LIVE.test(line) || WAITING.test(line);
}
