import { RangeSetBuilder } from "@codemirror/state";
import { Decoration, DecorationSet, EditorView, ViewPlugin, ViewUpdate } from "@codemirror/view";

const AFTERTHOUGHT_HEADING_RE = /^####\s+(?:✦\s*)?Afterthought\s*$/i;
const SECTION_BREAK_RE = /^(?:#{1,4}\s+\S|\s*([-*_])\1{2,}\s*$)/;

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

function buildAfterthoughtDecorations(view: EditorView): DecorationSet {
  const builder = new RangeSetBuilder<Decoration>();
  const doc = view.state.doc;
  const totalLines = doc.lines;

  let lineNo = 1;
  while (lineNo <= totalLines) {
    const line = doc.line(lineNo);
    if (!AFTERTHOUGHT_HEADING_RE.test(line.text)) {
      lineNo++;
      continue;
    }

    // Found `#### Afterthought` at `lineNo`: scan forward until next heading (#..####) or horizontal rule (---)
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

    // Determine the visual bottom of the card:
    // - If terminated by another heading/divider, trim trailing blank lines right above the break
    // - If at EOF, keep at most 1 trailing empty line so freshly created `#### Afterthought\n` shows the card nicely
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
      // Allow 1 blank line immediately under an empty heading (when just inserted), otherwise end on last content line (or cursor line if right below)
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

    // Emit line decorations for [startNo .. visualEnd]
    if (visualEnd === startNo) {
      builder.add(line.from, line.from, headingOnlyEndDeco);
    } else {
      builder.add(line.from, line.from, headingLineDeco);
      for (let k = startNo + 1; k <= visualEnd; k++) {
        const l = doc.line(k);
        builder.add(l.from, l.from, k === visualEnd ? bodyEndLineDeco : bodyLineDeco);
      }
    }

    lineNo = endScan + 1;
  }

  return builder.finish();
}

export const afterthoughtDecoPlugin = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    constructor(view: EditorView) {
      this.decorations = buildAfterthoughtDecorations(view);
    }
    update(update: ViewUpdate) {
      if (update.docChanged || update.selectionSet || update.viewportChanged) {
        this.decorations = buildAfterthoughtDecorations(update.view);
      }
    }
  },
  {
    decorations: (v) => v.decorations,
  }
);
