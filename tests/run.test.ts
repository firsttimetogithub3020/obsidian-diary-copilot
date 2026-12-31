// Run with `npm test`. Obsidian is replaced by tests/obsidian-stub.js.
import assert from "node:assert";
import { test } from "node:test";
import { notices, setResponse, requested } from "obsidian";
import { extractInquiryContext } from "../src/engine/context";
import { SummaryManager } from "../src/engine/summary";
import { GeminiProvider } from "../src/llm/gemini";
import { tidyUpTodayDiary } from "../src/commands/tidyUp";
import { checkAndApplyPluginUpdate } from "../src/services/updater";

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
