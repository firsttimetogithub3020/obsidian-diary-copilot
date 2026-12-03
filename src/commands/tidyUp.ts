import { App, MarkdownView, Notice, TFile } from "obsidian";
import type DiaryCopilotPlugin from "../main";
import { buildTidySystemPrompt, buildTidyUserPrompt } from "../llm/prompts";
import { FullTextShadowingModal } from "../ui/fullTextShadowingModal";

const SYSTEM_H2_END = "(?=\\n##\\s+(?:English|撰寫初稿|中文原稿|中文對照|Today's expressions)\\s*(?:\\n|$)|$)";

export interface TidySectionItem {
  id: string;
  title: string;
  rawMarkdown: string;
  source: "uncompiled" | "tidied";
  charCount: number;
  englishSection?: string;
  chineseSection?: string;
}

export interface ParsedTidyDocument {
  hasTidiedTemplate: boolean;
  sections: TidySectionItem[];
  existingEnglishBlock: string;
  existingDraftBlock: string;
  existingChineseBlock: string;
  existingExpressionsBlock: string;
}

/**
 * Split a Markdown block by its highest heading level (#, ##, or ###),
 * keeping sub-headings nested inside their parent section.
 */
function splitByTopHeading(block: string): Array<{ title: string; markdown: string }> {
  const trimmed = block.trim();
  if (!trimmed) return [];

  const lines = trimmed.split("\n");
  let minLevel = 7;
  for (const line of lines) {
    const m = line.match(/^(#{1,3})\s+\S/);
    if (m) {
      minLevel = Math.min(minLevel, m[1].length);
    }
  }

  // No headings at all -> single section
  if (minLevel > 3) {
    return [{ title: "全文內容", markdown: trimmed }];
  }

  const splitRe = new RegExp(`^#{${minLevel}}\\s+(.+)$`);
  const chunks: Array<{ title: string; lines: string[] }> = [];
  let currentTitle = "導言／前言";
  let currentLines: string[] = [];

  for (const line of lines) {
    const m = line.match(splitRe);
    if (m) {
      if (currentLines.join("\n").trim().length > 0) {
        chunks.push({ title: currentTitle, lines: currentLines });
      }
      currentTitle = m[1].replace(/[*_#`]/g, "").trim();
      currentLines = [line];
    } else {
      currentLines.push(line);
    }
  }
  if (currentLines.join("\n").trim().length > 0) {
    chunks.push({ title: currentTitle, lines: currentLines });
  }

  return chunks
    .map((c) => ({ title: c.title, markdown: c.lines.join("\n").trim() }))
    .filter((c) => c.markdown.length > 0);
}

function stripBlindSpotFooter(text: string): string {
  return text
    .replace(/\n*### 💡 (?:口說與寫作初稿盲點替換紀錄|初稿盲點替換紀錄|初稿表達升級|核心表達升級)[\s\S]*$/, "")
    .replace(/\n*> 💡 寫作時替換之初稿片段[\s\S]*$/, "")
    .trim();
}

/**
 * Parse a diary note into selectable heading sections (both uncompiled drafts and already-tidied sections).
 */
export function extractTidySections(rawDoc: string, basename: string, noteTitle = ""): ParsedTidyDocument {
  const bodyNoFm = rawDoc.replace(/^---[\s\S]*?\n---\s*/, "");
  const effectiveTitle = noteTitle || basename;

  const englishHeaderMatch = bodyNoFm.match(/(?:^|\n)(##\s+English\s*\n)/i);
  if (!englishHeaderMatch || englishHeaderMatch.index === undefined) {
    // Untidied note: everything is uncompiled
    let cleaned = stripBlindSpotFooter(bodyNoFm.trim());
    cleaned = stripDocTitleHeadingOnly(cleaned, basename, effectiveTitle).trim();
    const parts = splitByTopHeading(cleaned);
    const sections: TidySectionItem[] = parts.map((p, idx) => ({
      id: `uncompiled-${idx}`,
      title: p.title,
      rawMarkdown: p.markdown,
      source: "uncompiled",
      charCount: p.markdown.replace(/^#{1,6}\s+[^\n]*\n?/, "").trim().length,
    }));
    return {
      hasTidiedTemplate: false,
      sections,
      existingEnglishBlock: "",
      existingDraftBlock: "",
      existingChineseBlock: "",
      existingExpressionsBlock: "",
    };
  }

  // Already has ## English template
  const prefixRaw = bodyNoFm
    .slice(0, englishHeaderMatch.index)
    .replace(/\n*---\s*$/, "")
    .trim();
  const prefixCleaned = stripDocTitleHeadingOnly(prefixRaw, basename, effectiveTitle).trim();

  const existingEnglishRegex = new RegExp(`##\\s+English\\s*\\n([\\s\\S]*?)${SYSTEM_H2_END}`, "i");
  const existingDraftRegex = new RegExp(`##\\s+(?:撰寫初稿|中文原稿)\\s*\\n([\\s\\S]*?)${SYSTEM_H2_END}`);
  const existingChineseRegex = new RegExp(`##\\s+中文對照\\s*\\n([\\s\\S]*?)${SYSTEM_H2_END}`);
  const existingExpRegex = new RegExp(`##\\s+Today's expressions\\s*\\n([\\s\\S]*?)(?=\\n>\\s*📖|$)`, "i");

  const existingEnglishBlock = (bodyNoFm.match(existingEnglishRegex)?.[1] || "").trim();
  const existingDraftBlock = stripBlindSpotFooter(bodyNoFm.match(existingDraftRegex)?.[1] || "");
  const existingChineseBlock = (bodyNoFm.match(existingChineseRegex)?.[1] || "").trim();
  const existingExpressionsBlock = (bodyNoFm.match(existingExpRegex)?.[1] || "").trim();

  const sections: TidySectionItem[] = [];

  // 1. Uncompiled sections sitting at the top (left unchecked previously or newly written)
  if (prefixCleaned.length > 0) {
    const uncompiledParts = splitByTopHeading(prefixCleaned);
    uncompiledParts.forEach((p, idx) => {
      sections.push({
        id: `uncompiled-${idx}`,
        title: p.title,
        rawMarkdown: p.markdown,
        source: "uncompiled",
        charCount: p.markdown.replace(/^#{1,6}\s+[^\n]*\n?/, "").trim().length,
      });
    });
  }

  // 2. Already-tidied sections (from ## 撰寫初稿, paired with ## English and ## 中文對照)
  const draftSourceForTidied = existingDraftBlock || existingEnglishBlock;
  if (draftSourceForTidied) {
    const tidiedParts = splitByTopHeading(draftSourceForTidied);
    const engParts = splitByTopHeading(existingEnglishBlock);
    const zhParts = splitByTopHeading(existingChineseBlock);
    tidiedParts.forEach((p, idx) => {
      sections.push({
        id: `tidied-${idx}`,
        title: p.title,
        rawMarkdown: p.markdown,
        source: "tidied",
        charCount: p.markdown.replace(/^#{1,6}\s+[^\n]*\n?/, "").trim().length,
        englishSection: engParts[idx]?.markdown,
        chineseSection: zhParts[idx]?.markdown,
      });
    });
  }

  return {
    hasTidiedTemplate: true,
    sections,
    existingEnglishBlock,
    existingDraftBlock,
    existingChineseBlock,
    existingExpressionsBlock,
  };
}

/**
 * Normalize user Markdown headings (# / ## / ###) so they nest cleanly as ### (or ####)
 * inside the fixed ## English / ## 撰寫初稿 / ## 中文對照 template containers.
 */
function normalizeSubHeadings(text: string): string {
  if (!text) return "";
  const lines = text.split("\n");
  let minLevel = 7;
  for (const line of lines) {
    const m = line.match(/^(#{1,6})\s+\S/);
    if (m) {
      minLevel = Math.min(minLevel, m[1].length);
    }
  }
  if (minLevel >= 3 || minLevel === 7) {
    return text.trim();
  }
  const shift = 3 - minLevel;
  return lines
    .map((line) => {
      const m = line.match(/^(#{1,6})(\s+.+)$/);
      if (!m) return line;
      const nextLevel = Math.min(6, m[1].length + shift);
      return `${"#".repeat(nextLevel)}${m[2]}`;
    })
    .join("\n")
    .trim();
}

/**
 * Only strip a leading `# ...` line if it is purely the note's date or filename title,
 * preserving real user topic headings like `# 早上的反思`.
 */
function stripDocTitleHeadingOnly(text: string, basename: string, noteTitle: string): string {
  const m = text.match(/^#\s+([^\n]+)\n+/);
  if (!m) return text;
  const headingText = m[1].trim();
  const isDateOrFileTitle =
    headingText === basename.trim() ||
    headingText === noteTitle.trim() ||
    /^\d{4}-\d{2}-\d{2}(?:\s|$)/.test(headingText);
  return isDateOrFileTitle ? text.slice(m[0].length) : text;
}

/**
 * Resilient JSON parser for Tidy Up responses (handles code fences, trailing commas, or truncated tail arrays).
 */
function parseTidyJsonSafe(responseText: string): any {
  let cleaned = responseText.trim();
  if (cleaned.startsWith("```")) {
    cleaned = cleaned.replace(/^```(?:json)?\s*\n?/, "").replace(/\n?```$/, "").trim();
  }

  const firstBrace = cleaned.indexOf("{");
  if (firstBrace !== -1) {
    const lastBrace = cleaned.lastIndexOf("}");
    cleaned = lastBrace > firstBrace ? cleaned.slice(firstBrace, lastBrace + 1) : cleaned.slice(firstBrace);
  }

  // Attempt 1: direct parse
  try {
    return JSON.parse(cleaned);
  } catch {}

  // Attempt 2: remove trailing commas before } or ]
  const noTrailingCommas = cleaned.replace(/,\s*([}\]])/g, "$1");
  try {
    return JSON.parse(noTrailingCommas);
  } catch {}

  // Attempt 3: recover truncated JSON by extracting core string fields + closing open structures
  const extractJsonStringField = (src: string, key: string): string | null => {
    const re = new RegExp(`"${key}"\\s*:\\s*"((?:\\\\.|[^"\\\\])*)"`);
    const match = src.match(re);
    if (!match) return null;
    try {
      return JSON.parse(`"${match[1]}"`);
    } catch {
      return match[1].replace(/\\n/g, "\n").replace(/\\"/g, '"');
    }
  };

  const english = extractJsonStringField(noTrailingCommas, "english");
  const chinese = extractJsonStringField(noTrailingCommas, "chinese_translation") || extractJsonStringField(noTrailingCommas, "chinese_original");
  if (english && english.trim().length > 0) {
    console.warn("[Diary Copilot] Tidy JSON was partially malformed/truncated; recovered english & chinese fields safely.");
    return {
      english,
      chinese_translation: chinese || "",
      expressions: [],
      upgrades: [],
      mood: ["reflective"],
      topics: [],
    };
  }

  // Final throw with original error
  return JSON.parse(noTrailingCommas);
}

export async function tidyUpTodayDiary(
  app: App,
  plugin: DiaryCopilotPlugin,
  selectedSectionIds?: string[]
) {
  const activeView = app.workspace.getActiveViewOfType(MarkdownView);
  if (!activeView || !activeView.file) {
    new Notice("請先在日記檔案中執行此指令。");
    return;
  }

  const file = activeView.file;
  const diaryFolder = plugin.settings.diaryFolder || "Diary";
  const parentFolder = file.parent ? file.parent.path : "";
  const isMatchFolder =
    !parentFolder ||
    parentFolder.toLowerCase() === diaryFolder.toLowerCase() ||
    parentFolder.toLowerCase().startsWith(diaryFolder.toLowerCase() + "/");

  if (!isMatchFolder && !plugin.settings.enableInAllFolders) {
    new Notice(`當前檔案不在日記資料夾（${diaryFolder}）內。`);
    return;
  }

  const rawDoc = await app.vault.read(file);
  if (!rawDoc || rawDoc.trim().length === 0) {
    new Notice("當前日記內容為空，無法整理。");
    return;
  }

  const notice = new Notice("正在備份原稿並呼叫 AI 整理今日日記...", 0);

  try {
    const targetFolder = parentFolder || diaryFolder;

    // 1. Ensure .drafts folder exists and backup raw draft
    // NOTE: Obsidian does NOT index hidden dot-folders (.drafts) into getAbstractFileByPath(),
    // so vault.create() would throw "File already exists." on any second run!
    // Using vault.adapter.write() reliably creates or overwrites hidden backup files on both desktop & mobile.
    const draftsFolder = targetFolder ? `${targetFolder}/.drafts` : ".drafts";
    const backupPath = `${draftsFolder}/${file.basename}.md`;
    try {
      if (!(await app.vault.adapter.exists(draftsFolder))) {
        await app.vault.adapter.mkdir(draftsFolder);
      }
      await app.vault.adapter.write(backupPath, rawDoc);
    } catch (backupErr) {
      console.warn("[Diary Copilot] Draft backup warning (non-fatal):", backupErr);
    }

    // Extract or retain title, date, and creation date properties
    const pad = (n: number) => String(n).padStart(2, "0");
    const now = new Date();
    const todayStr = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;

    let noteTitle = file.basename;
    const existingTitleMatch = rawDoc.match(/^title:\s*["']?(.*?)["']?\s*$/m);
    if (existingTitleMatch && existingTitleMatch[1].trim()) {
      noteTitle = existingTitleMatch[1].trim();
    }

    // Determine actual diary date (YYYY-MM-DD, never allow non-date strings here)
    let entryDate = todayStr;
    if (/^\d{4}-\d{2}-\d{2}$/.test(file.basename)) {
      entryDate = file.basename;
    } else {
      const existingDateMatch = rawDoc.match(/^date:\s*["']?(\d{4}-\d{2}-\d{2})["']?\s*$/m);
      if (existingDateMatch && existingDateMatch[1]) {
        entryDate = existingDateMatch[1];
      } else if (file.stat?.ctime) {
        const cDate = new Date(file.stat.ctime);
        entryDate = `${cDate.getFullYear()}-${pad(cDate.getMonth() + 1)}-${pad(cDate.getDate())}`;
      }
    }

    let createdDateStr = "";
    const existingCreatedMatch = rawDoc.match(/^created:\s*["']?(.*?)["']?\s*$/m);
    if (existingCreatedMatch && existingCreatedMatch[1].trim()) {
      createdDateStr = existingCreatedMatch[1].trim();
    } else {
      const cDate = file.stat?.ctime ? new Date(file.stat.ctime) : now;
      createdDateStr = `${cDate.getFullYear()}-${pad(cDate.getMonth() + 1)}-${pad(cDate.getDate())} ${pad(cDate.getHours())}:${pad(cDate.getMinutes())}`;
    }

    // 2. Parse note into heading sections (supporting both full tidy and partial/incremental section tidy)
    const parsedDoc = extractTidySections(rawDoc, file.basename, noteTitle);
    const allSections = parsedDoc.sections;
    const isPartialSelection =
      Array.isArray(selectedSectionIds) &&
      selectedSectionIds.length > 0 &&
      allSections.length > 0 &&
      selectedSectionIds.length < allSections.length;

    const selectedSet = new Set(
      Array.isArray(selectedSectionIds) && selectedSectionIds.length > 0
        ? selectedSectionIds
        : allSections.map((s) => s.id)
    );
    const selectedSections = allSections.filter((s) => selectedSet.has(s.id));
    const unselectedUncompiled = allSections.filter((s) => s.source === "uncompiled" && !selectedSet.has(s.id));
    const unselectedTidied = allSections.filter((s) => s.source === "tidied" && !selectedSet.has(s.id));
    const selectedTidied = selectedSections.filter((s) => s.source === "tidied");

    let draftTextToProcess = "";
    let originalDraftText = "";

    if (selectedSections.length > 0) {
      originalDraftText = selectedSections.map((s) => s.rawMarkdown).join("\n\n").trim();
      draftTextToProcess = originalDraftText;
    } else {
      // Fallback when no sections detected
      let bodyCleaned = stripBlindSpotFooter(rawDoc.replace(/^---[\s\S]*?\n---\s*/, "").trim());
      bodyCleaned = stripDocTitleHeadingOnly(bodyCleaned, file.basename, noteTitle).trim();
      draftTextToProcess = bodyCleaned || rawDoc;
      originalDraftText = draftTextToProcess;
    }

    if (!draftTextToProcess.trim()) {
      notice.hide();
      new Notice("所選章節內容為空，請至少勾選一個有內容的標題。");
      return;
    }

    // 3. Gather today's adoptions and draft snippets
    const todayDate = file.basename; // e.g. 2026-11-13
    const todayAdoptions = plugin.data.adoptions[todayDate] || [];
    const adoptedExpressions = todayAdoptions.map((a) => a.text);
    const replacedDraftSnippets = todayAdoptions
      .map((a) => a.source)
      .filter((s): s is string => !!s && s.trim().length > 0);

    // Clean any inline draft styling tags from text before sending to LLM
    draftTextToProcess = draftTextToProcess.replace(/<span style="[^"]*">([\s\S]*?)<\/span>/g, "$1");
    const hasHeadings = /^#{1,4}\s+\S/m.test(draftTextToProcess);

    // 4. Call LLM with generous output budget (8192 tokens) so multi-section diaries never truncate mid-JSON
    const systemPrompt = buildTidySystemPrompt(plugin.settings.englishLevel, plugin.settings.diaryTone);
    const userPrompt = buildTidyUserPrompt({
      rawContent: draftTextToProcess,
      adoptedExpressions,
      replacedDraftSnippets,
      englishLevel: plugin.settings.englishLevel,
      diaryTone: plugin.settings.diaryTone,
      hasHeadings,
    });

    const responseText = await plugin.llm.complete({
      systemPrompt,
      userPrompt,
      temperature: 0.3,
      maxOutputTokens: 8192,
      modelOverride: plugin.settings.tidyModel || plugin.settings.model,
    });

    const result = parseTidyJsonSafe(responseText);

    // 5. Match related notes in vault by topics
    const topics: string[] = Array.isArray(result.topics) ? result.topics : [];
    const relatedLinks: string[] = [];

    if (topics.length > 0) {
      const allFiles = app.vault.getMarkdownFiles().filter((f) => f.path !== file.path);
      for (const f of allFiles) {
        if (relatedLinks.length >= 3) break;
        const nameLower = f.basename.toLowerCase();
        for (const topic of topics) {
          if (topic && nameLower.includes(topic.toLowerCase())) {
            relatedLinks.push(`"[[${f.basename}]]"`);
            break;
          }
        }
      }
    }

    // 6. Format Markdown according to unified bilingual template
    const moodList = Array.isArray(result.mood) ? result.mood.join(", ") : "reflective";
    const topicList = topics.join(", ");
    const relatedStr = relatedLinks.length > 0 ? `[${relatedLinks.join(", ")}]` : `[]`;

    let expressionsMd = "";
    const expressionsList: Array<{ phrase: string; meaning: string }> = [];

    if (Array.isArray(result.expressions) && result.expressions.length > 0) {
      for (const exp of result.expressions) {
        if (exp.phrase) {
          expressionsList.push({ phrase: exp.phrase, meaning: exp.meaning || "" });
          expressionsMd += `- **${exp.phrase}** — ${exp.meaning || ""}\n`;
        }
      }
    } else {
      expressionsMd = "- (今日無特別記錄的新表達)\n";
    }

    const newEnglish = normalizeSubHeadings((result.english || "").trim());
    const newChinese = normalizeSubHeadings((result.chinese_translation || result.chinese_original || "").trim());

    // Prepare selected original draft content (normalize # / ## user headings to ### under ## 撰寫初稿)
    let newDraftClean = stripBlindSpotFooter(
      originalDraftText.replace(/<span style="[^"]*">([\s\S]*?)<\/span>/g, "$1").trim()
    );
    newDraftClean = normalizeSubHeadings(newDraftClean);

    // Combine with untouched already-tidied sections when performing partial/incremental tidy!
    let finalEnglish = newEnglish;
    let chineseTranslation = newChinese;
    let draftSectionContent = newDraftClean;

    if (isPartialSelection && unselectedTidied.length > 0) {
      if (selectedTidied.length === 0) {
        // Pure incremental append: keep existing ## English / ## 撰寫初稿 / ## 中文對照 100% verbatim and append newly tidied sections!
        finalEnglish = [parsedDoc.existingEnglishBlock, newEnglish].filter(Boolean).join("\n\n").trim();
        draftSectionContent = [parsedDoc.existingDraftBlock, newDraftClean].filter(Boolean).join("\n\n").trim();
        chineseTranslation = [parsedDoc.existingChineseBlock, newChinese].filter(Boolean).join("\n\n").trim();
      } else {
        // Mixed partial re-tidy: preserve unselected tidied sections + add freshly tidied sections
        const keptEng = unselectedTidied.map((s) => s.englishSection).filter((x): x is string => !!x);
        const keptDraft = unselectedTidied.map((s) => normalizeSubHeadings(s.rawMarkdown)).filter(Boolean);
        const keptZh = unselectedTidied.map((s) => s.chineseSection).filter((x): x is string => !!x);
        finalEnglish = [...keptEng, newEnglish].filter(Boolean).join("\n\n").trim();
        draftSectionContent = [...keptDraft, newDraftClean].filter(Boolean).join("\n\n").trim();
        chineseTranslation = [...keptZh, newChinese].filter(Boolean).join("\n\n").trim();
      }

      // Merge existing expressions with newly discovered expressions (deduplicated)
      if (parsedDoc.existingExpressionsBlock && !parsedDoc.existingExpressionsBlock.includes("今日無特別記錄的新表達")) {
        const existingLines = parsedDoc.existingExpressionsBlock
          .split("\n")
          .map((l) => l.trim())
          .filter((l) => l.startsWith("- "));
        const mergedLines = [...existingLines];
        const existingLower = new Set(existingLines.map((l) => l.toLowerCase()));
        for (const exp of expressionsList) {
          const line = `- **${exp.phrase}** — ${exp.meaning || ""}`;
          if (!existingLower.has(line.toLowerCase())) {
            mergedLines.push(line);
            existingLower.add(line.toLowerCase());
          }
        }
        if (mergedLines.length > 0) {
          expressionsMd = mergedLines.join("\n") + "\n";
        }
      }
    }

    // Gather adoptions with source (oral/written blind spots replaced by polished sentences)
    const adoptionsWithSource = todayAdoptions.filter(
      (a) => a.source && a.source.trim().length > 0
    );

    // Format concise upgrades (words / idioms / phrases) instead of dumping entire paragraphs
    const upgrades = Array.isArray((result as any).upgrades) ? (result as any).upgrades : [];
    if (upgrades.length > 0) {
      draftSectionContent += `\n\n### 💡 口說與寫作初稿盲點替換紀錄\n`;
      const seen = new Set<string>();
      for (const item of upgrades) {
        if (!item || !item.upgraded) continue;
        const key = item.upgraded.toLowerCase().trim();
        if (!seen.has(key)) {
          seen.add(key);
          const orig = item.original ? `\`${item.original.trim()}\`` : "初稿表達";
          const meaning = item.meaning ? `（${item.meaning.trim()}）` : "";
          draftSectionContent += `- 💡 ${orig} ➔ **${item.upgraded.trim()}** ${meaning}\n`;
        }
      }
    } else if (adoptionsWithSource.length > 0) {
      draftSectionContent += `\n\n### 💡 口說與寫作初稿盲點替換紀錄\n`;
      const seen = new Set<string>();
      let count = 0;
      for (const item of adoptionsWithSource) {
        if (count >= 3) break;
        const targetClean = item.text.trim();
        const key = targetClean.toLowerCase();
        if (!seen.has(key)) {
          seen.add(key);
          count++;
          const srcShort = (item.source || "").trim();
          const orig = srcShort.length > 30 ? srcShort.slice(0, 28) + "..." : srcShort;
          const upgraded = targetClean.length > 45 ? targetClean.slice(0, 42) + "..." : targetClean;
          draftSectionContent += `- 💡 \`${orig}\` ➔ **${upgraded}**\n`;
        }
      }
    } else if (replacedDraftSnippets.length > 0) {
      const uniqueSnippets = Array.from(new Set(replacedDraftSnippets)).slice(0, 4);
      draftSectionContent += `\n\n> 💡 寫作時替換之初稿片段：${uniqueSnippets.join(" · ")}`;
    }

    // Preserve any unchecked uncompiled sections right at the top (above --- and ## English) so user can keep writing & tidy later!
    const topUncompiledBlock =
      unselectedUncompiled.length > 0
        ? `${unselectedUncompiled.map((s) => s.rawMarkdown.trim()).join("\n\n")}\n\n---\n\n`
        : "";

    const finalContent = `---
title: ${noteTitle}
date: ${entryDate}
created: ${createdDateStr}
type: english-diary
mood: [${moodList}]
topics: [${topicList}]
level: ${plugin.settings.englishLevel}
related: ${relatedStr}
---

${topUncompiledBlock}## English
${finalEnglish}

## 撰寫初稿
${draftSectionContent}

## 中文對照
${chineseTranslation}

## Today's expressions
${expressionsMd.trim()}

> 📖 查看歷史累積的全部表達：[[Expressions|📚 點此一次瀏覽全部表達庫]]
`;

    await app.vault.modify(file, finalContent);

    // 7. Update central Expressions.md hub (merge on partial tidy so earlier expressions today are never lost!)
    await updateExpressionsHub(app, targetFolder, todayDate, expressionsList, isPartialSelection);

    notice.hide();
    new Notice(
      isPartialSelection
        ? `🎉 已整理 ${selectedSections.length} 個勾選章節並同步至表達庫！（未勾選章節已完整保留）`
        : "🎉 今日日記整理完成！已自動同步至 Expressions 表達庫。"
    );

    // Launch Mode B: Full-Text Shadowing Stage with the freshly tidied sections
    const shadowingTarget = isPartialSelection ? newEnglish : finalEnglish;
    if (shadowingTarget && shadowingTarget.length > 0) {
      new FullTextShadowingModal(app, plugin, shadowingTarget, file).open();
    }
  } catch (err: any) {
    notice.hide();
    new Notice(`整理失敗：${err?.message || err}`);
  }
}

async function updateExpressionsHub(
  app: App,
  targetFolder: string,
  todayDate: string,
  expressions: Array<{ phrase: string; meaning: string }>,
  mergeExisting = false
) {
  if (!expressions || expressions.length === 0) return;

  const hubPath = targetFolder ? `${targetFolder}/Expressions.md` : "Expressions.md";
  let expressionsLines = "";
  for (const exp of expressions) {
    if (exp.phrase) {
      expressionsLines += `- **${exp.phrase}** — ${exp.meaning || ""}\n`;
    }
  }
  if (!expressionsLines.trim()) return;

  const newSection = `## [[${todayDate}]]\n${expressionsLines.trim()}`;

  const hubFile = app.vault.getAbstractFileByPath(hubPath);
  const hubExistsOnDisk = !hubFile && (await app.vault.adapter.exists(hubPath));
  if (hubFile instanceof TFile || hubExistsOnDisk) {
    const existingContent = hubFile instanceof TFile
      ? await app.vault.read(hubFile)
      : await app.vault.adapter.read(hubPath);
    const saveHub = async (contentToWrite: string) => {
      if (hubFile instanceof TFile) {
        await app.vault.modify(hubFile, contentToWrite);
      } else {
        await app.vault.adapter.write(hubPath, contentToWrite);
      }
    };
    // Regex for matching existing date section: e.g. "## [[2026-11-13]]" or "## 2026-11-13"
    const sectionPattern = new RegExp(`##\\s+(\\[\\[)?${todayDate}(\\]\\])?[\\s\\S]*?(?=\\n##\\s+|$)`, "i");

    if (sectionPattern.test(existingContent)) {
      let replacementSection = newSection;
      if (mergeExisting) {
        const existingSectionMatch = existingContent.match(sectionPattern)?.[0] || "";
        const existingBullets = existingSectionMatch
          .split("\n")
          .slice(1)
          .map((l) => l.trim())
          .filter((l) => l.startsWith("- "));
        const mergedBullets = [...existingBullets];
        const seen = new Set(existingBullets.map((l) => l.toLowerCase()));
        for (const exp of expressions) {
          if (!exp.phrase) continue;
          const bullet = `- **${exp.phrase}** — ${exp.meaning || ""}`;
          if (!seen.has(bullet.toLowerCase())) {
            mergedBullets.push(bullet);
            seen.add(bullet.toLowerCase());
          }
        }
        replacementSection = `## [[${todayDate}]]\n${mergedBullets.join("\n")}`;
      }
      const updatedContent = existingContent.replace(sectionPattern, replacementSection);
      await saveHub(updatedContent);
    } else {
      // Find divider "---" to insert right below header
      const dividerIndex = existingContent.indexOf("---");
      if (dividerIndex !== -1) {
        const afterDivider = dividerIndex + 3;
        const updatedContent =
          existingContent.slice(0, afterDivider) +
          `\n\n${newSection}\n` +
          existingContent.slice(afterDivider);
        await saveHub(updatedContent);
      } else {
        const updatedContent = `${existingContent.trim()}\n\n---\n\n${newSection}\n`;
        await saveHub(updatedContent);
      }
    }
  } else {
    // Create new Expressions.md
    const initialContent = `# 📚 英文日記核心表達庫 (Expressions Hub)

本筆記由「整理今日日記」自動彙總每天學到的核心表達、單字與道地片語。點擊日期標題即可跳轉至當日完整日記。

---

${newSection}
`;
    try {
      await app.vault.create(hubPath, initialContent);
    } catch {
      await app.vault.adapter.write(hubPath, initialContent);
    }
  }
}
