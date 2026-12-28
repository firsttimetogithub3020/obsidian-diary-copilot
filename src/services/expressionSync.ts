import { App, Notice, requestUrl } from "obsidian";
import type DiaryCopilotPlugin from "../main";
import type { ExpressionSyncPayload, PracticeExpression } from "../types";
import { extractOwnWriting, findWrittenWords, parseExpressionsHub, toPracticePhrase } from "./expressionMatch";
import { clearStudyFeedCache, fetchStudyFeed, normalizeStudyFeedUrl } from "./studyFeed";

const SEND_TIMEOUT_MS = 8000;
const BACKLOG_PER_DAY = 3;
const MAX_EXPRESSIONS_PER_DIARY = 8;
const MAX_PENDING = 30;
const MAX_SENT_KEYS = 3000;

export interface TidySyncInput {
  diaryDate: string;
  adoptionKey: string;
  originalText: string;
  hubPath: string;
  expressions: Array<{ phrase: string; meaning: string; practice?: string }>;
}

interface SyncResult {
  added: string[];
  counted: string[];
  mastered: string[];
}

const keyOf = (word: string) => word.trim().toLowerCase();

async function postPayload(url: string, payload: ExpressionSyncPayload): Promise<SyncResult> {
  const timeout = new Promise<never>((_, reject) => {
    window.setTimeout(() => reject(new Error("連線逾時")), SEND_TIMEOUT_MS);
  });
  const res = await Promise.race([
    requestUrl({
      url,
      method: "POST",
      contentType: "application/json",
      body: JSON.stringify(payload),
      throw: false,
    }),
    timeout,
  ]);
  if (res.status < 200 || res.status >= 300) throw new Error(`HTTP ${res.status}`);
  const list = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
  return { added: list(res.json?.added), counted: list(res.json?.counted), mastered: list(res.json?.mastered) };
}

/** Send queued payloads in order. Stops at the first failure and keeps the rest for next time. */
async function flushPending(plugin: DiaryCopilotPlugin, url: string): Promise<SyncResult> {
  const total: SyncResult = { added: [], counted: [], mastered: [] };
  while (plugin.data.pendingExpressionSync?.length) {
    const payload = plugin.data.pendingExpressionSync[0];
    const res = await postPayload(url, payload);
    total.added.push(...res.added);
    total.counted.push(...res.counted);
    total.mastered.push(...res.mastered);
    plugin.data.pendingExpressionSync = plugin.data.pendingExpressionSync.filter((p) => p !== payload);
    await plugin.saveData(plugin.data);
  }
  return total;
}

/** Older expressions join a few per day, newest first, so they never flood the word list. */
async function pickBacklog(app: App, plugin: DiaryCopilotPlugin, input: TidySyncInput, today: string) {
  if (plugin.data.lastExpressionBacklogDate === today) return [];
  if (!(await app.vault.adapter.exists(input.hubPath))) return [];
  const sent = plugin.data.sentExpressions || {};
  const picked: PracticeExpression[] = [];
  for (const item of parseExpressionsHub(await app.vault.adapter.read(input.hubPath))) {
    if (picked.length >= BACKLOG_PER_DAY) break;
    const word = toPracticePhrase(item.phrase);
    if (!word || item.date === input.diaryDate || sent[keyOf(word)]) continue;
    if (picked.some((p) => keyOf(p.word) === keyOf(word))) continue;
    picked.push({ word, meaning: item.meaning.slice(0, 60), date: item.date });
  }
  return picked;
}

/**
 * After Tidy Up: compare the diary with the practice list on this device, then send only words
 * (new expressions and the ones the user wrote). The diary text itself never leaves the vault.
 * Never throws, so a sync problem cannot affect the tidied diary.
 */
export async function syncDiaryExpressions(app: App, plugin: DiaryCopilotPlugin, input: TidySyncInput) {
  const url = normalizeStudyFeedUrl(plugin.settings.studyFeedUrl);
  if (!url || plugin.settings.syncExpressions === false) return;

  try {
    let supported = false;
    try {
      const feed = await fetchStudyFeed(url, { forceRefresh: true });
      supported = feed.supportsDiarySync === true;
      if (Array.isArray(feed.practiceWords)) plugin.data.practiceWords = feed.practiceWords;
      if (!supported) return;
    } catch (err) {
      console.warn("[Diary Copilot] Study feed unavailable, queueing expressions:", err);
    }

    const adoptions = plugin.data.adoptions[input.adoptionKey] || [];
    const used = findWrittenWords(
      extractOwnWriting(input.originalText, adoptions),
      plugin.data.practiceWords || []
    ).slice(0, 100);

    const today = plugin.getLocalDateStr();
    const fresh: PracticeExpression[] = input.expressions
      .map((e) => ({
        word: toPracticePhrase(e.practice) || toPracticePhrase(e.phrase),
        meaning: (e.meaning || "").slice(0, 60),
        date: input.diaryDate,
      }))
      .filter((e) => e.word)
      .slice(0, MAX_EXPRESSIONS_PER_DIARY);
    const backlog = await pickBacklog(app, plugin, input, today);
    const expressions = [...fresh, ...backlog];
    const hasNew = expressions.length > 0 || used.length > 0;
    if (!hasNew && !plugin.data.pendingExpressionSync?.length) return;

    const sent = { ...(plugin.data.sentExpressions || {}) };
    for (const e of expressions) sent[keyOf(e.word)] = today;
    // Remember the original wording too, so the hub entry is not sent again as backlog.
    for (const e of input.expressions) sent[keyOf(e.phrase)] = today;
    plugin.data.sentExpressions = Object.fromEntries(Object.entries(sent).slice(-MAX_SENT_KEYS));
    if (backlog.length > 0) plugin.data.lastExpressionBacklogDate = today;
    if (hasNew) {
      plugin.data.pendingExpressionSync = [
        ...(plugin.data.pendingExpressionSync || []),
        { diaryDate: input.diaryDate, expressions, used },
      ].slice(-MAX_PENDING);
    }
    await plugin.saveData(plugin.data);

    if (!supported) {
      new Notice("Daily Edition 暫時連不上，表達已留在本機，下次整理日記時補送。", 4000);
      return;
    }

    const res = await flushPending(plugin, url);
    clearStudyFeedCache();
    const parts: string[] = [];
    if (res.added.length > 0) parts.push(`新增 ${res.added.length} 個表達`);
    if (res.counted.length > 0) parts.push(`你寫出了：${res.counted.slice(0, 5).join("、")}`);
    if (res.mastered.length > 0) parts.push(`已掌握：${res.mastered.slice(0, 5).join("、")}`);
    if (parts.length > 0) new Notice(`🔁 Daily Edition\n${parts.join("\n")}`, 7000);
  } catch (err) {
    console.warn("[Diary Copilot] Expression sync failed:", err);
    new Notice("表達暫時沒送到 Daily Edition，下次整理日記時補送。", 4000);
  }
}
