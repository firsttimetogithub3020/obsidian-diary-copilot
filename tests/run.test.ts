// Run with `npm test`. Obsidian is replaced by tests/obsidian-stub.js.
import assert from "node:assert";
import { test } from "node:test";
import { notices, setResponse, requested } from "obsidian";
import { extractInquiryContext } from "../src/engine/context";
import { SummaryManager } from "../src/engine/summary";
import { GeminiProvider } from "../src/llm/gemini";
import { tidyUpTodayDiary } from "../src/commands/tidyUp";
import { checkAndApplyPluginUpdate } from "../src/services/updater";
import { findUnusedExpressions, parseCorrections, parsePatterns, runWeaknessReview } from "../src/commands/weaknessReview";
import { buildInquirySystemPrompt } from "../src/llm/prompts";

test("inquiry follows the cursor inside a headed section", () => {
  const doc = "# Work\nFirst thing happened. Second thing happened.\nThe last line.";
  assert.equal(extractInquiryContext(doc, doc.indexOf("First") + 3).focusSentence, "First thing happened.");
});

test("usage is counted and the daily limit blocks", async () => {
  const llm = new GeminiProvider("k", "m");
  let used = 0;
  let tokens: number[] = [];
  llm.usageHooks = { canRequest: () => used < 1, record: (i, o) => { used++; tokens = [i, o]; } };
  setResponse({
    candidates: [{ content: { parts: [{ text: "ok" }] } }],
    usageMetadata: { promptTokenCount: 7, candidatesTokenCount: 2, thoughtsTokenCount: 3 },
  });
  assert.equal(await llm.complete({ systemPrompt: "", userPrompt: "" }), "ok");
  assert.deepEqual([used, ...tokens], [1, 7, 5]);
  await assert.rejects(llm.complete({ systemPrompt: "", userPrompt: "" }), /上限/);
});

test("paragraph summary is reused until the earlier paragraphs change", async () => {
  let calls = 0;
  const summaries = new SummaryManager({} as any, { complete: async () => `summary ${++calls}` } as any);
  assert.equal(await summaries.getParagraphSummary("a\n\nb"), undefined);
  assert.equal(await summaries.getParagraphSummary("a\n\nb\n\nc"), "summary 1");
  assert.equal(await summaries.getParagraphSummary("a\n\nb\n\nc still typing"), "summary 1");
  assert.equal(await summaries.getParagraphSummary("a changed\n\nb\n\nc"), "summary 2");
});

async function tidy(editDuringCall: boolean) {
  const original = "---\ntitle: T\nweather: rain\ntags:\n  - a\ntopics: [old]\n---\nHello today.\n";
  let disk = original;
  const files: Record<string, string> = { "Diary/.drafts/2026-12-31.md": "first backup" };
  const file = { basename: "2026-12-31", path: "Diary/2026-12-31.md", parent: { path: "Diary" }, stat: { ctime: 0 } };
  const app: any = {
    workspace: { getActiveViewOfType: () => ({ file, save: async () => {} }) },
    vault: {
      read: async () => disk,
      process: async (_f: unknown, fn: (s: string) => string) => (disk = fn(disk)),
      getMarkdownFiles: () => [],
      getAbstractFileByPath: () => null,
      create: async (k: string, v: string) => { files[k] = v; },
      adapter: {
        exists: async (k: string) => k in files || k.endsWith(".drafts"),
        mkdir: async () => {},
        write: async (k: string, v: string) => { files[k] = v; },
        read: async (k: string) => files[k],
      },
    },
  };
  const plugin: any = {
    settings: { diaryFolder: "Diary", englishLevel: "x", diaryTone: "natural" },
    data: { adoptions: {} },
    llm: {
      complete: async () => {
        if (editDuringCall) disk += "typed while waiting\n";
        return JSON.stringify({ english: "Hello.", topics: [], expressions: [] });
      },
    },
  };
  await tidyUpTodayDiary(app, plugin);
  return { disk, files, original };
}

test("tidy keeps custom properties and earlier backups", async () => {
  const { disk, files, original } = await tidy(false);
  assert.match(disk, /## English\nHello\./);
  assert.match(disk, /related: \[\]\nweather: rain\ntags:\n  - a\n---\n/);
  assert.equal(disk.match(/^topics:/gm)!.length, 1);
  assert.equal(files["Diary/.drafts/2026-12-31.md"], "first backup");
  assert.ok(Object.values(files).includes(original));
});

test("tidy does not overwrite text typed while waiting", async () => {
  notices.length = 0;
  const { disk, files, original } = await tidy(true);
  assert.equal(disk, original + "typed while waiting\n");
  assert.ok(notices.some((n: string) => n.includes("沒有寫入")));
  assert.ok(!("Diary/Expressions.md" in files));
});

test("updater only looks at published releases", async () => {
  requested.length = 0;
  setResponse({ version: "9.9.9" });
  (globalThis as any).window = { setTimeout: () => 0 };
  const written: string[] = [];
  const app: any = {
    vault: {
      configDir: ".obsidian",
      adapter: { exists: async () => false, mkdir: async () => {}, write: async (k: string) => { written.push(k); } },
    },
  };
  await checkAndApplyPluginUpdate(app, { id: "diary-copilot", version: "0.0.1" } as any);
  assert.ok(requested.length > 0);
  assert.deepEqual(requested.filter((u: string) => u.includes("/main/")), []);
  assert.ok(requested.some((u: string) => u.includes("/v9.9.9/main.js")));
});

const REVIEWED_NOTE = `## English
- \`not this\` ➔ **outside the section**

## ✍️ 我的英文精修對照
### Work
- **修改重點**：
  - \`I very like\` ➔ **I really like**（副詞位置）
  - \`discuss about\` ➔ **discuss**
- 💡 \`中文\` ➔ **adopted suggestion**

## Today's expressions
- \`nor this\` ➔ **after the section**
`;

test("corrections come only from the review section", () => {
  assert.deepEqual(
    parseCorrections(REVIEWED_NOTE, "2026-12-30").map((c) => [c.original, c.upgraded, c.reason]),
    [["I very like", "I really like", "副詞位置"], ["discuss about", "discuss", ""]]
  );
});

test("patterns need two real corrections each", () => {
  const response = JSON.stringify({ patterns: [{ title: "once", items: [1, 99] }, { title: "twice", items: [2, 3, 3] }] });
  assert.deepEqual(parsePatterns(response, 3).map((p) => [p.title, p.items]), [["twice", [2, 3]]]);
});

test("review writes a new report and remembers the focus for inquiry", async () => {
  const files: Record<string, string> = { "日記/Reviews/弱點回顧 2026-12-31.md": "my notes" };
  const notes = ["2026-12-30", "2026-12-29", "2026-12-28"].map((d) => ({ basename: d, path: `日記/${d}.md` }));
  const app: any = {
    workspace: { openLinkText: async () => {} },
    vault: {
      getMarkdownFiles: () => notes,
      cachedRead: async () => REVIEWED_NOTE,
      create: async (k: string, v: string) => { files[k] = v; },
      adapter: { exists: async (k: string) => k in files, mkdir: async () => {}, read: async (k: string) => files[k] },
    },
  };
  const plugin: any = {
    settings: { diaryFolder: "日記" },
    data: {},
    getLocalDateStr: () => "2026-12-31",
    saveSettings: async () => {},
    llm: { complete: async () => JSON.stringify({ patterns: [{ title: "副詞位置", tip: "放在動詞前", items: [1, 3] }] }) },
  };
  await runWeaknessReview(app, plugin);
  assert.equal(files["日記/Reviews/弱點回顧 2026-12-31.md"], "my notes");
  assert.match(files["日記/Reviews/弱點回顧 2026-12-31 (2).md"], /## 1\. 副詞位置（2 次）[\s\S]*\[\[2026-12-30\]\]/);
  assert.deepEqual(plugin.data.weaknessFocus, ["副詞位置：放在動詞前"]);
  assert.ok(buildInquirySystemPrompt("upper-intermediate", "casual", plugin.data.weaknessFocus).includes("放在動詞前"));
  assert.ok(!buildInquirySystemPrompt("upper-intermediate").includes("weak_points"));
});

test("unused expressions ignore the AI rendering and count only later writing", () => {
  const hub = "## [[2026-12-01]]\n- **face the music** — a\n- **hit the pillow** — b\n- **up for grabs** — c\n";
  const notes = [
    { date: "2026-12-02", content: "## 📖 日記正文\nI faced the music today.\n\n## English\nIt was up for grabs.\n" },
    { date: "2026-12-01", content: "I hit the pillow." },
  ];
  assert.deepEqual(findUnusedExpressions(hub, notes, {}).map((e) => e.phrase), ["hit the pillow", "up for grabs"]);
});
