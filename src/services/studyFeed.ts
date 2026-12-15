import { requestUrl } from "obsidian";
import { StudyFeedResponse } from "../types";

const FEED_TIMEOUT_MS = 5000;
const FEED_CACHE_TTL_MS = 15 * 60 * 1000;

interface CachedFeed {
  url: string;
  fetchedAt: number;
  data: StudyFeedResponse;
}

let cachedFeed: CachedFeed | null = null;

export function clearStudyFeedCache() {
  cachedFeed = null;
}

export function normalizeStudyFeedUrl(rawUrl?: string): string {
  const trimmed = String(rawUrl || "").trim();
  if (!trimmed) return "";
  if (!/^https?:\/\//i.test(trimmed)) return "";
  return trimmed;
}

/**
 * 抓取個人學習網頁的「已精讀內容 + 待學習單字」JSON。
 * 內建 5 秒逾時與 15 分鐘快取，離線或失敗時不卡住寫作。
 */
export async function fetchStudyFeed(
  rawUrl: string,
  options: { forceRefresh?: boolean } = {}
): Promise<StudyFeedResponse> {
  const url = normalizeStudyFeedUrl(rawUrl);
  if (!url) {
    throw new Error("尚未設定有效的學習網頁連線網址");
  }

  const now = Date.now();
  if (
    !options.forceRefresh &&
    cachedFeed &&
    cachedFeed.url === url &&
    now - cachedFeed.fetchedAt < FEED_CACHE_TTL_MS
  ) {
    return cachedFeed.data;
  }

  const timeoutPromise = new Promise<never>((_, reject) => {
    window.setTimeout(() => reject(new Error("連線逾時（超過 5 秒），請稍後再試")), FEED_TIMEOUT_MS);
  });

  const reqPromise = requestUrl({
    url,
    method: "GET",
    headers: { Accept: "application/json" },
    throw: false,
  });

  const res = await Promise.race([reqPromise, timeoutPromise]);
  if (res.status < 200 || res.status >= 300) {
    let serverMsg = "";
    try {
      serverMsg = res.json?.error || "";
    } catch {}
    throw new Error(serverMsg || `伺服器回應錯誤（HTTP ${res.status}）`);
  }

  const data = res.json as StudyFeedResponse;
  if (!data || !Array.isArray(data.items) || !Array.isArray(data.vocabWords)) {
    throw new Error("回傳資料格式不符，請確認連線網址是否正確");
  }

  cachedFeed = { url, fetchedAt: now, data };
  return data;
}
