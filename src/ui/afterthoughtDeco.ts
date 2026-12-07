import { RangeSetBuilder } from "@codemirror/state";
import { Decoration, DecorationSet, EditorView, ViewPlugin, ViewUpdate } from "@codemirror/view";

const AFTERTHOUGHT_HEADING_RE = /^####\s+(?:✦\s*)?Afterthought\s*$/i;
const SECTION_BREAK_RE = /^(?:#{1,4}\s+\S|\s*([-*_])\1{2,}\s*$)/;

const REVIEW_SECTION_HEADING_RE = /^##\s+✍️\s*我的英文精修對照\s*$/;
const H2_HEADING_RE = /^##\s+\S/;
const REVIEW_ORIG_RE = /^-\s+\*\*我的原稿\*\*[:：]\s*(.*)$/;
const REVIEW_POLISHED_RE = /^-\s+\*\*地道精修\*\*[:：]\s*(.*)$/;
const REVIEW_GLOSS_RE = /^-\s+\*\*中文語意對照\*\*[:：]\s*(.*)$/;
const REVIEW_NOTES_HDR_RE = /^-\s+\*\*修改重點\*\*[:：]\s*$/;
const REVIEW_NOTE_ITEM_RE = /^\s{2,}-\s+/;

const headingLineDeco = Decoration.line({
  attributes: { class: "diary-copilot-afterthought-line diary-copilot-afterthought-heading" },
});
const headingOnlyEndDeco = Decoration.line({
  attributes: { class: "diary-copilot-afterthought-line diary-copilot-afterthought-heading diary-copilot-afterthought-end" },
});
const bodyLineDeco = Decoration.line({
  attributes: { class: "diary-copilot-afterthought-line diary-copilot-afterthought-body" },
});
const bodyEndLineDeco = Decoration.line({
  attributes: { class: "diary-copilot-afterthought-line diary-copilot-afterthought-body diary-copilot-afterthought-end" },
});

const reviewOrigLineDeco = Decoration.line({
  attributes: { class: "diary-copilot-review-line diary-copilot-review-orig" },
});
const reviewPolishedLineDeco = Decoration.line({
  attributes: { class: "diary-copilot-review-line diary-copilot-review-polished" },
});
const reviewGlossLineDeco = Decoration.line({
  attributes: { class: "diary-copilot-review-line diary-copilot-review-gloss" },
});
const reviewNoteLineDeco = Decoration.line({
  attributes: { class: "diary-copilot-review-note-item" },
});

const diffDelMark = Decoration.mark({ class: "diary-copilot-review-diff-del" });
const diffAddMark = Decoration.mark({ class: "diary-copilot-review-diff-add" });

interface WordToken {
  text: string;
  key: string;
  start: number; // relative to text string
  end: number;
}

export interface WordDiffResult {
  delSpans: Array<{ start: number; end: number }>;
  addSpans: Array<{ start: number; end: number }>;
}

function tokenizeEnglishWords(text: string): WordToken[] {
  const tokens: WordToken[] = [];
  const re = /[A-Za-z0-9'’-]+/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    tokens.push({
      text: m[0],
      key: m[0].toLowerCase().replace(/’/g, "'"),
      start: m.index,
      end: m.index + m[0].length,
    });
  }
  return tokens;
}

/**
 * Computes word-level LCS diff spans between original and polished English passages.
 * Returns empty spans if the passages are too long (>220 words) or almost completely rewritten (>78% changed)
 * so row-level color coding remains clean and readable.
 */
export function computeEnglishWordDiff(origText: string, polishedText: string): WordDiffResult {
  const a = tokenizeEnglishWords(origText);
  const b = tokenizeEnglishWords(polishedText);
  if (a.length === 0 || b.length === 0 || a.length > 220 || b.length > 220) {
    return { delSpans: [], addSpans: [] };
  }

  const m = a.length;
  const n = b.length;
  const dp: number[][] = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0));

  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      if (a[i].key === b[j].key) {
        dp[i][j] = dp[i + 1][j + 1] + 1;
      } else {
        dp[i][j] = dp[i + 1][j] >= dp[i][j + 1] ? dp[i + 1][j] : dp[i][j + 1];
      }
    }
  }

  const matchedA = new Array<boolean>(m).fill(false);
  const matchedB = new Array<boolean>(n).fill(false);
  let i = 0;
  let j = 0;
  let lcsCount = 0;
  while (i < m && j < n) {
    if (a[i].key === b[j].key) {
      matchedA[i] = true;
      matchedB[j] = true;
      lcsCount++;
      i++;
      j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      i++;
    } else {
      j++;
    }
  }

  // If almost every word changed (>78%), skip noisy per-word pills and let row-level coloring shine
  const maxLen = Math.max(m, n);
  if (lcsCount === maxLen || 1 - lcsCount / maxLen > 0.78) {
    return { delSpans: [], addSpans: [] };
  }

  // Merge adjacent changed tokens into clean continuous spans (covering single space between adjacent changed words)
  const buildSpans = (tokens: WordToken[], matched: boolean[]) => {
    const spans: Array<{ start: number; end: number }> = [];
    let curStart = -1;
    let curEnd = -1;
    for (let k = 0; k < tokens.length; k++) {
      if (!matched[k]) {
        if (curStart === -1) {
          curStart = tokens[k].start;
          curEnd = tokens[k].end;
        } else if (tokens[k].start - curEnd <= 2) {
          curEnd = tokens[k].end;
        } else {
          spans.push({ start: curStart, end: curEnd });
          curStart = tokens[k].start;
          curEnd = tokens[k].end;
        }
      } else if (curStart !== -1) {
        spans.push({ start: curStart, end: curEnd });
        curStart = -1;
        curEnd = -1;
      }
    }
    if (curStart !== -1) {
      spans.push({ start: curStart, end: curEnd });
    }
    return spans;
  };

  return {
    delSpans: buildSpans(a, matchedA),
    addSpans: buildSpans(b, matchedB),
  };
}

interface PendingDeco {
  from: number;
  to: number;
  priority: number; // 0 = line deco, 1 = inline mark deco
  deco: Decoration;
}

function buildDiaryDecorations(view: EditorView): DecorationSet {
  const pending: PendingDeco[] = [];
  const doc = view.state.doc;
  const totalLines = doc.lines;

  // 1. Scan `#### Afterthought` blocks across the document
  let lineNo = 1;
  while (lineNo <= totalLines) {
    const line = doc.line(lineNo);
    if (!AFTERTHOUGHT_HEADING_RE.test(line.text)) {
      lineNo++;
      continue;
    }

    const startNo = lineNo;
    let endScan = lineNo;
    let hitExplicitBreak = false;

    for (let nextNo = lineNo + 1; nextNo <= totalLines; nextNo++) {
      const nextText = doc.line(nextNo).text;
      if (SECTION_BREAK_RE.test(nextText)) {
        hitExplicitBreak = true;
        break;
      }
      endScan = nextNo;
    }

    let visualEnd = endScan;
    if (hitExplicitBreak) {
      while (visualEnd > startNo && doc.line(visualEnd).text.trim().length === 0) {
        visualEnd--;
      }
    } else {
      let lastNonEmpty = startNo;
      for (let k = startNo + 1; k <= endScan; k++) {
        if (doc.line(k).text.trim().length > 0) {
          lastNonEmpty = k;
        }
      }
      if (lastNonEmpty === startNo && endScan >= startNo + 1) {
        visualEnd = startNo + 1;
      } else {
        const cursorLine = doc.lineAt(view.state.selection.main.head).number;
        if (cursorLine > lastNonEmpty && cursorLine <= endScan && cursorLine <= lastNonEmpty + 2) {
          visualEnd = cursorLine;
        } else {
          visualEnd = lastNonEmpty;
        }
      }
    }

    if (visualEnd === startNo) {
      pending.push({ from: line.from, to: line.from, priority: 0, deco: headingOnlyEndDeco });
    } else {
      pending.push({ from: line.from, to: line.from, priority: 0, deco: headingLineDeco });
      for (let k = startNo + 1; k <= visualEnd; k++) {
        const l = doc.line(k);
        pending.push({
          from: l.from,
          to: l.from,
          priority: 0,
          deco: k === visualEnd ? bodyEndLineDeco : bodyLineDeco,
        });
      }
    }

    lineNo = endScan + 1;
  }

  // 2. Scan `## ✍️ 我的英文精修對照` section for color-coded Original vs. Polished + word-level diff highlights
  for (let r = 1; r <= totalLines; r++) {
    if (!REVIEW_SECTION_HEADING_RE.test(doc.line(r).text.trim())) continue;

    let activeBlock: "orig" | "polished" | "gloss" | "notes" | null = null;
    let lastOrigBlock: { text: string; baseOffset: number; singleLine: boolean } | null = null;

    for (let k = r + 1; k <= totalLines; k++) {
      const curLine = doc.line(k);
      const raw = curLine.text;
      const trimmed = raw.trim();

      if (H2_HEADING_RE.test(trimmed)) {
        break;
      }

      if (trimmed.startsWith("### ")) {
        activeBlock = null;
        lastOrigBlock = null;
        continue;
      }

      const origMatch = raw.match(REVIEW_ORIG_RE);
      if (origMatch) {
        activeBlock = "orig";
        pending.push({ from: curLine.from, to: curLine.from, priority: 0, deco: reviewOrigLineDeco });
        const content = origMatch[1] || "";
        const contentStart = curLine.from + raw.length - content.length;
        lastOrigBlock = content.trim()
          ? { text: content, baseOffset: contentStart, singleLine: true }
          : null;
        continue;
      }

      const polMatch = raw.match(REVIEW_POLISHED_RE);
      if (polMatch) {
        activeBlock = "polished";
        pending.push({ from: curLine.from, to: curLine.from, priority: 0, deco: reviewPolishedLineDeco });
        const content = polMatch[1] || "";
        if (lastOrigBlock && lastOrigBlock.singleLine && content.trim()) {
          const polStart = curLine.from + raw.length - content.length;
          const diff = computeEnglishWordDiff(lastOrigBlock.text, content);
          for (const sp of diff.delSpans) {
            const absFrom = lastOrigBlock.baseOffset + sp.start;
            const absTo = lastOrigBlock.baseOffset + sp.end;
            if (absTo > absFrom) {
              pending.push({ from: absFrom, to: absTo, priority: 1, deco: diffDelMark });
            }
          }
          for (const sp of diff.addSpans) {
            const absFrom = polStart + sp.start;
            const absTo = polStart + sp.end;
            if (absTo > absFrom) {
              pending.push({ from: absFrom, to: absTo, priority: 1, deco: diffAddMark });
            }
          }
        }
        lastOrigBlock = null;
        continue;
      }

      const glossMatch = raw.match(REVIEW_GLOSS_RE);
      if (glossMatch) {
        activeBlock = "gloss";
        lastOrigBlock = null;
        pending.push({ from: curLine.from, to: curLine.from, priority: 0, deco: reviewGlossLineDeco });
        continue;
      }

      if (REVIEW_NOTES_HDR_RE.test(trimmed)) {
        activeBlock = "notes";
        lastOrigBlock = null;
        continue;
      }

      if (activeBlock === "notes" && REVIEW_NOTE_ITEM_RE.test(raw)) {
        pending.push({ from: curLine.from, to: curLine.from, priority: 0, deco: reviewNoteLineDeco });
        continue;
      }

      // Multi-paragraph indented continuation lines under `我的原稿` / `地道精修` / `中文語意對照`
      if (activeBlock && /^\s{2,}\S/.test(raw)) {
        if (activeBlock === "orig") {
          pending.push({ from: curLine.from, to: curLine.from, priority: 0, deco: reviewOrigLineDeco });
        } else if (activeBlock === "polished") {
          pending.push({ from: curLine.from, to: curLine.from, priority: 0, deco: reviewPolishedLineDeco });
        } else if (activeBlock === "gloss") {
          pending.push({ from: curLine.from, to: curLine.from, priority: 0, deco: reviewGlossLineDeco });
        }
        continue;
      }

      if (trimmed.length === 0) {
        continue;
      }

      activeBlock = null;
      lastOrigBlock = null;
    }
  }

  // Sort strictly by position & priority so RangeSetBuilder never throws an ordering error
  pending.sort((a, b) => a.from - b.from || a.priority - b.priority || a.to - b.to);

  const builder = new RangeSetBuilder<Decoration>();
  for (const item of pending) {
    builder.add(item.from, item.to, item.deco);
  }
  return builder.finish();
}

export const afterthoughtDecoPlugin = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    constructor(view: EditorView) {
      this.decorations = buildDiaryDecorations(view);
    }
    update(update: ViewUpdate) {
      if (update.docChanged || update.selectionSet || update.viewportChanged) {
        this.decorations = buildDiaryDecorations(update.view);
      }
    }
  },
  {
    decorations: (v) => v.decorations,
  }
);
