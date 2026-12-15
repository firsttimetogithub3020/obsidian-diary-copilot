import { App, Modal, Notice } from "obsidian";
import { StudyFeedItem, StudyFeedResponse, StudyVocabWord } from "../types";
import { fetchStudyFeed } from "../services/studyFeed";

export type StudyTopicPickResult =
  | { kind: "study"; item: StudyFeedItem; vocabWords: StudyVocabWord[] }
  | { kind: "vocab"; vocabWords: StudyVocabWord[]; todayDate: string }
  | { kind: "free" };

function formatShortDate(dateStr: string): string {
  const m = String(dateStr || "").match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return dateStr || "";
  return `${Number(m[2])}/${Number(m[3])}`;
}

export class StudyTopicModal extends Modal {
  private feedUrl: string;
  private usedTopicIds: Record<string, string>;
  private onPick: (result: StudyTopicPickResult) => void;
  private feed: StudyFeedResponse | null = null;
  private loading = false;
  private errorMsg = "";

  constructor(
    app: App,
    options: {
      feedUrl: string;
      usedTopicIds?: Record<string, string>;
      onPick: (result: StudyTopicPickResult) => void;
    }
  ) {
    super(app);
    this.feedUrl = options.feedUrl;
    this.usedTopicIds = options.usedTopicIds || {};
    this.onPick = options.onPick;
  }

  async onOpen() {
    this.titleEl.setText("選擇今日日記引導主題");
    this.modalEl.addClass("diary-copilot-study-modal");
    await this.loadFeed(false);
  }

  private async loadFeed(forceRefresh: boolean) {
    this.loading = true;
    this.errorMsg = "";
    this.renderBody();
    try {
      this.feed = await fetchStudyFeed(this.feedUrl, { forceRefresh });
    } catch (e: any) {
      this.errorMsg = e?.message || "無法連線到學習網頁";
    } finally {
      this.loading = false;
      this.renderBody();
    }
  }

  private renderBody() {
    const { contentEl } = this;
    contentEl.empty();

    // Header bar with refresh button
    const topBar = contentEl.createDiv({ cls: "diary-copilot-study-topbar" });
    topBar.style.display = "flex";
    topBar.style.alignItems = "center";
    topBar.style.justifyContent = "space-between";
    topBar.style.gap = "8px";
    topBar.style.marginBottom = "12px";

    const subtitle = topBar.createEl("span", {
      text: this.loading
        ? "正在同步你的學習紀錄..."
        : this.feed
          ? `帳號：${this.feed.accountEmail}`
          : "離線或尚未同步",
    });
    subtitle.style.fontSize = "12px";
    subtitle.style.color = "var(--text-muted)";

    const refreshBtn = topBar.createEl("button", { text: "↻ 重新整理" });
    refreshBtn.disabled = this.loading;
    refreshBtn.style.fontSize = "12px";
    refreshBtn.style.padding = "4px 10px";
    refreshBtn.addEventListener("click", () => this.loadFeed(true));

    if (this.errorMsg) {
      const errEl = contentEl.createDiv();
      errEl.style.padding = "8px 10px";
      errEl.style.marginBottom = "10px";
      errEl.style.borderRadius = "6px";
      errEl.style.background = "var(--background-secondary)";
      errEl.style.color = "var(--text-error)";
      errEl.style.fontSize = "13px";
      errEl.setText(`⚠️ ${this.errorMsg}（你仍可直接選擇自由寫作）`);
    }

    if (this.loading) {
      const loadEl = contentEl.createDiv({ text: "載入中…" });
      loadEl.style.padding = "16px 0";
      loadEl.style.textAlign = "center";
      loadEl.style.color = "var(--text-muted)";
      return;
    }

    const listEl = contentEl.createDiv();
    listEl.style.display = "flex";
    listEl.style.flexDirection = "column";
    listEl.style.gap = "8px";

    const items = this.feed?.items || [];
    const vocabWords = this.feed?.vocabWords || [];

    // Sort: today's unused -> today's used -> recent unused -> recent used
    const sortedItems = [...items].sort((a, b) => {
      if (a.studiedToday !== b.studiedToday) return a.studiedToday ? -1 : 1;
      const aUsed = Boolean(this.usedTopicIds[a.id]);
      const bUsed = Boolean(this.usedTopicIds[b.id]);
      if (aUsed !== bUsed) return aUsed ? 1 : -1;
      return String(b.studiedAt || "").localeCompare(String(a.studiedAt || ""));
    });

    const todayItems = sortedItems.filter((i) => i.studiedToday);
    const recentItems = sortedItems.filter((i) => !i.studiedToday);

    const renderItemCard = (item: StudyFeedItem) => {
      const isUsed = Boolean(this.usedTopicIds[item.id]);
      const btn = listEl.createEl("button");
      btn.style.display = "flex";
      btn.style.flexDirection = "column";
      btn.style.alignItems = "flex-start";
      btn.style.textAlign = "left";
      btn.style.width = "100%";
      btn.style.height = "auto";
      btn.style.padding = "10px 12px";
      btn.style.gap = "4px";
      btn.style.whiteSpace = "normal";
      if (isUsed) btn.style.opacity = "0.72";

      const metaRow = btn.createDiv();
      metaRow.style.display = "flex";
      metaRow.style.alignItems = "center";
      metaRow.style.gap = "6px";
      metaRow.style.fontSize = "11.5px";
      metaRow.style.color = "var(--text-muted)";

      const dateTag = item.studiedToday ? "今日已精讀" : `${formatShortDate(item.studiedDate)} 已精讀`;
      metaRow.createSpan({ text: `${item.sourceLabel} · ${dateTag}` });
      if (item.level) {
        metaRow.createSpan({ text: `· ${item.level}` });
      }
      if (isUsed) {
        const usedBadge = metaRow.createSpan({ text: "· 已寫過" });
        usedBadge.style.fontStyle = "italic";
      }

      const titleDiv = btn.createDiv({ text: item.title });
      titleDiv.style.fontWeight = "600";
      titleDiv.style.fontSize = "14px";
      titleDiv.style.lineHeight = "1.35";

      btn.addEventListener("click", () => {
        this.close();
        this.onPick({ kind: "study", item, vocabWords });
      });
    };

    if (todayItems.length > 0) {
      const h = listEl.createDiv({ text: "今日已精讀（有答題紀錄）" });
      h.style.fontSize = "12px";
      h.style.fontWeight = "600";
      h.style.color = "var(--text-muted)";
      h.style.marginTop = "2px";
      todayItems.forEach(renderItemCard);
    }

    if (recentItems.length > 0) {
      const h = listEl.createDiv({
        text: todayItems.length > 0 ? "近期已精讀" : "今日尚未答題 · 近期已精讀",
      });
      h.style.fontSize = "12px";
      h.style.fontWeight = "600";
      h.style.color = "var(--text-muted)";
      h.style.marginTop = todayItems.length > 0 ? "8px" : "2px";
      recentItems.slice(0, 6).forEach(renderItemCard);
    }

    if (vocabWords.length > 0) {
      const vocabBtn = listEl.createEl("button");
      vocabBtn.style.display = "flex";
      vocabBtn.style.flexDirection = "column";
      vocabBtn.style.alignItems = "flex-start";
      vocabBtn.style.textAlign = "left";
      vocabBtn.style.width = "100%";
      vocabBtn.style.height = "auto";
      vocabBtn.style.padding = "10px 12px";
      vocabBtn.style.gap = "4px";
      vocabBtn.style.marginTop = "4px";
      vocabBtn.style.whiteSpace = "normal";

      const titleDiv = vocabBtn.createDiv({ text: "📝 用待學習單字出題" });
      titleDiv.style.fontWeight = "600";
      titleDiv.style.fontSize = "14px";

      const preview = vocabWords
        .slice(0, 5)
        .map((w) => w.word)
        .join(" · ");
      const subDiv = vocabBtn.createDiv({ text: `圍繞單字展開生活反思：${preview}` });
      subDiv.style.fontSize = "12px";
      subDiv.style.color = "var(--text-muted)";

      vocabBtn.addEventListener("click", () => {
        this.close();
        this.onPick({
          kind: "vocab",
          vocabWords,
          todayDate: this.feed?.todayDate || "",
        });
      });
    } else if (sortedItems.length === 0 && !this.errorMsg) {
      const emptyEl = listEl.createDiv({
        text: "目前尚無近期答題紀錄或待學習單字，完成任一篇閱讀批改後就會自動出現。",
      });
      emptyEl.style.fontSize = "12.5px";
      emptyEl.style.color = "var(--text-muted)";
      emptyEl.style.padding = "6px 0";
    }

    // Always offer Free Writing fallback
    const freeBtn = listEl.createEl("button");
    freeBtn.style.width = "100%";
    freeBtn.style.padding = "10px 12px";
    freeBtn.style.marginTop = "6px";
    freeBtn.style.textAlign = "left";
    freeBtn.style.height = "auto";
    freeBtn.setText("✍️ 自由寫作（使用原本的通用破冰提問）");
    freeBtn.addEventListener("click", () => {
      this.close();
      this.onPick({ kind: "free" });
    });
  }

  onClose() {
    this.contentEl.empty();
  }
}

export function showStudyFeedErrorNotice(err: unknown) {
  const msg = err instanceof Error ? err.message : String(err || "連線失敗");
  new Notice(`學習網頁連線失敗：${msg}`, 3500);
}
