import { Plugin, MarkdownView, TFile, Platform, Notice } from "obsidian";
import { EditorView, ViewUpdate } from "@codemirror/view";
import { DEFAULT_SETTINGS, DiaryCopilotSettingTab, DIARY_TONE_OPTIONS, GEPT_LEVEL_OPTIONS } from "./settings";
import { PluginData, PluginSettings, SuggestionItem, DiaryTone, InquiryItem, EnglishLevel, StoredSectionStudyContext } from "./types";
import { GeminiProvider } from "./llm/gemini";
import { SummaryManager } from "./engine/summary";
import { SuggestionScheduler } from "./engine/scheduler";
import { extractContextFromDoc, extractSentenceToPolish, extractParagraphToPolish, extractInquiryContext } from "./engine/context";
import { CardPanel, forceDismissSoftKeyboard, capitalizeSentenceStart } from "./ui/cardPanel";
import { ghostTextField, setGhostTextEffect, draftMarkField, setDraftMarkEffect } from "./ui/ghostText";
import { afterthoughtDecoPlugin, computeEnglishWordDiff } from "./ui/afterthoughtDeco";
import { createDiaryKeymap } from "./ui/keymap";
import { openTodayDiary } from "./commands/openToday";
import { tidyUpTodayDiary } from "./commands/tidyUp";
import { buildPolishSystemPrompt, buildPolishUserPrompt, buildInquirySystemPrompt, buildInquiryUserPrompt } from "./llm/prompts";
import { parseInquiryResponse } from "./engine/parser";
import { SelectionPopover } from "./ui/selectionPopover";
import { FullTextShadowingModal } from "./ui/fullTextShadowingModal";
import { ShadowingPrepModal } from "./ui/shadowingPrepModal";
import { checkAndApplyPluginUpdate } from "./services/updater";
import { globalSpeechRecognizer } from "./services/speech";
import { normalizeStudyFeedUrl } from "./services/studyFeed";
import { StudyTopicModal, StudyTopicPickResult } from "./ui/studyTopicModal";

export default class DiaryCopilotPlugin extends Plugin {
  settings: PluginSettings;
  data: PluginData;
  llm: GeminiProvider;
  summaryManager: SummaryManager;
  scheduler: SuggestionScheduler;

  // Active view tracking
  private activeView: MarkdownView | null = null;
  private lastActiveMarkdownView: MarkdownView | null = null;
  private currentFilePath = "";
  private cardPanel: CardPanel | null = null;
  private currentActiveEditorView: EditorView | null = null;
  private isPolishMode = false;
  private currentPolishItem: SuggestionItem | null = null;
  private lastPolishScope: "sentence" | "paragraph" = "sentence";
  private lastPolishSentenceRange: { from: number; to: number } | null = null;
  private lastPolishParagraphRange: { from: number; to: number } | null = null;
  private lastPolishCursor: number = -1;
  private lastPolishFilePath: string = "";
  private activePolishRequestId = 0;
  private isInquiryMode = false;
  private currentInquiryItem: InquiryItem | null = null;
  private inquirySession: {
    filePath: string;
    sectionHeading: string;
    round: number;
    lastSectionSnapshot: string;
    lastQuestion: string;
    isChineseDominant: boolean;
    turns: Array<{ round: number; question: string; userReply?: string }>;
  } | null = null;
  private manuallyEnabledNotes = new Set<string>();
  private manuallyDisabledNotes = new Set<string>();
  private isCopilotGloballyMuted = false;
  private selectionPopover: SelectionPopover | null = null;
  private ribbonIconEl: HTMLElement | null = null;
  private lastSelectedText = "";
  private lastSelectedRange: { from: number; to: number } | null = null;
  private lastSelectedTime = 0;
  private lastAdoptedText = "";
  private lastAdoptedTime = 0;
  private activeShadowBackup: { from: number; originalText: string; filePath: string } | null = null;
  private activeReplaceState: {
    cardIdx: number;
    cardText: string;
    originalText: string;
    from: number;
    to: number;
    filePath: string;
  } | null = null;

  async onload() {
    await this.loadPluginData();

    this.llm = new GeminiProvider(this.settings.geminiApiKey, this.settings.model);
    let lastLimitNotice = 0;
    this.llm.usageHooks = {
      canRequest: () => {
        const used = this.data.usage[this.getLocalDateStr()]?.requests || 0;
        if (used < this.settings.dailyRequestLimit) return true;
        if (Date.now() - lastLimitNotice > 60000) {
          lastLimitNotice = Date.now();
          new Notice(`⚠️ 今日 AI 請求已達上限（${this.settings.dailyRequestLimit} 次），可在外掛設定中調高。`, 6000);
        }
        return false;
      },
      record: (inTokens, outTokens) => this.recordUsage(inTokens, outTokens),
    };
    this.summaryManager = new SummaryManager(this.app.vault, this.llm);

    // Initialize SuggestionScheduler
    this.scheduler = new SuggestionScheduler(
      this.llm,
      () => this.settings,
      {
        onLoading: () => {
          if (!this.isPolishMode) {
            this.cardPanel?.setLoading();
          }
        },
        onSuggestion: (item: SuggestionItem) => {
          if (this.isPolishMode) return;
          this.cardPanel?.updateSuggestions(item, false);

          // Unified behavior: NEVER auto-inject ghost text into editor above!
          // Ghost text is ONLY activated when user explicitly clicks card body for typing drill.
        },
        onError: () => {
          if (!this.isPolishMode) {
            const hasKey = !!this.settings.geminiApiKey;
            this.cardPanel?.setError(hasKey ? "⚠️ 連線異常，請檢查網路或模型" : "⚠️ 請先在 Diary Copilot 外掛設定中填入 Gemini API Key");
            this.clearGhostText();
          }
        },
        onShadowComplete: (completedText: string) => {
          new Notice("🎉 跟寫練習完成！", 2000);
          this.activeShadowBackup = null;
          this.commitReplaceState();
          this.cardPanel?.setToggledState(null, null);
          this.recordAdoption(completedText, "shadow");
          this.clearGhostText();
        },
        onOralShadowComplete: (targetText: string, anchorPos: number, cursorOffset: number) => {
          // If CardPanel's dedicated Oral Studio is currently running, it exclusively handles adoption!
          if (this.cardPanel?.isOralActive()) {
            return;
          }
          const cleanText = targetText.trim();
          if (this.lastAdoptedText === cleanText && Date.now() - this.lastAdoptedTime < 2500) {
            console.warn("[Diary Copilot] Suppressed duplicate onOralShadowComplete within 2.5s:", cleanText);
            return;
          }
          this.lastAdoptedText = cleanText;
          this.lastAdoptedTime = Date.now();
          this.activeShadowBackup = null;

          const editorView = this.getEditorView();
          if (editorView) {
            editorView.dispatch({
              changes: {
                from: anchorPos,
                to: cursorOffset,
                insert: targetText,
              },
              selection: { anchor: anchorPos + targetText.length },
              userEvent: "input",
            });
          }
          new Notice("🎉 口說跟讀成功！已自動填入標準句子", 2500);
          this.recordAdoption(targetText, "oral");
          this.clearGhostText();
        },
        onShadowAbandon: () => {
          this.commitReplaceState();
          this.cardPanel?.setToggledState(null, null);
          const rolledBack = this.rollbackShadowBackup();
          new Notice(rolledBack ? "已復原原本文字並解鎖卡片" : "已解鎖卡片", 1500);
          this.clearGhostText();
        },
      }
    );

    // Register UI & Keymap Editor Extensions
    this.registerEditorExtension([
      ghostTextField,
      draftMarkField,
      afterthoughtDecoPlugin,
      createDiaryKeymap({
        getCurrentSuggestion: () => {
          return this.isPolishMode
            ? this.currentPolishItem
            : (this.cardPanel?.getCurrentItem() || this.scheduler.getCurrentSuggestion());
        },
        onAdopt: (text, kind, sourceRange) => this.adoptSuggestion(text, kind, sourceRange),
        onDismiss: () => {
          this.handleDismiss();
        },
        onPolishRequest: () => {
          this.handlePolishSentence();
        },
        onInquiryRequest: () => {
          this.handleInquiryPrompt();
        },
        onToggleCardsRequest: () => {
          if (this.scheduler.isShadowMode()) {
            this.rollbackShadowBackup();
            this.scheduler.clear();
            this.clearGhostText();
          }
          this.commitReplaceState();
          this.cardPanel?.toggleFoldCards();
        },
        isShadowMode: () => this.scheduler.isShadowMode(),
        onDirectPaste: () => this.handleDirectPaste(),
      }),
      EditorView.updateListener.of((update: ViewUpdate) => {
        this.handleEditorUpdate(update);
      }),
    ]);

    // Reading View Post-Processor: apply matching humanistic Afterthought card styling under `#### Afterthought`
    this.registerMarkdownPostProcessor((el, ctx) => {
      const h4 = el.querySelector("h4");
      if (h4 && /^(?:✦\s*)?Afterthought$/i.test((h4.textContent || "").trim())) {
        el.addClass("diary-copilot-rv-afterthought-heading");
        return;
      }

      const info = ctx.getSectionInfo(el);
      if (!info || !info.text) return;
      const lines = info.text.split("\n");
      const targetLine = Math.min(info.lineStart, lines.length - 1);
      if (targetLine < 0) return;

      // Skip if this block itself is a heading or horizontal rule
      const firstLine = (lines[targetLine] || "").trim();
      if (/^#{1,4}\s+/.test(firstLine) || /^([-*_])\1{2,}$/.test(firstLine)) {
        return;
      }

      // Walk backwards from this block to see if it belongs to a `#### Afterthought` section or `## ✍️ 我的英文精修對照`
      let inReviewSection = false;
      for (let i = targetLine - 1; i >= 0; i--) {
        const l = lines[i].trim();
        if (/^####\s+(?:✦\s*)?Afterthought\s*$/i.test(l)) {
          el.addClass("diary-copilot-rv-afterthought-body");
          // Check if this is the last body block before the next heading/divider or EOF
          let isLastBlock = true;
          for (let j = info.lineEnd + 1; j < lines.length; j++) {
            const nextL = lines[j].trim();
            if (!nextL) continue;
            if (!/^#{1,4}\s+\S/.test(nextL) && !/^([-*_])\1{2,}$/.test(nextL)) {
              isLastBlock = false;
            }
            break;
          }
          if (isLastBlock) {
            el.addClass("diary-copilot-rv-afterthought-end");
          }
          return;
        }
        if (/^##\s+✍️\s*我的英文精修對照\s*$/.test(l)) {
          inReviewSection = true;
          break;
        }
        if (/^##\s+\S/.test(l)) {
          return;
        }
        if (/^#{1,4}\s+\S/.test(l) || /^([-*_])\1{2,}$/.test(l)) {
          // Might be a `###` subsection inside `## ✍️ 我的英文精修對照`; keep scanning upward for `## `
          continue;
        }
      }

      if (!inReviewSection) return;

      // Reading View styling for `## ✍️ 我的英文精修對照`: color-coded Original vs. Polished + word-level diff highlights
      const topLis = Array.from(el.querySelectorAll(":scope > ul > li"));
      if (topLis.length === 0) return;

      const extractAfterColon = (li: Element): { textNode: Text; prefixLen: number; bodyText: string } | null => {
        // Expect `<strong>LABEL</strong>：content` as direct children
        const strong = li.querySelector(":scope > strong");
        if (!strong) return null;
        let sibling = strong.nextSibling;
        while (sibling && sibling.nodeType === Node.TEXT_NODE && !(sibling.textContent || "").trim()) {
          sibling = sibling.nextSibling;
        }
        if (!sibling || sibling.nodeType !== Node.TEXT_NODE) return null;
        const full = sibling.textContent || "";
        const colonMatch = full.match(/^[:：]\s*/);
        if (!colonMatch) return null;
        return {
          textNode: sibling as Text,
          prefixLen: colonMatch[0].length,
          bodyText: full.slice(colonMatch[0].length),
        };
      };

      const applyDiffSpansToTextNode = (
        textNode: Text,
        prefixLen: number,
        bodyText: string,
        spans: Array<{ start: number; end: number }>,
        cls: string
      ) => {
        if (!spans.length || !textNode.parentNode) return;
        const frag = document.createDocumentFragment();
        const full = textNode.textContent || "";
        frag.appendChild(document.createTextNode(full.slice(0, prefixLen)));
        let cursorPos = 0;
        for (const sp of spans) {
          if (sp.start > cursorPos) {
            frag.appendChild(document.createTextNode(bodyText.slice(cursorPos, sp.start)));
          }
          const spanEl = document.createElement("span");
          spanEl.className = cls;
          spanEl.textContent = bodyText.slice(sp.start, sp.end);
          frag.appendChild(spanEl);
          cursorPos = sp.end;
        }
        if (cursorPos < bodyText.length) {
          frag.appendChild(document.createTextNode(bodyText.slice(cursorPos)));
        }
        textNode.parentNode.replaceChild(frag, textNode);
      };

      let pendingOrig: { textNode: Text; prefixLen: number; bodyText: string } | null = null;
      for (const li of topLis) {
        const strongText = (li.querySelector(":scope > strong")?.textContent || "").trim();
        if (strongText === "我的原稿") {
          li.addClass("diary-copilot-rv-review-line", "diary-copilot-rv-review-orig");
          pendingOrig = extractAfterColon(li);
        } else if (strongText === "地道精修") {
          li.addClass("diary-copilot-rv-review-line", "diary-copilot-rv-review-polished");
          const polInfo = extractAfterColon(li);
          if (pendingOrig && polInfo && pendingOrig.bodyText.trim() && polInfo.bodyText.trim()) {
            const diff = computeEnglishWordDiff(pendingOrig.bodyText, polInfo.bodyText);
            applyDiffSpansToTextNode(
              pendingOrig.textNode,
              pendingOrig.prefixLen,
              pendingOrig.bodyText,
              diff.delSpans,
              "diary-copilot-review-diff-del"
            );
            applyDiffSpansToTextNode(
              polInfo.textNode,
              polInfo.prefixLen,
              polInfo.bodyText,
              diff.addSpans,
              "diary-copilot-review-diff-add"
            );
          }
          pendingOrig = null;
        } else if (strongText === "中文語意對照") {
          li.addClass("diary-copilot-rv-review-line", "diary-copilot-rv-review-gloss");
          pendingOrig = null;
        } else if (strongText === "修改重點") {
          li.addClass("diary-copilot-rv-review-notes");
          li.querySelectorAll("ul > li").forEach((subLi) => {
            subLi.addClass("diary-copilot-rv-review-note-item");
          });
          pendingOrig = null;
        } else {
          pendingOrig = null;
        }
      }
    });

    // Global Key Listener for Tab (direct paste in shadow mode), Alt/Option+1/2/3/4 card selection, F4 toggle cards, and Escape unlock
    this.registerDomEvent(window, "keydown", (e: KeyboardEvent) => {
      if (e.key === "Tab" && !e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey) {
        if (this.scheduler.isShadowMode()) {
          this.handleDirectPaste();
          e.preventDefault();
          e.stopPropagation();
          return;
        }
      }
      if (e.key === "Escape") {
        if (document.querySelector(".modal-container")) {
          return;
        }
        if (this.selectionPopover?.isVisible()) {
          this.selectionPopover.hide();
          e.preventDefault();
          e.stopPropagation();
          return;
        }
        if (this.cardPanel?.isOralActive()) {
          this.cardPanel.cancelOralShadowing();
          e.preventDefault();
          e.stopPropagation();
          return;
        }
        if (this.scheduler.isShadowMode()) {
          this.handleDismiss();
          e.preventDefault();
          e.stopPropagation();
          return;
        }
      }
      if (e.key === "F3" && !e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey) {
        if (e.defaultPrevented) return;
        if (document.querySelector(".modal-container")) return;
        if (this.getActiveMarkdownView()) {
          e.preventDefault();
          e.stopPropagation();
          this.handlePolishSentence();
          return;
        }
      }
      if (e.key === "F5" && !e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey) {
        if (e.defaultPrevented) return;
        if (document.querySelector(".modal-container")) return;
        if (this.getActiveMarkdownView()) {
          e.preventDefault();
          e.stopPropagation();
          this.handleInquiryPrompt();
          return;
        }
      }
      if (e.key === "F6") {
        if (e.defaultPrevented) return;
        if (this.cardPanel) {
          this.cardPanel.toggleFoldCards();
          e.preventDefault();
          e.stopPropagation();
          return;
        }
      }
      if (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey) {
        if (e.code === "Digit0" || e.key === "0" || e.key === "º") {
          if (this.cardPanel?.toggleProofreadView()) {
            e.preventDefault();
            e.stopPropagation();
          }
        } else if (e.code === "Digit1" || e.key === "1" || e.key === "¡") {
          if (this.triggerCardAdopt(1)) {
            e.preventDefault();
            e.stopPropagation();
          }
        } else if (e.code === "Digit2" || e.key === "2" || e.key === "™") {
          if (this.triggerCardAdopt(2)) {
            e.preventDefault();
            e.stopPropagation();
          }
        } else if (e.code === "Digit3" || e.key === "3" || e.key === "£") {
          if (this.triggerCardAdopt(3)) {
            e.preventDefault();
            e.stopPropagation();
          }
        } else if (e.code === "Digit4" || e.key === "4" || e.key === "¢") {
          if (this.triggerCardAdopt(4)) {
            e.preventDefault();
            e.stopPropagation();
          }
        }
      }
    });

    // Initialize Selection Popover for Instant Word/Phrase Lookup & Targeted Proofread/Polish
    this.selectionPopover = new SelectionPopover({
      app: this.app,
      llm: this.llm,
      isEnabled: () => this.settings.enableSelectionLookup ?? true,
      onPolish: (text, range) => this.handlePolishSentence(text, range),
    });

    // Global mouseup/touchend for selection lookup across suggestion cards, reading view, ghost text, and locked screens
    const handleSelectionFromDOM = () => {
      window.setTimeout(() => {
        const sel = window.getSelection();
        if (!sel || sel.isCollapsed) return;

        // Editor selections are handled with exact CodeMirror offsets by handleEditorUpdate (avoid overwriting range!)
        const anchorNode = sel.anchorNode;
        const anchorEl = anchorNode instanceof HTMLElement ? anchorNode : anchorNode?.parentElement;
        if (anchorEl && anchorEl.closest(".cm-editor")) {
          return;
        }

        const rawText = sel.toString().trim();
        const text = rawText.replace(/^[^a-zA-Z0-9\u4e00-\u9fa5]+|[^a-zA-Z0-9\u4e00-\u9fa5]+$/g, "");
        if (text.length > 0 && text.length <= 350) {
          try {
            const range = sel.getRangeAt(0);
            const rect = range.getBoundingClientRect();
            this.selectionPopover?.handleSelection(text, rect);
          } catch {}
        }
      }, 40);
    };

    this.registerDomEvent(window, "mouseup", handleSelectionFromDOM);
    this.registerDomEvent(window, "touchend", handleSelectionFromDOM);

    // Ribbon Icon on Left Sidebar (One-click toggle Copilot for current note, configurable in settings)
    this.updateRibbonIcon();

    // Register Commands
    this.addCommand({
      id: "toggle-copilot-current-note",
      name: "在當前筆記開啟／關閉 Copilot (開關指令優先，絕不自動重開)",
      callback: () => this.toggleCopilotInCurrentNote(),
    });

    this.addCommand({
      id: "toggle-copilot-globally",
      name: "全域開啟／關閉 Copilot 面板 (開關指令優先，絕不自動重開)",
      callback: () => this.toggleCopilotGlobally(),
    });

    this.addCommand({
      id: "open-today-diary",
      name: "開啟今日日記",
      callback: () => openTodayDiary(this.app, this),
    });

    this.addCommand({
      id: "polish-sentence",
      name: "潤飾當前/前一句表達 (F3)",
      callback: () => this.handlePolishSentence(),
    });

    this.addCommand({
      id: "toggle-fold-cards",
      name: "展開／關閉建議字卡 (F6)",
      callback: () => this.cardPanel?.toggleFoldCards(),
    });

    this.addCommand({
      id: "inquiry-guided-prompt",
      name: "提問引導：產生是非與開放式問句 (F5)",
      callback: () => this.handleInquiryPrompt(),
    });

    this.addCommand({
      id: "open-study-topic-picker",
      name: "從今日精讀主題開始寫日記",
      callback: () => this.openStudyTopicPicker(),
    });

    this.addCommand({
      id: "tidy-up-today-diary",
      name: "整理今日日記",
      checkCallback: (checking: boolean) => {
        const activeView = this.app.workspace.getActiveViewOfType(MarkdownView);
        if (activeView && activeView.file) {
          if (this.isEligibleNote(activeView.file)) {
            if (!checking) {
              tidyUpTodayDiary(this.app, this);
            }
            return true;
          }
        }
        return false;
      },
    });

    this.addCommand({
      id: "full-text-shadowing",
      name: "全篇沉浸影子跟讀 (Full-Text Shadowing)",
      callback: () => this.handleFullTextShadowing(),
    });

    this.addCommand({
      id: "toggle-voice-stage",
      name: "切換口說對話舞台 / 筆記卡片模式",
      callback: () => {
        this.cardPanel?.toggleVoiceStage();
      },
    });

    this.addCommand({
      id: "check-for-updates",
      name: "檢查並更新 Diary Copilot (Check for Updates)",
      callback: () => this.checkForUpdates(true),
    });

    // Register Setting Tab
    this.addSettingTab(new DiaryCopilotSettingTab(this.app, this));

    // Listen to active leaf and file changes to mount/unmount CardPanel
    this.registerEvent(
      this.app.workspace.on("active-leaf-change", (leaf) => {
        if (leaf?.view && ((leaf.view as any).getViewType?.() === "markdown" || leaf.view instanceof MarkdownView)) {
          this.lastActiveMarkdownView = leaf.view as MarkdownView;
        }
        this.syncActiveView();
      })
    );

    this.registerEvent(
      this.app.workspace.on("file-open", () => {
        const view = this.app.workspace.getActiveViewOfType(MarkdownView);
        if (view) {
          this.lastActiveMarkdownView = view;
        }
        this.syncActiveView();
      })
    );

    // Initial sync
    this.app.workspace.onLayoutReady(() => {
      this.syncActiveView();
      this.checkAndGenerateDailyStyleSummary();
      this.applyAppearanceSettings();

      // Background update check on startup:
      // First attempt at 6 seconds; on mobile, retry at 20 seconds in case network needed time to wake up.
      window.setTimeout(async () => {
        const updated = await this.checkForUpdates(false);
        if (!updated && (Platform.isMobile || Platform.isAndroidApp)) {
          window.setTimeout(() => {
            this.checkForUpdates(false);
          }, 15000);
        }
      }, 6000);

      // Periodic check every 60 minutes
      this.registerInterval(
        window.setInterval(() => {
          this.checkForUpdates(false);
        }, 60 * 60 * 1000)
      );
    });
  }

  async checkForUpdates(manual: boolean = false): Promise<boolean> {
    return await checkAndApplyPluginUpdate(this.app, this.manifest, manual);
  }

  onunload() {
    this.cardPanel?.destroy();
    this.cardPanel = null;
    this.selectionPopover?.destroy();
    this.selectionPopover = null;
    this.scheduler.clear();
    document.body.removeClass("has-diary-copilot-active");
    document.body.style.removeProperty("--diary-copilot-font-size");
    document.body.style.removeProperty("--diary-copilot-panel-height");
  }

  getEffectiveFontSize(): number {
    try {
      const local = localStorage.getItem("diary-copilot-font-size");
      if (local) {
        const parsed = parseFloat(local);
        if (!isNaN(parsed) && parsed >= 10 && parsed <= 24) return parsed;
      }
    } catch {}
    return this.settings.cardFontSize || 13.5;
  }

  setEffectiveFontSize(size: number) {
    try {
      localStorage.setItem("diary-copilot-font-size", size.toString());
    } catch {}
    this.settings.cardFontSize = size;
  }

  getEffectivePanelHeight(): number {
    try {
      const local = localStorage.getItem("diary-copilot-panel-height");
      if (local) {
        const parsed = parseInt(local, 10);
        if (!isNaN(parsed) && parsed >= 80 && parsed <= 500) return parsed;
      }
    } catch {}
    return this.settings.panelMinHeight || 160;
  }

  setEffectivePanelHeight(height: number) {
    try {
      localStorage.setItem("diary-copilot-panel-height", height.toString());
    } catch {}
    this.settings.panelMinHeight = height;
  }

  getEffectiveCollapsedHeight(): number {
    try {
      const local = localStorage.getItem("diary-copilot-collapsed-height");
      if (local) {
        const parsed = parseInt(local, 10);
        if (!isNaN(parsed) && parsed >= 40 && parsed <= 140) return parsed;
      }
    } catch {}
    return this.settings.collapsedHeight || 60;
  }

  setEffectiveCollapsedHeight(height: number) {
    try {
      localStorage.setItem("diary-copilot-collapsed-height", height.toString());
    } catch {}
    this.settings.collapsedHeight = height;
  }

  applyAppearanceSettings() {
    const fontSize = this.getEffectiveFontSize();
    const panelHeight = this.getEffectivePanelHeight();
    document.body.style.setProperty("--diary-copilot-font-size", `${fontSize}px`);
    document.body.style.setProperty("--diary-copilot-panel-height", `${panelHeight}px`);
  }

  async loadPluginData() {
    const rawData = await this.loadData();
    this.data = Object.assign(
      {
        settings: DEFAULT_SETTINGS,
        adoptions: {},
        styleSummary: { summary: "", lastUpdated: "" },
        usage: {},
        usedStudyTopicIds: {},
        sectionStudyContexts: {},
      },
      rawData
    );
    this.pruneStudyData();
    this.settings = Object.assign({}, DEFAULT_SETTINGS, this.data.settings);
    if (!this.data.settings?.debounceMs || this.settings.debounceMs >= 400) {
      this.settings.debounceMs = 180;
    }
    if (!this.data.settings?.noPunctuationDebounceMs || this.settings.noPunctuationDebounceMs >= 800) {
      this.settings.noPunctuationDebounceMs = 350;
    }
  }

  async saveSettings() {
    this.data.settings = this.settings;
    this.llm.updateConfig(this.settings.geminiApiKey, this.settings.model);
    this.applyAppearanceSettings();
    await this.saveData(this.data);
  }

  async testGeminiConnection(): Promise<boolean> {
    return await this.llm.testConnection();
  }

  private isEligibleNote(file: TFile | null): boolean {
    if (!file) return false;
    const filePath = file.path;

    // 0. Globally muted has absolute priority!
    if (this.isCopilotGloballyMuted) return false;

    // 1. Manually disabled by user in this note has ABSOLUTE priority over everything!
    if (this.manuallyDisabledNotes.has(filePath)) {
      return false;
    }

    // 2. Expressions hub (Expressions.md or notes named *expression*): DEFAULT TO NEVER OPEN PANEL
    const baseNameLower = file.basename.toLowerCase();
    if (baseNameLower === "expressions" || baseNameLower.includes("expression")) {
      return this.manuallyEnabledNotes.has(filePath);
    }

    // 3. Explicitly enabled by user in this note
    if (this.manuallyEnabledNotes.has(filePath)) {
      return true;
    }

    if (this.settings.enableInAllFolders) return true;

    // 4. Configured Diary folder (default "Diary")
    const targetFolder = (this.settings.diaryFolder || "Diary")
      .replace(/[\[\]]/g, "")
      .replace(/^\/+|\/+$/g, "")
      .toLowerCase();
    const filePathLower = filePath.toLowerCase();
    return filePathLower.startsWith(targetFolder + "/");
  }

  toggleCopilotGlobally() {
    const isPanelCurrentlyOpen = !this.isCopilotGloballyMuted && this.cardPanel && !this.cardPanel.isHidden();

    if (isPanelCurrentlyOpen) {
      // User explicitly wants to CLOSE Copilot
      this.isCopilotGloballyMuted = true;
      this.rollbackShadowBackup();
      this.cardPanel?.destroy();
      this.cardPanel = null;
      this.clearGhostText();
      this.scheduler.clear();
      this.updateRibbonIconState();
      new Notice("已全域關閉 Diary Copilot 面板（開關指令優先，絕不自動重開）");
    } else {
      // User explicitly wants to OPEN Copilot!
      this.isCopilotGloballyMuted = false;
      // Clear manual disable list so previous individual note closes don't block the global switch!
      this.manuallyDisabledNotes.clear();

      // Resolve current active file or view to guarantee eligibility
      const activeFile = this.app.workspace.getActiveFile() || this.lastActiveMarkdownView?.file || this.getActiveMarkdownView()?.file;
      if (activeFile) {
        this.manuallyEnabledNotes.add(activeFile.path);
      }

      this.syncActiveView();
      if (this.cardPanel) {
        this.cardPanel.show();
      }

      // On Mac/iOS/iPad: clicking ribbon might have microsecond async focus delay; schedule retry
      window.setTimeout(() => {
        if (!this.cardPanel || this.cardPanel.isHidden()) {
          this.syncActiveView();
          if (this.cardPanel) {
            this.cardPanel.show();
          }
        }
        this.updateRibbonIconState();
      }, 80);

      this.updateRibbonIconState();
      new Notice("已全域開啟 Diary Copilot 面板");
    }
  }

  toggleCopilotInCurrentNote() {
    const activeMarkdownView = this.getActiveMarkdownView() || this.app.workspace.getActiveViewOfType(MarkdownView) || (this.app.workspace as any).getMostRecentLeaf?.()?.view;
    if (!activeMarkdownView || !activeMarkdownView.file) {
      new Notice("請先開啟一篇筆記");
      return;
    }

    const filePath = activeMarkdownView.file.path;
    const isCurrentlyOpen = this.cardPanel && !this.cardPanel.isHidden();

    if (isCurrentlyOpen) {
      // User explicitly WANTS TO CLOSE!
      this.rollbackShadowBackup();
      this.manuallyDisabledNotes.add(filePath);
      this.manuallyEnabledNotes.delete(filePath);
      this.cardPanel?.destroy();
      this.cardPanel = null;
      this.clearGhostText();
      this.scheduler.clear();
      this.updateRibbonIconState();
      new Notice("已關閉此筆記的 Copilot 面板（開關指令優先，絕不自動重開）");
    } else {
      // User explicitly WANTS TO OPEN!
      // If Copilot is currently globally muted, un-mute it so this explicit request takes effect!
      if (this.isCopilotGloballyMuted) {
        this.isCopilotGloballyMuted = false;
        new Notice("💡 已自動為您解除全域關閉，並在此筆記啟用 Copilot 面板");
      } else {
        new Notice("已在此筆記啟用 Copilot 面板");
      }
      this.manuallyDisabledNotes.delete(filePath);
      this.manuallyEnabledNotes.add(filePath);
      this.syncActiveView();
      if (this.cardPanel) {
        this.cardPanel.show();
      }
      this.updateRibbonIconState();
    }
  }

  getActiveMarkdownView(): MarkdownView | null {
    // 1. Direct active view of type MarkdownView
    const activeView = this.app.workspace.getActiveViewOfType(MarkdownView);
    if (activeView && activeView.file && this.isEligibleNote(activeView.file)) {
      this.activeView = activeView;
      this.lastActiveMarkdownView = activeView;
      return activeView;
    }

    // 2. Active leaf view in workspace (handles cases where focus shifted to ribbon/sidebar)
    const activeLeafView = this.app.workspace.activeLeaf?.view;
    if (activeLeafView && (activeLeafView instanceof MarkdownView || (activeLeafView as any).getViewType?.() === "markdown")) {
      const mv = activeLeafView as MarkdownView;
      if (mv.file && this.isEligibleNote(mv.file)) {
        this.activeView = mv;
        this.lastActiveMarkdownView = mv;
        return mv;
      }
    }

    // 3. Most recent leaf (official Obsidian workspace API for finding active editor)
    const recentLeaf = (this.app.workspace as any).getMostRecentLeaf?.();
    if (recentLeaf && recentLeaf.view) {
      const rView = recentLeaf.view;
      if (rView instanceof MarkdownView || (rView as any).getViewType?.() === "markdown") {
        const mv = rView as MarkdownView;
        if (mv.file && this.isEligibleNote(mv.file)) {
          this.activeView = mv;
          this.lastActiveMarkdownView = mv;
          return mv;
        }
      }
    }

    // 4. Cached activeView or lastActiveMarkdownView whose DOM is still connected
    const cachedView = this.activeView || this.lastActiveMarkdownView;
    if (cachedView && cachedView.file && this.isEligibleNote(cachedView.file)) {
      if ((cachedView as any).containerEl?.isConnected !== false) {
        this.activeView = cachedView;
        return cachedView;
      }
    }

    // 5. Active file matching leaf
    const activeFile = this.app.workspace.getActiveFile();
    if (activeFile && this.isEligibleNote(activeFile)) {
      const leaves = this.app.workspace.getLeavesOfType("markdown");
      for (const leaf of leaves) {
        const mv = leaf.view as MarkdownView;
        if (mv && mv.file && mv.file.path === activeFile.path) {
          this.activeView = mv;
          this.lastActiveMarkdownView = mv;
          return mv;
        }
      }
    }

    // 6. Iterate all open markdown leaves in workspace
    const leaves = this.app.workspace.getLeavesOfType("markdown");
    for (const leaf of leaves) {
      const mv = leaf.view as MarkdownView;
      if (mv && mv.file && this.isEligibleNote(mv.file)) {
        if ((mv as any).containerEl?.isConnected !== false) {
          this.activeView = mv;
          this.lastActiveMarkdownView = mv;
          return mv;
        }
      }
    }
    return null;
  }

  syncActiveView() {
    const activeMarkdownView = this.getActiveMarkdownView();

    if (activeMarkdownView && this.isEligibleNote(activeMarkdownView.file)) {
      if (activeMarkdownView.editor) {
        const val = activeMarkdownView.editor.getValue();
        if (val.includes("<span style=")) {
          const sanitized = val.replace(/<span style="[^"]*">([\s\S]*?)<\/span>/g, "$1");
          if (sanitized !== val) {
            activeMarkdownView.editor.setValue(sanitized);
          }
        }
      }

      const isNewView = this.activeView !== activeMarkdownView;
      const fileChanged = this.currentFilePath !== (activeMarkdownView.file?.path || "");

      if (isNewView || !this.cardPanel) {
        this.commitShadowState();
        this.commitReplaceState();
        this.resetInquirySession();
        this.cardPanel?.destroy();

        this.activeView = activeMarkdownView;
        this.currentFilePath = activeMarkdownView.file?.path || "";

        this.cardPanel = new CardPanel(activeMarkdownView.contentEl, {
          onAdopt: (text, kind, sourceRange, isDirectPaste, cardIdx) => this.adoptSuggestion(text, kind, sourceRange, isDirectPaste, "click", cardIdx),
          onDismiss: () => {
            this.handleDismiss();
          },
          onHeightResize: async (newHeight: number) => {
            this.setEffectivePanelHeight(newHeight);
            this.applyAppearanceSettings();
            await this.saveSettings();
          },
          getTone: () => this.settings.diaryTone,
          onToneChange: (tone) => this.handleToneChange(tone),
          onPolishRequest: () => {
            this.handlePolishSentence();
          },
          onInquiryRequest: () => {
            this.handleInquiryPrompt();
          },
          onInquiryClear: () => {
            this.commitShadowState();
            this.commitReplaceState();
            this.resetInquirySession();
          },
          onInsertInquiryQuote: (questionText: string) => {
            this.insertInquiryQuoteIntoEditor(questionText);
          },
          onStudyTopicRequest: () => {
            this.openStudyTopicPicker();
          },
          hasStudyFeedConfigured: () => Boolean(normalizeStudyFeedUrl(this.settings.studyFeedUrl)),
          onClose: () => {
            this.commitShadowState();
            this.commitReplaceState();
            this.toggleCopilotInCurrentNote();
          },
          onCheckUpdate: () => {
            this.checkForUpdates(true);
          },
          onFontSizeChange: async (newSize: number) => {
            this.setEffectiveFontSize(newSize);
            this.applyAppearanceSettings();
            await this.saveSettings();
          },
          getFontSize: () => this.getEffectiveFontSize(),
          onCollapsedHeightChange: async (newHeight: number) => {
            this.setEffectiveCollapsedHeight(newHeight);
            await this.saveSettings();
          },
          getCollapsedHeight: () => this.getEffectiveCollapsedHeight(),
          onDirectPaste: () => {
            this.handleDirectPaste();
          },
          onOralStart: () => {
            // When entering Oral Studio, gracefully clear shadow typing & ghost text to prevent double-adoption race
            this.rollbackShadowBackup();
            this.scheduler.clear();
            this.clearGhostText();
          },
          onOralAdopt: (text, kind, sourceRange) => {
            this.executeOralAdoption(text, kind, sourceRange);
          },
          onFocusEditor: () => {
            if (!Platform.isMobile) {
              activeMarkdownView.editor?.focus();
            }
          },
          onDismissKeyboard: () => {
            try {
              const activeEl = document.activeElement as HTMLElement;
              if (activeEl && typeof activeEl.blur === "function") {
                activeEl.blur();
              }
              (activeMarkdownView.editor as any)?.blur?.();
              (activeMarkdownView.editor as any)?.cm?.contentDOM?.blur?.();
            } catch {}
          },
          onCardSelect: () => {
            // Option B: Clicking card body is for pure inspection/selection without deleting document text!
            // If previous shadow typing was active, restore document to original state.
            if (this.scheduler.isShadowMode()) {
              this.rollbackShadowBackup();
              this.scheduler.clear();
              this.clearGhostText();
              this.cardPanel?.setToggledState(null, null);
            }
          },
          onUnlock: () => {
            this.commitReplaceState();
            const rolledBack = this.rollbackShadowBackup();
            this.scheduler.clear();
            this.clearGhostText();
            this.cardPanel?.renderIdleState();
            this.cardPanel?.setToggledState(null, null);
            new Notice(rolledBack ? "已復原原本文字並解鎖卡片" : "已解鎖卡片", 1200);
          },
          onOralInput: (spokenText: string, targetText: string) => {
            if (this.scheduler.checkOralMatch(spokenText, targetText)) {
              globalSpeechRecognizer.stop();
              this.handleDirectPaste();
              new Notice("🎉 口說跟讀成功！已自動填入標準句子", 2500);
            }
          },
          onInsertSpokenDraft: async (spokenText: string) => {
            return await this.insertSpokenDraft(spokenText);
          },
          onAppendDiarySentence: async (
            sentence: string,
            draftInfo?: { from: number; to: number; sourceText: string; rawInserted: string },
            kind?: "continue" | "oral"
          ) => {
            await this.appendDiarySentence(sentence, draftInfo, kind);
          },
          getEditorSelection: () => {
            return this.getEditorSelection();
          },
          onLocateDocText: (text: string) => {
            return this.locateDocText(text);
          },
          onGetSentenceToPolish: () => {
            const activeView = this.getActiveMarkdownView();
            if (!activeView || !activeView.editor) return null;
            const editor = activeView.editor;
            const selectedText = editor.getSelection();
            if (selectedText && selectedText.trim().length > 0) {
              const fromPos = editor.getCursor("from");
              const toPos = editor.getCursor("to");
              return {
                text: selectedText.trim(),
                from: editor.posToOffset(fromPos),
                to: editor.posToOffset(toPos),
              };
            }
            const docText = editor.getValue();
            const cursor = editor.posToOffset(editor.getCursor());
            const target = extractSentenceToPolish(docText, cursor);
            if (target && target.sentence.trim().length > 0) {
              return {
                text: target.sentence.trim(),
                from: target.from,
                to: target.to,
              };
            }
            const lines = docText.split("\n");
            for (let i = lines.length - 1; i >= 0; i--) {
              const trimmed = lines[i].trim();
              if (trimmed.length > 0 && !trimmed.startsWith("#")) {
                const idx = docText.lastIndexOf(trimmed);
                return {
                  text: trimmed,
                  from: idx,
                  to: idx + trimmed.length,
                };
              }
            }
            return null;
          },
          onOpenTodayDiary: () => {
            openTodayDiary(this.app, this);
          },
          onTidyUpRequest: () => {
            tidyUpTodayDiary(this.app, this);
          },
          onFullTextShadowingRequest: () => {
            this.handleFullTextShadowing();
          },
          getCopilotMode: () => {
            return this.settings.copilotMode || "compact";
          },
          onModeChange: async (mode: CopilotMode) => {
            this.settings.copilotMode = mode;
            await this.saveSettings();
            if (mode === "compact") {
              this.scheduler.clear();
              this.clearGhostText();
            }
          },
          getEnglishLevel: () => {
            return this.settings.englishLevel;
          },
          onEnglishLevelChange: async (level: EnglishLevel) => {
            await this.handleEnglishLevelChange(level);
          },
          getDiaryContext: () => {
            return this.getRecentDiaryContext();
          },
          getLlmClient: () => {
            return this.llm;
          },
          onWordLookup: (word, rect) => {
            this.selectionPopover?.handleSelection(word, rect, true);
          },
        });
      } else if (fileChanged) {
        this.rollbackShadowBackup();
        this.commitReplaceState();
        this.resetInquirySession();
        this.currentFilePath = activeMarkdownView.file?.path || "";
        this.scheduler.clear();
        this.clearGhostText();
        this.cardPanel?.renderIdleState();
      }

      // Check if API key is configured
      if (!this.settings.geminiApiKey) {
        this.cardPanel?.setError("⚠️ 請先在 Diary Copilot 外掛設定中填入 Gemini API Key");
        return;
      }

      // If document already has content upon opening/switching, auto-trigger suggestions for current position
      const editor = activeMarkdownView.editor;
      if (editor) {
        const docText = editor.getValue();
        const cursor = editor.posToOffset(editor.getCursor());
        if (docText.trim().length > 0) {
          const context = extractContextFromDoc(docText, cursor);
          const filePath = activeMarkdownView.file?.path || "";
          const paragraphSummary = this.summaryManager.getParagraphSummary(filePath);
          const styleSummary = this.data.styleSummary?.summary;
          this.scheduler.handleDocChange(context, styleSummary, paragraphSummary);
        } else {
          this.cardPanel?.renderIdleState();
        }
      }
      this.updateRibbonIconState();
    } else {
      this.activeView = null;
      this.currentFilePath = "";
      this.cardPanel?.destroy();
      this.cardPanel = null;
      this.resetPolishToggleState();
      this.scheduler.clear();
      this.clearGhostText();
      this.updateRibbonIconState();
    }
  }

  handleDismiss() {
    this.commitReplaceState();
    if (this.scheduler.isShadowMode()) {
      // Trigger 3: ESC unlocks shadow-typing and immediately 0ms refetches 4 fresh cards!
      const rolledBack = this.rollbackShadowBackup();
      this.scheduler.clear();
      this.clearGhostText();
      this.cardPanel?.setToggledState(null, null);
      new Notice(rolledBack ? "已復原原本文字並解鎖卡片" : "已解鎖卡片", 1500);

      if (this.currentActiveEditorView && this.activeView && this.isEligibleNote(this.activeView.file)) {
        const docText = this.currentActiveEditorView.state.doc.toString();
        const cursor = this.currentActiveEditorView.state.selection.main.head;
        const context = extractContextFromDoc(docText, cursor);
        const filePath = this.activeView.file.path;
        const paragraphSummary = this.summaryManager.getParagraphSummary(filePath);
        const styleSummary = this.data.styleSummary?.summary;

        this.scheduler.refetch(context, styleSummary, paragraphSummary);
      }
      return;
    }

    // Normal mode: reset cards to idle state, but KEEP PANEL DOCKED in eligible notes!
    this.resetPolishToggleState();
    this.scheduler.clear();
    this.cardPanel?.renderIdleState();
    this.clearGhostText();
  }

  async handleToneChange(tone: DiaryTone) {
    this.settings.diaryTone = tone;
    await this.saveSettings();

    const option = DIARY_TONE_OPTIONS.find((t) => t.id === tone);
    new Notice(`🎭 語調切換為：${option?.label || tone}`, 2000);

    // If active note is eligible, re-fetch suggestions with new tone immediately!
    if (this.currentActiveEditorView && this.activeView && this.isEligibleNote(this.activeView.file)) {
      const docText = this.currentActiveEditorView.state.doc.toString();
      const cursor = this.currentActiveEditorView.state.selection.main.head;
      const context = extractContextFromDoc(docText, cursor);
      const filePath = this.activeView.file.path;
      const paragraphSummary = this.summaryManager.getParagraphSummary(filePath);
      const styleSummary = this.data.styleSummary?.summary;

      this.scheduler.refetch(context, styleSummary, paragraphSummary);
    }
  }

  async handleEnglishLevelChange(level: EnglishLevel) {
    this.settings.englishLevel = level;
    await this.saveSettings();

    const option = GEPT_LEVEL_OPTIONS.find((l) => l.id === level);
    const label = option ? `${option.icon} ${option.label} (${option.badge})` : level;
    new Notice(`🎯 英文難度切換為：${label}`, 2500);

    // If active note is eligible, re-fetch suggestions with new level immediately!
    if (this.currentActiveEditorView && this.activeView && this.isEligibleNote(this.activeView.file)) {
      const docText = this.currentActiveEditorView.state.doc.toString();
      const cursor = this.currentActiveEditorView.state.selection.main.head;
      const context = extractContextFromDoc(docText, cursor);
      const filePath = this.activeView.file.path;
      const paragraphSummary = this.summaryManager.getParagraphSummary(filePath);
      const styleSummary = this.data.styleSummary?.summary;

      this.scheduler.refetch(context, styleSummary, paragraphSummary);
    }
  }

  getRecentDiaryContext(): string {
    const activeView = this.getActiveMarkdownView();
    if (activeView && activeView.editor) {
      return activeView.editor.getValue().slice(-600);
    }
    return "";
  }

  getEditorSelection(): { text: string; from: number; to: number } | null {
    const activeView = this.getActiveMarkdownView();
    if (!activeView || !activeView.editor) return null;
    const editor = activeView.editor;
    const selectedText = editor.getSelection();
    if (selectedText && selectedText.trim().length > 0) {
      const fromPos = editor.getCursor("from");
      const toPos = editor.getCursor("to");
      return {
        text: selectedText.trim(),
        from: editor.posToOffset(fromPos),
        to: editor.posToOffset(toPos),
      };
    }
    return null;
  }

  locateDocText(text: string): { from: number; to: number } | null {
    const activeView = this.getActiveMarkdownView();
    if (!activeView || !activeView.editor) return null;
    const editor = activeView.editor;
    const doc = editor.getValue();
    const idx = doc.indexOf(text.trim());
    if (idx !== -1) {
      return { from: idx, to: idx + text.trim().length };
    }
    return null;
  }

  async insertSpokenDraft(spokenText: string): Promise<{ from: number; to: number; rawInserted: string }> {
    let activeView = this.getActiveMarkdownView();
    if (!activeView || !activeView.file) {
      await openTodayDiary(this.app, this);
      activeView = this.getActiveMarkdownView();
    }
    if (!activeView || !activeView.editor) {
      return { from: 0, to: 0, rawInserted: "" };
    }
    const editor = activeView.editor;

    // 1. Automatically sanitize any legacy raw HTML <span...> tags so note is clean Markdown
    let doc = editor.getValue();
    if (doc.includes("<span style=")) {
      const sanitized = doc.replace(/<span style="[^"]*">([\s\S]*?)<\/span>/g, "$1");
      if (sanitized !== doc) {
        editor.setValue(sanitized);
        doc = sanitized;
      }
    }

    const needsLeadingNewline = doc.length > 0 && !doc.endsWith("\n\n");
    const prefix = needsLeadingNewline ? (doc.endsWith("\n") ? "\n" : "\n\n") : "";

    // PURE CLEAN MARKDOWN TEXT - ZERO HTML TAGS!
    const cleanSpoken = spokenText.trim();
    const textToInsert = `${prefix}${cleanSpoken}\n`;

    const fromOffset = doc.length + prefix.length;
    const toOffset = fromOffset + cleanSpoken.length;

    const lastLine = editor.lineCount() - 1;
    const lastLineLength = editor.getLine(lastLine).length;
    editor.replaceRange(textToInsert, { line: lastLine, ch: lastLineLength });

    // Apply CodeMirror 6 inline draft mark decoration: renders as gray italic without touching document text!
    const editorView = this.getEditorView();
    if (editorView) {
      editorView.dispatch({
        effects: setDraftMarkEffect.of({ from: fromOffset, to: toOffset }),
      });
    }

    // Position cursor at the end of the newly inserted draft
    const newLastLine = editor.lineCount() - 1;
    editor.setCursor({ line: newLastLine, ch: editor.getLine(newLastLine).length });

    return {
      from: fromOffset,
      to: toOffset,
      rawInserted: cleanSpoken,
    };
  }

  async appendDiarySentence(
    sentence: string,
    draftInfo?: { from: number; to: number; sourceText: string; rawInserted: string },
    kind: "continue" | "oral" = "continue"
  ) {
    let activeView = this.getActiveMarkdownView();
    if (!activeView || !activeView.file) {
      await openTodayDiary(this.app, this);
      activeView = this.getActiveMarkdownView();
    }
    if (activeView && activeView.editor) {
      const editor = activeView.editor;
      let doc = editor.getValue();

      // Clean up legacy HTML tags if any remain
      if (doc.includes("<span style=")) {
        const sanitized = doc.replace(/<span style="[^"]*">([\s\S]*?)<\/span>/g, "$1");
        if (sanitized !== doc) {
          editor.setValue(sanitized);
          doc = sanitized;
        }
      }

      // If draftInfo is present, locate and replace the draft text in the editor
      if (draftInfo && draftInfo.rawInserted) {
        let fromOffset = draftInfo.from;
        let toOffset = draftInfo.to;

        if (doc.slice(fromOffset, toOffset) !== draftInfo.rawInserted) {
          const foundIdx = doc.lastIndexOf(draftInfo.rawInserted);
          if (foundIdx !== -1) {
            fromOffset = foundIdx;
            toOffset = foundIdx + draftInfo.rawInserted.length;
          }
        }

        if (doc.slice(fromOffset, toOffset) === draftInfo.rawInserted) {
          const fromPos = editor.offsetToPos(fromOffset);
          const toPos = editor.offsetToPos(toOffset);
          editor.replaceRange(sentence, fromPos, toPos);

          // Clear CodeMirror draft mark decoration
          const editorView = this.getEditorView();
          if (editorView) {
            editorView.dispatch({
              effects: setDraftMarkEffect.of(null),
            });
          }

          // Record adoption with the original spoken text as source for Tidy Up learning review
          this.recordAdoption(sentence, kind, draftInfo.sourceText);
          new Notice(kind === "oral" ? "🎉 跟讀達標！已替換初稿" : "⚡ 已填入並替換初稿！", 2000);
          return;
        }
      }

      // Fallback: append to the bottom of the diary
      const needsLeadingNewline = doc.length > 0 && !doc.endsWith("\n\n");
      const prefix = needsLeadingNewline ? (doc.endsWith("\n") ? "\n" : "\n\n") : "";
      const newText = `${prefix}${sentence}\n`;
      const lastLine = editor.lineCount() - 1;
      const lastLineLength = editor.getLine(lastLine).length;
      editor.replaceRange(newText, { line: lastLine, ch: lastLineLength });

      const editorView = this.getEditorView();
      if (editorView) {
        editorView.dispatch({
          effects: setDraftMarkEffect.of(null),
        });
      }

      this.recordAdoption(sentence, kind, draftInfo?.sourceText);
      new Notice("📝 已收錄至今日日記初稿", 1500);
    }
  }

  async handleFullTextShadowing() {
    let activeView = this.getActiveMarkdownView();
    if (!activeView || !activeView.file) {
      await openTodayDiary(this.app, this);
      activeView = this.getActiveMarkdownView();
    }
    if (!activeView || !activeView.file) {
      new Notice("請先開啟日記筆記");
      return;
    }
    const file = activeView.file;
    const content = await this.app.vault.read(file);

    // Try to find "## English" section (only stop at top-level template ## sections, never cut off ### subheadings!)
    const englishMatch = content.match(
      /##\s+English\s*\n([\s\S]*?)(?=\n##\s+(?:📖\s*日記正文|✍️\s*我的英文精修對照|撰寫初稿|中文原稿|中文對照|Today's expressions)\s*(?:\n|$)|$)/i
    );
    const existingEnglish = englishMatch && englishMatch[1]?.trim() ? englishMatch[1].trim() : null;

    // Strip frontmatter to extract raw draft text (preserve # headings for section-based shadowing!)
    const rawDraft = content
      .replace(/^---\n[\s\S]*?\n---\s*/, "")
      .trim();

    if (!rawDraft && !existingEnglish) {
      new Notice("目前日記尚無內容可供整理或跟讀，請先在筆記中輸入文字");
      return;
    }

    new ShadowingPrepModal(this.app, this, rawDraft, file, existingEnglish, content).open();
  }

  private handleEditorUpdate(update: ViewUpdate) {
    this.currentActiveEditorView = update.view;

    // Selection tracking & popover lookup/proofread trigger (works across notes; supports words, phrases, sentences, & paragraphs up to 2000 chars)
    if (update.selectionSet) {
      const sel = update.view.state.selection.main;
      if (!sel.empty) {
        const rawFrom = sel.from;
        const rawTo = sel.to;
        if (rawTo - rawFrom <= 2000) {
          const rawSlice = update.view.state.sliceDoc(rawFrom, rawTo);
          const selectedText = rawSlice.trim();
          if (selectedText.length > 0) {
            const leadingWs = rawSlice.length - rawSlice.trimStart().length;
            const trailingWs = rawSlice.length - rawSlice.trimEnd().length;
            const trimmedFrom = rawFrom + leadingWs;
            const trimmedTo = Math.max(trimmedFrom, rawTo - trailingWs);

            this.lastSelectedText = selectedText;
            this.lastSelectedRange = { from: trimmedFrom, to: trimmedTo };
            this.lastSelectedTime = Date.now();

            if (this.settings.enableSelectionLookup) {
              const startCoords = update.view.coordsAtPos(trimmedFrom);
              const endCoords = update.view.coordsAtPos(trimmedTo);
              if (startCoords && endCoords) {
                const rect = {
                  left: Math.min(startCoords.left, endCoords.left),
                  top: Math.min(startCoords.top, endCoords.top),
                  right: Math.max(startCoords.right, endCoords.right),
                  bottom: Math.max(startCoords.bottom, endCoords.bottom),
                };
                this.selectionPopover?.handleSelection(selectedText, rect, false, {
                  from: trimmedFrom,
                  to: trimmedTo,
                });
              }
            }
          }
        }
      }
    }

    if (update.docChanged) {
      this.selectionPopover?.hide();
    }

    if (!this.activeView || !this.isEligibleNote(this.activeView.file)) {
      return;
    }

    // Auto-commit shadow typing state the instant ghostTextField finishes (completed sentence, Enter, or cursor left anchor)
    if (this.scheduler.isShadowMode()) {
      const ghostState = update.state.field(ghostTextField, false);
      if (!ghostState || ghostState.targetText === null) {
        this.activeShadowBackup = null;
        this.scheduler.clear();
        this.cardPanel?.setToggledState(null, null);
      }
    } else if (this.activeShadowBackup) {
      // Never retain an orphaned shadow backup when shadow mode is not active
      this.activeShadowBackup = null;
    }

    // Auto-commit active replace state (方案 1 + 方案 3)
    if (this.activeReplaceState) {
      const rep = this.activeReplaceState;

      if (update.docChanged) {
        let isUserEditInsideTarget = false;
        let isNewlineInserted = false;
        let isTypingAfterTarget = false;

        const cursor = update.state.selection.main.head;
        const currentDocLength = update.state.doc.length;

        // 方案 3: 手動修改該句的防呆保護
        const currentSlice = update.state.sliceDoc(
          Math.min(rep.from, currentDocLength),
          Math.min(rep.to, currentDocLength)
        );
        if (currentSlice !== rep.cardText) {
          isUserEditInsideTarget = true;
        }

        // 方案 1: If user pressed Enter, or typed after the target
        for (const tr of update.transactions) {
          if (tr.docChanged) {
            tr.changes.iterChanges((fromA, toA, fromB, toB, inserted) => {
              if (inserted.toString().includes("\n")) {
                isNewlineInserted = true;
              }
              if (fromA >= rep.to) {
                isTypingAfterTarget = true;
              }
            });
          }
        }

        if (isUserEditInsideTarget || isNewlineInserted || (isTypingAfterTarget && cursor > rep.to + 1)) {
          this.commitReplaceState();
        }
      } else if (update.selectionSet) {
        // 方案 1: Cursor moved far away to another line / paragraph without editing
        const cursor = update.state.selection.main.head;
        const dist = Math.abs(cursor - rep.to);
        if (dist > 100) {
          this.commitReplaceState();
        }
      }
    }

    if (!update.docChanged) {
      return;
    }

    // CRITICAL: If the user is actively in an IME composition (Pinyin, Zhuyin, or mobile keyboard voice dictation streaming):
    // DO NOT interrupt, do not trigger API requests, and do not dispatch any editor changes!
    if (update.view.composing) {
      return;
    }

    // Typing exits polish mode back to prediction mode
    if (this.isPolishMode) {
      this.resetPolishToggleState();
    }

    const docText = update.state.doc.toString();
    const cursor = update.state.selection.main.head;
    const context = extractContextFromDoc(docText, cursor);

    const filePath = this.activeView.file?.path || "";
    const paragraphSummary = this.summaryManager.getParagraphSummary(filePath);
    const styleSummary = this.data.styleSummary?.summary;

    // Option 1: Zero typing passive continuation distraction.
    // Typing never triggers automatic prediction cards or ghost text.
    // Diary Copilot operates purely on active user requests (❓ Inquiry, ✨ Polish, ✨ Shadowing) and Alt+1~4 shortcuts.

    // Update paragraph summary in background if newline was inserted
    for (const tr of update.transactions) {
      if (tr.docChanged) {
        tr.changes.iterChanges((_fromA, _toA, _fromB, _toB, inserted) => {
          if (inserted.toString().includes("\n")) {
            this.summaryManager.updateParagraphSummary(filePath, docText);
          }
        });
      }
    }
  }

  private resetPolishToggleState() {
    this.isPolishMode = false;
    this.currentPolishItem = null;
    this.lastPolishScope = "sentence";
    this.lastPolishSentenceRange = null;
    this.lastPolishParagraphRange = null;
    this.lastPolishCursor = -1;
  }

  private isEnglishPolishTarget(text: string, isExplicitSelection = false): boolean {
    const asciiLetters = (text.match(/[a-zA-Z]/g) || []).length;
    const cjkChars = (text.match(/[\u4e00-\u9fff]/g) || []).length;
    if (isExplicitSelection) {
      // Allow even short English words/prepositions/articles (e.g. "a", "in", "on", "to") when explicitly highlighted!
      if (asciiLetters < 1) return false;
      if (cjkChars === 0) return true;
      return asciiLetters >= cjkChars * 4;
    }
    if (asciiLetters < 3) return false;
    if (cjkChars === 0) return true;
    return asciiLetters >= cjkChars * 4;
  }

  private detectSelectionScope(
    selectedText: string,
    docText: string,
    from: number,
    to: number
  ): "fragment" | "sentence" | "paragraph" {
    const trimmed = selectedText.trim();
    // 1. Multi-line selection -> paragraph
    if (trimmed.includes("\n")) {
      return "paragraph";
    }
    // 2. Multiple sentences inside selection (internal sentence-ending punctuation followed by more text) -> paragraph
    const withoutTrailingPunct = trimmed.replace(/[.!?。！？]+$/, "");
    if (/[.!?。！？]\s+\S/.test(withoutTrailingPunct) || /[。！？]\S/.test(withoutTrailingPunct)) {
      return "paragraph";
    }

    // 3. Check if selection is only a partial word/phrase inside a longer sentence
    const lineStart = docText.lastIndexOf("\n", Math.max(0, from - 1)) + 1;
    const nextNl = docText.indexOf("\n", to);
    const lineEnd = nextNl === -1 ? docText.length : nextNl;

    const beforeOnLine = docText.slice(lineStart, from).trimEnd();
    const afterOnLine = docText.slice(to, lineEnd).trimStart();

    const startsAtSentenceBoundary =
      beforeOnLine.length === 0 || /[.!?。！？]$/.test(beforeOnLine);
    const endsAtSentenceBoundary =
      afterOnLine.length === 0 ||
      /[.!?。！？]$/.test(trimmed) ||
      /^[.!?。！？]/.test(afterOnLine);

    if (!startsAtSentenceBoundary || !endsAtSentenceBoundary) {
      return "fragment";
    }

    // Short word/phrase without terminal punctuation is treated as a fragment
    const wordCount = trimmed.split(/\s+/).filter(Boolean).length;
    if (wordCount <= 3 && !/[.!?。！？]$/.test(trimmed)) {
      return "fragment";
    }

    return "sentence";
  }

  private buildMarkedContext(docText: string, from: number, to: number): string {
    const start = Math.max(0, from - 180);
    const end = Math.min(docText.length, to + 180);
    const before = docText.slice(start, from);
    const selected = docText.slice(from, to);
    const after = docText.slice(to, end);
    return `${before}[[${selected}]]${after}`;
  }

  async handlePolishSentence(explicitText?: string, explicitRange?: { from: number; to: number }) {
    this.commitShadowState();
    this.commitReplaceState();
    this.selectionPopover?.hide();
    const activeMarkdownView = this.getActiveMarkdownView();
    if (!activeMarkdownView || !activeMarkdownView.file) {
      new Notice("請先在筆記編輯器內操作");
      return;
    }

    // Dismiss soft keyboard on mobile only (never blur editor on desktop so F3 toggle keeps working!)
    if (Platform.isMobile) {
      forceDismissSoftKeyboard();
      this.cardPanel?.dismissSoftKeyboard();
    }
    this.cardPanel?.openCards(true);

    // If note is in another folder (e.g. 日記 or 書摘), auto-invoke Copilot for this note
    if (!this.isEligibleNote(activeMarkdownView.file)) {
      this.manuallyEnabledNotes.add(activeMarkdownView.file.path);
      this.syncActiveView();
    }

    const filePath = activeMarkdownView.file.path;
    const editor = activeMarkdownView.editor;
    const docText = editor.getValue();
    const cursor = editor.posToOffset(editor.getCursor());

    let target: SentenceToPolish | null = null;
    let polishScope: "fragment" | "sentence" | "paragraph" = "sentence";
    let isExplicitSelection = false;

    if (explicitText && explicitText.trim().length > 0) {
      isExplicitSelection = true;
      const trimmed = explicitText.trim();
      let from = cursor;
      let to = cursor + trimmed.length;
      if (
        explicitRange &&
        explicitRange.from >= 0 &&
        explicitRange.to <= docText.length &&
        explicitRange.to > explicitRange.from &&
        docText.slice(explicitRange.from, explicitRange.to).trim() === trimmed
      ) {
        from = explicitRange.from;
        to = explicitRange.to;
      } else {
        const loc = this.locateDocText(trimmed);
        if (loc) {
          from = loc.from;
          to = loc.to;
        }
      }
      polishScope = this.detectSelectionScope(trimmed, docText, from, to);
      target = {
        sentence: trimmed,
        from,
        to,
        surroundingContext: docText.slice(Math.max(0, from - 180), Math.min(docText.length, to + 180)),
      };
      this.lastPolishScope = polishScope === "paragraph" ? "paragraph" : "sentence";
      this.lastPolishSentenceRange = { from, to };
      this.lastPolishParagraphRange = null;
      this.lastPolishCursor = cursor;
      this.lastPolishFilePath = filePath;
    } else {
      // 1. Prefer user's active editor selection if available
      const rawSelectedText = editor.getSelection();
      if (rawSelectedText && rawSelectedText.trim().length > 0) {
        isExplicitSelection = true;
        const rawFrom = editor.posToOffset(editor.getCursor("from"));
        const rawTo = editor.posToOffset(editor.getCursor("to"));
        const leadingWs = rawSelectedText.length - rawSelectedText.trimStart().length;
        const trailingWs = rawSelectedText.length - rawSelectedText.trimEnd().length;
        const fromOffset = rawFrom + leadingWs;
        const toOffset = Math.max(fromOffset, rawTo - trailingWs);
        const trimmed = rawSelectedText.trim();
        polishScope = this.detectSelectionScope(trimmed, docText, fromOffset, toOffset);
        target = {
          sentence: trimmed,
          from: fromOffset,
          to: toOffset,
          surroundingContext: docText.slice(Math.max(0, fromOffset - 180), Math.min(docText.length, toOffset + 180)),
        };
        this.lastPolishScope = polishScope === "paragraph" ? "paragraph" : "sentence";
        this.lastPolishSentenceRange = { from: fromOffset, to: toOffset };
        this.lastPolishParagraphRange = null;
        this.lastPolishCursor = cursor;
        this.lastPolishFilePath = filePath;
      } else if (
        !this.isPolishMode &&
        this.lastSelectedText &&
        Date.now() - this.lastSelectedTime < 10000 &&
        this.lastSelectedRange
      ) {
        // Fallback: user selected text on mobile, but touching the panel dropped the native selection
        isExplicitSelection = true;
        const from = this.lastSelectedRange.from;
        const to = this.lastSelectedRange.to;
        const trimmed = this.lastSelectedText.trim();
        polishScope = this.detectSelectionScope(trimmed, docText, from, to);
        target = {
          sentence: trimmed,
          from,
          to,
          surroundingContext: docText.slice(Math.max(0, from - 180), Math.min(docText.length, to + 180)),
        };
        this.lastPolishScope = polishScope === "paragraph" ? "paragraph" : "sentence";
        this.lastPolishSentenceRange = { from, to };
        this.lastPolishParagraphRange = null;
        this.lastPolishCursor = cursor;
        this.lastPolishFilePath = filePath;
      } else {
        // 2. Cursor-based automatic extraction with Sentence ⇄ Paragraph Toggle
        const currentSentence = extractSentenceToPolish(docText, cursor);
        const currentParagraph = extractParagraphToPolish(docText, cursor);

        // Check if cursor is in the same location as previous polish call
        const isSameSentence =
          this.isPolishMode &&
          this.lastPolishFilePath === filePath &&
          this.lastPolishSentenceRange !== null &&
          currentSentence !== null &&
          this.lastPolishSentenceRange.from === currentSentence.from &&
          this.lastPolishSentenceRange.to === currentSentence.to;

        if (isSameSentence && currentParagraph) {
          // Toggle between sentence and paragraph
          if (this.lastPolishScope === "sentence") {
            polishScope = "paragraph";
            target = currentParagraph;
            new Notice("📄 已切換為【整段潤色】模式", 1800);
          } else {
            polishScope = "sentence";
            target = currentSentence;
            new Notice("🎯 已切換為【單句潤飾】模式", 1800);
          }
        } else {
          // New location or first trigger: default to sentence polish
          polishScope = "sentence";
          target = currentSentence;
        }

        this.lastPolishScope = polishScope;
        this.lastPolishSentenceRange = currentSentence ? { from: currentSentence.from, to: currentSentence.to } : null;
        this.lastPolishParagraphRange = currentParagraph ? { from: currentParagraph.from, to: currentParagraph.to } : null;
        this.lastPolishCursor = cursor;
        this.lastPolishFilePath = filePath;
      }
    }

    if (!target || target.sentence.length === 0) {
      new Notice("游標附近未偵測到需要潤飾的內容");
      return;
    }

    this.isPolishMode = true;
    this.isInquiryMode = false;
    this.currentInquiryItem = null;
    this.cardPanel?.clearPinnedInquiry();

    const isEnglishTarget = this.isEnglishPolishTarget(target.sentence, isExplicitSelection);
    const loadingText =
      polishScope === "fragment"
        ? (isEnglishTarget ? "🩹 正在針對選取字詞進行精準微調與替換建議..." : "✨ 正在構思選取片段的地道替換...")
        : polishScope === "paragraph"
          ? (isEnglishTarget ? "📄 正在進行原段微調與整段語流潤色..." : "📄 正在為您重塑整段語流與銜接...")
          : (isEnglishTarget ? "🩹 正在進行原句微調與 4 種地道改寫..." : "✨ 正在為您構思 4 種更地道優雅的單句表達...");
    this.cardPanel?.setLoading(loadingText);
    this.clearGhostText();

    const currentReqId = ++this.activePolishRequestId;

    try {
      const systemPrompt = buildPolishSystemPrompt(this.settings.englishLevel, this.settings.diaryTone, polishScope);
      const userPrompt = buildPolishUserPrompt({
        targetSentence: target.sentence,
        surroundingContext: target.surroundingContext,
        markedContext: polishScope === "fragment" ? this.buildMarkedContext(docText, target.from, target.to) : undefined,
        englishLevel: this.settings.englishLevel,
        tone: this.settings.diaryTone,
        scope: polishScope,
        includeProofread: isEnglishTarget,
      });

      const responseText = await this.llm.complete({
        systemPrompt,
        userPrompt,
        temperature: 0.7,
        maxOutputTokens: polishScope === "paragraph" ? (isEnglishTarget ? 1500 : 900) : (isEnglishTarget ? 700 : 400),
      });

      if (currentReqId !== this.activePolishRequestId) return;

      let cleaned = responseText.trim();
      if (cleaned.startsWith("```")) {
        cleaned = cleaned.replace(/^```(?:json)?\s*\n?/, "").replace(/\n?```$/, "");
      }

      const parsed = JSON.parse(cleaned);
      const label =
        polishScope === "fragment"
          ? "消除 (選詞)"
          : polishScope === "paragraph"
            ? "消除 (整段)"
            : "消除 (單句)";
      const proofreadText = isEnglishTarget && typeof parsed.proofread === "string" && parsed.proofread.trim().length > 0
        ? parsed.proofread.trim()
        : null;
      const proofreadNote = isEnglishTarget && typeof parsed.proofreadNote === "string" && parsed.proofreadNote.trim().length > 0
        ? parsed.proofreadNote.trim()
        : null;

      const polishItem: SuggestionItem = {
        card1: parsed.card1 || parsed.option1 || "",
        card2: parsed.card2 || parsed.option2 || "",
        card3: parsed.card3 || parsed.option3 || "",
        card4: parsed.card4 || parsed.option4 || "",
        proofreadText,
        proofreadNote,
        originalEnglishText: isEnglishTarget ? target.sentence : null,
        polishScope,
        continueText: parsed.card1 || parsed.option1 || "",
        alternativeText: parsed.card2 || parsed.option2 || "",
        translationText: parsed.card3 || parsed.option3 || "",
        translationSource: `${label}: ${target.sentence}`,
        sourceRange: { from: target.from, to: target.to },
      };

      this.currentPolishItem = polishItem;
      this.cardPanel?.updateSuggestions(polishItem, true);

      // NOTE: Do NOT automatically set ghost text in the editor!
      // The editor remains 100% clean until user explicitly clicks a card for shadow typing drill.
    } catch (e: any) {
      if (currentReqId !== this.activePolishRequestId) return;
      this.resetPolishToggleState();
      this.cardPanel?.setError("⚠️ 潤飾失敗，請檢查 API Key 或網路");
      new Notice(`潤飾失敗：${e?.message || e}`);
    }
  }

  private resetInquirySession() {
    this.isInquiryMode = false;
    this.currentInquiryItem = null;
    this.inquirySession = null;
  }

  private isChineseDominantContext(text: string): boolean {
    if (!text) return false;
    const cjkChars = (text.match(/[\u4e00-\u9fff]/g) || []).length;
    const asciiLetters = (text.match(/[a-zA-Z]/g) || []).length;
    return cjkChars >= 6 && cjkChars * 3 > asciiLetters;
  }

  private extractNewWritingDelta(prevSnapshot: string, currSnapshot: string): string {
    const prev = (prevSnapshot || "").trim();
    const curr = (currSnapshot || "").trim();
    if (!curr || curr === prev) return "";
    if (prev && curr.startsWith(prev)) {
      return curr.slice(prev.length).trim();
    }
    // Line-based diff fallback: return newly added lines not present in previous snapshot
    const prevLines = new Set(prev.split("\n").map((l) => l.trim()).filter(Boolean));
    const addedLines = curr
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l.length > 0 && !prevLines.has(l) && !l.startsWith("> 💬"));
    return addedLines.join(" ").trim();
  }

  private isCursorInsideAfterthought(doc: string, cursor: number): boolean {
    const clamped = Math.max(0, Math.min(cursor, doc.length));
    const lines = doc.slice(0, clamped).split("\n");
    for (let i = lines.length - 1; i >= 0; i--) {
      const trimmed = lines[i].trim();
      if (/^####\s+(?:✦\s*)?Afterthought\s*$/i.test(trimmed)) {
        return true;
      }
      if (/^>\s*\[!afterthought\]/i.test(trimmed)) {
        return true;
      }
      if (/^#{1,4}\s+\S/.test(trimmed) || /^([-*_])\1{2,}$/.test(trimmed)) {
        return false;
      }
    }
    return false;
  }

  private insertInquiryQuoteIntoEditor(_questionText: string) {
    this.commitShadowState();
    this.commitReplaceState();
    const activeMarkdownView = this.getActiveMarkdownView();
    if (!activeMarkdownView || !activeMarkdownView.file) return;
    const editorView = this.getEditorView();
    if (!editorView) return;

    const doc = editorView.state.doc.toString();
    const cursor = editorView.state.selection.main.head;
    const before = doc.slice(0, cursor);

    if (this.isCursorInsideAfterthought(doc, cursor)) {
      // Already inside `#### Afterthought` -> keep editing seamlessly right where cursor is (add a space if needed)
      const prevChar = cursor > 0 ? doc.charAt(cursor - 1) : "";
      if (prevChar && !/\s/.test(prevChar)) {
        editorView.dispatch({
          changes: { from: cursor, to: cursor, insert: " " },
          selection: { anchor: cursor + 1 },
          userEvent: "input",
        });
      }
      activeMarkdownView.editor?.focus();
      new Notice("✦ 已在 Afterthought 區塊內，可直接接續書寫", 1500);
      return;
    }

    // Insert clean `#### Afterthought` (nested in Outline, zero `>`, zero folding, free multi-paragraph editing!)
    const prefix =
      before.length === 0
        ? ""
        : before.endsWith("\n\n")
          ? ""
          : before.endsWith("\n")
            ? "\n"
            : "\n\n";
    const insertText = `${prefix}#### Afterthought\n`;

    editorView.dispatch({
      changes: { from: cursor, to: cursor, insert: insertText },
      selection: { anchor: cursor + insertText.length },
      userEvent: "input",
    });

    activeMarkdownView.editor?.focus();
    new Notice("✦ 已開啟 Afterthought，可直接書寫多句或多段", 1800);
  }

  getLocalDateStr(): string {
    const now = new Date();
    const y = now.getFullYear();
    const m = String(now.getMonth() + 1).padStart(2, "0");
    const d = String(now.getDate()).padStart(2, "0");
    return `${y}-${m}-${d}`;
  }

  private pruneStudyData() {
    const nowMs = Date.now();
    const used = this.data.usedStudyTopicIds || {};
    const nextUsed: Record<string, string> = {};
    for (const [id, dateStr] of Object.entries(used)) {
      const parsed = Date.parse(`${dateStr}T00:00:00`);
      if (!Number.isFinite(parsed) || nowMs - parsed <= 30 * 24 * 60 * 60 * 1000) {
        nextUsed[id] = dateStr;
      }
    }
    this.data.usedStudyTopicIds = nextUsed;

    const contexts = this.data.sectionStudyContexts || {};
    const nextContexts: Record<string, StoredSectionStudyContext> = {};
    for (const [k, ctx] of Object.entries(contexts)) {
      if (!ctx?.savedDate) continue;
      const parsed = Date.parse(`${ctx.savedDate}T00:00:00`);
      if (!Number.isFinite(parsed) || nowMs - parsed <= 7 * 24 * 60 * 60 * 1000) {
        nextContexts[k] = ctx;
      }
    }
    this.data.sectionStudyContexts = nextContexts;
  }

  private getSectionStudyContext(filePath: string, sectionHeading: string): StoredSectionStudyContext | null {
    const key = `${filePath}::${sectionHeading.trim()}`;
    return this.data.sectionStudyContexts?.[key] || null;
  }

  private async saveSectionStudyContext(
    filePath: string,
    sectionHeading: string,
    ctx: StoredSectionStudyContext
  ) {
    if (!this.data.sectionStudyContexts) this.data.sectionStudyContexts = {};
    if (!this.data.usedStudyTopicIds) this.data.usedStudyTopicIds = {};
    const key = `${filePath}::${sectionHeading.trim()}`;
    this.data.sectionStudyContexts[key] = ctx;
    if (ctx.topicId) {
      this.data.usedStudyTopicIds[ctx.topicId] = this.getLocalDateStr();
    }
    this.pruneStudyData();
    await this.saveData(this.data);
  }

  private showStarterInquiry(filePath: string, sectionKey: string) {
    const starterQuestions: InquiryItem[] = [
      {
        closedQuestion: "Did you encounter any memorable moment or unexpected challenge today?",
        closedChinese: "今天是否有遇到什麼難忘的時刻，或意想不到的挑戰？",
        openQuestion: "What was the most meaningful or memorable thing that happened to you today?",
        openChinese: "今天發生了什麼最有意義、或是最讓你印象深刻的事？",
        yes1: "Yes, something really special happened today that made my whole day.",
        yes2: "Actually, yes — I had an unexpected conversation that changed my perspective.",
        no1: "Not really, today was pretty calm and followed my usual routine.",
        no2: "No, it was just a quiet, low-key day without much drama.",
        openStyle1: "The most memorable thing was definitely catching up with an old friend.",
        openStyle2: "What struck me today was how much progress I've made on my personal goals.",
        openStyle3: "I found myself reflecting deeply on my priorities and what truly matters.",
        openStyle4: "Just taking a quiet walk this evening completely cleared my head.",
        round: 1,
      },
      {
        closedQuestion: "Did someone or something surprise you in a pleasant way today?",
        closedChinese: "今天是否有人或事物帶給你意想不到的驚喜？",
        openQuestion: "Who did you spend the most time with today, and what did you talk about?",
        openChinese: "今天你花最多時間和誰在一起，你們聊了些什麼？",
        yes1: "Yes, I got a pleasant surprise from a friend that really brightened my mood.",
        yes2: "Surprisingly, yes — things turned out much better than I had anticipated.",
        no1: "No, everything was quite predictable and straightforward today.",
        no2: "Not really, it was just another regular working day for me.",
        openStyle1: "I spent most of my time discussing work projects with my colleagues.",
        openStyle2: "I had a heartwarming dinner conversation with my family about our plans.",
        openStyle3: "I spent quality time alone, reflecting and organizing my thoughts.",
        openStyle4: "I had a great chat with a mentor that gave me fresh inspiration.",
        round: 1,
      },
    ];
    const randomStarter = starterQuestions[Math.floor(Math.random() * starterQuestions.length)];
    this.isInquiryMode = true;
    this.resetPolishToggleState();
    this.currentInquiryItem = randomStarter;
    this.inquirySession = {
      filePath,
      sectionHeading: sectionKey,
      round: 1,
      lastSectionSnapshot: "",
      lastQuestion: randomStarter.openQuestion,
      isChineseDominant: false,
      turns: [],
    };
    this.cardPanel?.setPinnedInquiry(randomStarter);
    new Notice("💭 已為您開啟今日日記問答引導！請在筆記中回答", 2500);
  }

  openStudyTopicPicker() {
    const activeMarkdownView = this.getActiveMarkdownView();
    if (!activeMarkdownView || !activeMarkdownView.file) {
      new Notice("請先在筆記編輯器內操作");
      return;
    }
    const feedUrl = normalizeStudyFeedUrl(this.settings.studyFeedUrl);
    if (!feedUrl) {
      new Notice("請先到 Diary Copilot 設定頁貼上「學習網頁連線網址」", 3500);
      return;
    }

    const filePath = activeMarkdownView.file.path;
    const modal = new StudyTopicModal(this.app, {
      feedUrl,
      usedTopicIds: this.data.usedStudyTopicIds || {},
      onPick: (result) => {
        this.applyStudyTopicPick(result, filePath);
      },
    });
    modal.open();
  }

  private compactStudyHeading(rawTitle: string): string {
    let clean = String(rawTitle || "")
      .replace(/[\r\n]+/g, " ")
      .replace(/^\[[^\]]+\]\s*/, "")
      .replace(/^(?:Episode|Ep\.?)\s*\d+\s*[:：\-—]\s*/i, "")
      .replace(/\s+/g, " ")
      .trim();
    if (!clean) return "Daily Reflection";

    // Prefer main title before subtitle separators when main part is meaningful
    const sepMatch = clean.match(/^(.+?)(?:\s*[：｜|]\s*|\s*:\s+|\s+[—–-]\s+)(.+)$/);
    if (sepMatch) {
      const mainPart = sepMatch[1].trim();
      const hasCjkMain = /[\u4e00-\u9fff]/.test(mainPart);
      if ((hasCjkMain && mainPart.length >= 6) || (!hasCjkMain && mainPart.length >= 12)) {
        clean = mainPart;
      }
    }

    // Strip trailing parenthetical notes when main part stays meaningful
    const withoutParen = clean.replace(/\s*[（(][^）)]*[）)]\s*$/, "").trim();
    if (withoutParen.length >= 6) {
      clean = withoutParen;
    }

    // Compact length cleanly by language
    const hasCjk = /[\u4e00-\u9fff]/.test(clean);
    if (hasCjk) {
      if (clean.length <= 16) return clean;
      const clauseCut = clean.slice(0, 17).search(/[，、；,]/);
      if (clauseCut >= 8) return clean.slice(0, clauseCut).trim();
      return clean.slice(0, 16).trim();
    }

    const trailingStopWords = new Set([
      "a", "an", "the", "of", "in", "on", "to", "for", "with", "and", "or", "by", "at", "from", "as", "about", "into",
    ]);
    const words = clean.split(/\s+/).filter(Boolean);
    const picked: string[] = [];
    for (const w of words) {
      const candidate = [...picked, w].join(" ");
      if (picked.length >= 5 || (picked.length >= 3 && candidate.length > 36)) break;
      picked.push(w);
    }
    while (picked.length > 2 && trailingStopWords.has(picked[picked.length - 1].toLowerCase().replace(/[^a-z]/g, ""))) {
      picked.pop();
    }
    return picked.join(" ").replace(/[,:;—–-]+$/, "").trim() || clean.slice(0, 36).trim();
  }

  private async applyStudyTopicPick(result: StudyTopicPickResult, expectedFilePath: string) {
    const activeMarkdownView = this.getActiveMarkdownView();
    if (!activeMarkdownView || !activeMarkdownView.file) return;
    const filePath = activeMarkdownView.file.path;
    if (filePath !== expectedFilePath) return;

    if (result.kind === "free") {
      const editor = activeMarkdownView.editor;
      const docText = editor.getValue();
      const cursor = editor.posToOffset(editor.getCursor());
      const inqContext = extractInquiryContext(docText, cursor);
      const sectionKey = (inqContext.sectionHeading || "__root__").trim();
      this.showStarterInquiry(filePath, sectionKey);
      return;
    }

    const todayStr = this.getLocalDateStr();
    const includeWeak = this.settings.includeWeakWordsInInquiry !== false;

    let headingTitle = "";
    let storedCtx: StoredSectionStudyContext;

    if (result.kind === "vocab") {
      const pickedWords = result.vocabWords.slice(0, 5).map((w) => w.word);
      headingTitle = pickedWords.length > 0 ? `Vocab: ${pickedWords.slice(0, 2).join(", ")}` : "Vocab Reflection";
      storedCtx = {
        topicId: `vocab:${result.todayDate || todayStr}:${pickedWords.join(",")}`,
        source: "vocab",
        sourceLabel: "待學習單字",
        title: headingTitle,
        excerpt: "",
        difficultWords: [],
        targetWeakWords: pickedWords,
        savedDate: todayStr,
      };
    } else {
      const { item, vocabWords } = result;
      const fullTitle = item.title.replace(/[\r\n]+/g, " ").trim();
      headingTitle = this.compactStudyHeading(fullTitle);
      const weakWords = includeWeak ? vocabWords.slice(0, 3).map((w) => w.word) : [];
      storedCtx = {
        topicId: item.id,
        source: item.source,
        sourceLabel: item.sourceLabel,
        title: fullTitle,
        excerpt: item.excerpt || "",
        difficultWords: item.difficultWords || [],
        targetWeakWords: weakWords,
        savedDate: todayStr,
      };
    }

    // Insert clean `## <Topic>` heading at end of document (or current empty line)
    const editor = activeMarkdownView.editor;
    const currentDoc = editor.getValue();
    const trimmedDoc = currentDoc.trimEnd();
    const insertion = trimmedDoc.length > 0 ? `\n\n## ${headingTitle}\n\n` : `## ${headingTitle}\n\n`;
    const lastLine = editor.lastLine();
    const lastLineText = editor.getLine(lastLine);
    const insertPos = { line: lastLine, ch: lastLineText.length };
    editor.replaceRange(insertion, insertPos, insertPos);
    const newLastLine = editor.lastLine();
    editor.setCursor({ line: newLastLine, ch: editor.getLine(newLastLine).length });

    await this.saveSectionStudyContext(filePath, headingTitle, storedCtx);
    await this.handleInquiryPrompt({ forcedStudyContext: storedCtx, skipEmptyTopicPicker: true });
  }

  async handleInquiryPrompt(options?: { forcedStudyContext?: StoredSectionStudyContext; skipEmptyTopicPicker?: boolean }) {
    this.commitShadowState();
    this.commitReplaceState();
    const activeMarkdownView = this.getActiveMarkdownView();
    if (!activeMarkdownView || !activeMarkdownView.file) {
      new Notice("請先在筆記編輯器內操作");
      return;
    }

    if (Platform.isMobile) {
      forceDismissSoftKeyboard();
      this.cardPanel?.dismissSoftKeyboard();
    }
    this.cardPanel?.openCards(true);

    if (!this.isEligibleNote(activeMarkdownView.file)) {
      this.manuallyEnabledNotes.add(activeMarkdownView.file.path);
      this.syncActiveView();
    }

    const filePath = activeMarkdownView.file.path;
    const editor = activeMarkdownView.editor;
    const docText = editor.getValue();
    const cursor = editor.posToOffset(editor.getCursor());

    // Scheme C + B: Extract section heading and focus sentence with bulletproof fallback
    const inqContext = extractInquiryContext(docText, cursor);
    const sectionKey = (inqContext.sectionHeading || "__root__").trim();
    const studyContext = options?.forcedStudyContext || this.getSectionStudyContext(filePath, sectionKey);

    if (!inqContext.focusSentence && !inqContext.surroundingContext && !studyContext) {
      // 按「提問／追問」一律直接進入自由日記提問，不自動連到 GEPT；
      // 需要用 GEPT / Daily Edition 出題時，由使用者主動點擊「📚 主題」按鈕觸發。
      this.showStarterInquiry(filePath, sectionKey);
      return;
    }

    // Section-bound multi-turn dialogue state:
    // Same file + same # heading -> advance to next round (R2, R3...); different # heading or new session -> reset to R1!
    const currentSnapshot = inqContext.surroundingContext || inqContext.focusSentence || studyContext?.title || "";
    const isContinuingSameSection =
      !!this.inquirySession &&
      this.inquirySession.filePath === filePath &&
      this.inquirySession.sectionHeading === sectionKey;

    let nextRound = 1;
    let previousTurns: Array<{ round: number; question: string; userReply?: string }> = [];

    if (isContinuingSameSection && this.inquirySession) {
      const prevQuestion =
        this.cardPanel?.getActiveInquiryQuestion() ||
        this.inquirySession.lastQuestion ||
        this.currentInquiryItem?.openQuestion ||
        "";
      const userDelta = this.extractNewWritingDelta(this.inquirySession.lastSectionSnapshot, currentSnapshot);
      const updatedTurns = [...this.inquirySession.turns];
      if (prevQuestion) {
        updatedTurns.push({
          round: this.inquirySession.round,
          question: prevQuestion,
          userReply: userDelta || inqContext.focusSentence,
        });
      }
      // Keep the most recent 4 rounds to stay crisp and focused
      previousTurns = updatedTurns.slice(-4);
      nextRound = this.inquirySession.round + 1;
    } else {
      // New section or fresh inquiry -> reset session cleanly
      this.inquirySession = null;
      nextRound = 1;
      previousTurns = [];
    }

    const isChineseDominant = !studyContext && this.isChineseDominantContext(currentSnapshot);

    this.isInquiryMode = true;
    this.resetPolishToggleState();
    this.cardPanel?.setLoading(
      nextRound > 1
        ? `💬 正在根據您的回應構思第 ${nextRound} 輪追問...`
        : studyContext
          ? `📚 正在依據「${studyContext.sourceLabel}」主題構思日記提問...`
          : isChineseDominant
            ? "💬 正在閱讀您的中文反思並構思英文對談追問..."
            : "❓ 正在根據日記內容構思是非與開放式引導問句..."
    );
    this.clearGhostText();

    try {
      const systemPrompt = buildInquirySystemPrompt(this.settings.englishLevel, this.settings.diaryTone);
      const userPrompt = buildInquiryUserPrompt({
        surroundingContext: inqContext.surroundingContext || (studyContext ? `## ${studyContext.title}` : ""),
        currentSentence: inqContext.focusSentence || studyContext?.title || "",
        sectionHeading: inqContext.sectionHeading || studyContext?.title,
        englishLevel: this.settings.englishLevel,
        tone: this.settings.diaryTone,
        round: nextRound,
        previousTurns,
        isChineseDominant,
        studyContext,
      });

      const responseText = await this.llm.complete({
        systemPrompt,
        userPrompt,
        temperature: 0.7,
        maxOutputTokens: 2048,
      });

      const parsed = parseInquiryResponse(responseText);
      if (!parsed || (!parsed.closedQuestion && !parsed.openQuestion)) {
        throw new Error("無法解析問句內容");
      }

      parsed.round = nextRound;
      this.currentInquiryItem = parsed;
      this.inquirySession = {
        filePath,
        sectionHeading: sectionKey,
        round: nextRound,
        lastSectionSnapshot: currentSnapshot,
        lastQuestion: parsed.openQuestion || parsed.closedQuestion,
        isChineseDominant,
        turns: previousTurns,
      };
      this.cardPanel?.setPinnedInquiry(parsed);
      // NOTE: NEVER auto-display ghost text in editor! Keep editor 100% clean.
    } catch (e: any) {
      this.isInquiryMode = false;
      this.currentInquiryItem = null;
      this.cardPanel?.setError("⚠️ 提問生成失敗，請檢查 API Key 或網路");
      new Notice(`提問生成失敗：${e?.message || e}`);
    }
  }

  getEditorView(): EditorView | null {
    const activeMarkdownView = this.getActiveMarkdownView();
    if (!activeMarkdownView || !activeMarkdownView.editor) return this.currentActiveEditorView || null;
    // @ts-ignore
    const cm = (activeMarkdownView.editor as any).cm as EditorView;
    if (cm) {
      this.currentActiveEditorView = cm;
      return cm;
    }
    return this.currentActiveEditorView || null;
  }

  private setGhostText(text: string | null, anchorPos?: number) {
    const editorView = this.getEditorView();
    if (!editorView) return;
    if (!text) {
      this.clearGhostText();
      return;
    }
    const pos = anchorPos ?? editorView.state.selection.main.head;
    editorView.dispatch({
      effects: setGhostTextEffect.of({ targetText: text, anchorPos: pos }),
    });
  }

  private clearGhostText() {
    const editorView = this.getEditorView();
    if (!editorView) return;
    editorView.dispatch({
      effects: setGhostTextEffect.of(null),
    });
  }

  private rollbackShadowBackup(): boolean {
    if (!this.activeShadowBackup) return false;
    const backup = this.activeShadowBackup;
    this.activeShadowBackup = null;

    const editorView = this.getEditorView();
    if (!editorView) return false;

    // Safety check: ensure we are in the same file
    if (this.currentFilePath && backup.filePath && this.currentFilePath !== backup.filePath) {
      return false;
    }

    try {
      const docLength = editorView.state.doc.length;
      const from = Math.max(0, Math.min(backup.from, docLength));
      const currentCursor = editorView.state.selection.main.head;
      const to = Math.max(from, Math.min(currentCursor, docLength));

      editorView.dispatch({
        changes: { from, to, insert: backup.originalText },
        selection: { anchor: from + backup.originalText.length },
        userEvent: "undo",
      });
      return true;
    } catch (e) {
      console.warn("[Diary Copilot] Failed to rollback shadow backup:", e);
      return false;
    }
  }

  private commitShadowState() {
    this.activeShadowBackup = null;
    if (this.scheduler.isShadowMode()) {
      this.scheduler.clear();
    }
    this.clearGhostText();
    this.cardPanel?.setToggledState(null, null);
  }

  private commitReplaceState() {
    if (!this.activeReplaceState) return;
    this.activeReplaceState = null;
    this.cardPanel?.setToggledState(null, null);
  }

  private rollbackReplaceState(): boolean {
    if (!this.activeReplaceState) return false;
    const rep = this.activeReplaceState;
    this.activeReplaceState = null;
    this.cardPanel?.setToggledState(null, null);

    const editorView = this.getEditorView();
    if (!editorView) return false;

    if (this.currentFilePath && rep.filePath && this.currentFilePath !== rep.filePath) {
      return false;
    }

    try {
      const docLength = editorView.state.doc.length;
      const from = Math.max(0, Math.min(rep.from, docLength));
      const to = Math.max(from, Math.min(rep.to, docLength));

      editorView.dispatch({
        changes: { from, to, insert: rep.originalText },
        selection: { anchor: from + rep.originalText.length },
        userEvent: "undo",
      });
      return true;
    } catch (e) {
      console.warn("[Diary Copilot] Failed to rollback replace state:", e);
      return false;
    }
  }

  triggerCardAdopt(cardNumber: 1 | 2 | 3 | 4): boolean {
    this.cardPanel?.setProofreadView(false);
    const card = this.cardPanel?.getCardAt(cardNumber - 1);
    if (card && card.text) {
      const item = this.isPolishMode
        ? this.currentPolishItem
        : (this.cardPanel?.getCurrentItem() || this.scheduler.getCurrentSuggestion());
      this.adoptSuggestion(card.adoptText || card.text, card.kind, item?.sourceRange, false, "keyboard", cardNumber - 1);
      return true;
    }

    const item = this.isPolishMode
      ? this.currentPolishItem
      : (this.cardPanel?.getCurrentItem() || this.scheduler.getCurrentSuggestion());

    if (!item) return false;

    let text = "";
    if (cardNumber === 1) text = item.card1 || item.continueText || "";
    else if (cardNumber === 2) text = item.card2 || item.alternativeText || "";
    else if (cardNumber === 3) text = item.card3 || item.translationText || "";
    else if (cardNumber === 4) text = item.card4 || "";

    if (!text || text.trim().length === 0) return false;

    const kind = item.sourceRange ? "translation" : (cardNumber === 1 ? "continue" : "alternative");
    this.adoptSuggestion(text, kind, item.sourceRange, false, "keyboard", cardNumber - 1);
    return true;
  }

  resolveDualContextSnap(
    doc: string,
    cursorOffset: number,
    selectionRange?: { from: number; to: number } | null
  ): { pos: number; formattedText: (text: string) => string } {
    let target = Math.max(0, Math.min(cursorOffset, doc.length));

    // 1. Explicit selection awareness: if user recently selected text within last 10s
    if (
      selectionRange &&
      selectionRange.to > selectionRange.from &&
      Date.now() - this.lastSelectedTime < 10000 &&
      selectionRange.to <= doc.length
    ) {
      target = selectionRange.to;
    } else {
      // 2. Semantic sentence boundary snap (Anti-fragment)
      if (target < doc.length) {
        const nextNewline = doc.indexOf("\n", target);
        const lineEnd = nextNewline === -1 ? doc.length : nextNewline;
        const lineSlice = doc.slice(target, lineEnd);

        // Look forward within the current line for sentence punctuation: . ! ? 。 ！ ？
        const punctMatch = lineSlice.match(/[.!?。！？]/);
        if (punctMatch && punctMatch.index !== undefined) {
          // Snap right after the sentence punctuation
          target = target + punctMatch.index + 1;
        } else {
          // If no punctuation on this line, check if cursor is inside a word
          const isPrevWord = target > 0 && /\w/.test(doc.charAt(target - 1));
          const isNextWord = target < doc.length && /\w/.test(doc.charAt(target));
          if (isPrevWord && isNextWord) {
            // Cursor is inside a word: snap forward to the end of this word
            const wordEndMatch = lineSlice.match(/^\w+/);
            if (wordEndMatch) {
              target = target + wordEndMatch[0].length;
            }
          }
        }
      }
    }

    // 3. Anti-Glue Guard (Double-sided whitespace & punctuation check)
    return {
      pos: target,
      formattedText: (text: string) => {
        const clean = text.trim();
        if (!clean) return "";

        const prevChar = target > 0 ? doc.charAt(target - 1) : "";
        const nextChar = target < doc.length ? doc.charAt(target) : "";

        // Needs leading space if preceding character is not whitespace and not a newline
        const needsLeadingSpace = prevChar.length > 0 && !/\s/.test(prevChar);

        // Needs trailing space if following character is not whitespace, not newline, and not punctuation
        const needsTrailingSpace =
          nextChar.length > 0 && !/\s/.test(nextChar) && !/[.!?,:;。！？，：；]/.test(nextChar);

        const prefix = needsLeadingSpace ? " " : "";
        const suffix = needsTrailingSpace ? " " : "";
        return `${prefix}${clean}${suffix}`;
      },
    };
  }

  adoptSuggestion(
    text: string,
    kind: "continue" | "alternative" | "translation",
    sourceRange?: { from: number; to: number },
    isDirectPaste = false,
    sourceChannel: "click" | "oral" | "keyboard" = "click",
    cardIdx?: number
  ) {
    const activeMarkdownView = this.getActiveMarkdownView();
    if (!activeMarkdownView || !activeMarkdownView.file) return;
    this.activeView = activeMarkdownView;

    const editorView = this.getEditorView();
    if (!editorView) return;

    let cleanText = text.trim();
    if (!cleanText) return;
    if (this.cardPanel?.hasPinnedInquiry()) {
      cleanText = capitalizeSentenceStart(cleanText);
    }

    // Safety guard: never allow an orphaned shadow backup to wipe already-committed text (e.g., Afterthought R1)
    if (this.activeShadowBackup && !this.scheduler.isShadowMode()) {
      this.activeShadowBackup = null;
    }

    const shouldDirectPaste = isDirectPaste;

    // 1. Check Toggle OFF for [⚡ 替換] -> [↩️ 復原]: User clicked the SAME card's replace button again!
    if (shouldDirectPaste && cardIdx !== undefined && this.activeReplaceState && this.activeReplaceState.cardIdx === cardIdx) {
      const rep = this.activeReplaceState;
      this.activeReplaceState = null;
      this.cardPanel?.setToggledState(null, null);

      const docLength = editorView.state.doc.length;
      const from = Math.max(0, Math.min(rep.from, docLength));
      const to = Math.max(from, Math.min(rep.to, docLength));

      editorView.dispatch({
        changes: { from, to, insert: rep.originalText },
        selection: { anchor: from + rep.originalText.length },
        userEvent: "undo",
      });

      new Notice("↩️ 已復原原本文字", 1500);
      return;
    }

    // 2. Check Toggle OFF for [✍️ 跟寫] -> [↩️ 取消]: User clicked the SAME card's shadow button again!
    if (!shouldDirectPaste && cardIdx !== undefined && this.cardPanel?.getToggledState()?.cardIdx === cardIdx && this.cardPanel?.getToggledState()?.type === "shadow") {
      this.rollbackShadowBackup();
      this.scheduler.clear();
      this.clearGhostText();
      this.cardPanel?.setToggledState(null, null);
      new Notice("↩️ 已取消跟寫並復原原本文字", 1500);
      return;
    }

    // 3. If entering shadow mode, rollback any prior shadow or replace state
    if (!shouldDirectPaste) {
      if (this.activeShadowBackup) {
        this.rollbackShadowBackup();
      }
      if (this.activeReplaceState) {
        this.rollbackReplaceState();
      }
    }

    // 4. Cross-card replace switch: if already replaced by card A, and now card B replace is clicked
    if (shouldDirectPaste && cardIdx !== undefined && this.activeReplaceState && this.activeReplaceState.cardIdx !== cardIdx) {
      const rep = this.activeReplaceState;
      const docLength = editorView.state.doc.length;
      const from = Math.max(0, Math.min(rep.from, docLength));
      const to = Math.max(from, Math.min(rep.to, docLength));
      const originalText = rep.originalText;
      const afterthoughtPrefixMatch = rep.cardText.match(/^(\n*#### Afterthought\n)/);
      const switchedText = afterthoughtPrefixMatch ? `${afterthoughtPrefixMatch[1]}${cleanText}` : cleanText;

      editorView.dispatch({
        changes: { from, to, insert: switchedText },
        selection: { anchor: from + switchedText.length },
        userEvent: "input",
      });

      this.activeReplaceState = {
        cardIdx,
        cardText: switchedText,
        originalText,
        from,
        to: from + switchedText.length,
        filePath: this.currentFilePath || activeMarkdownView.file.path,
      };
      this.cardPanel?.setToggledState(cardIdx, "replace");
      this.recordAdoption(cleanText, kind, originalText);
      new Notice("⚡ 已替換為此表達（再次點擊可復原）", 1500);
      return;
    }

    // Atomic Idempotency Guard: prevent double-insertion race conditions within 2500ms
    if (shouldDirectPaste) {
      if (this.lastAdoptedText === cleanText && Date.now() - this.lastAdoptedTime < 2500) {
        console.warn("[Diary Copilot] Suppressed duplicate direct adoption within 2.5s:", cleanText);
        return;
      }
      this.lastAdoptedText = cleanText;
      this.lastAdoptedTime = Date.now();
    }

    const editor = activeMarkdownView.editor;
    const docLength = editorView.state.doc.length;
    const fullDoc = editorView.state.doc.toString();

    // Refocus editor:
    // On desktop, refocus editor (for oral adoption, slightly defer so OS dictation cleans up its session)
    // On mobile, if starting shadow typing (!shouldDirectPaste), focus editor so soft keyboard pops up for typing!
    if (!Platform.isMobile) {
      if (sourceChannel === "oral") {
        window.setTimeout(() => {
          if (!Platform.isMobile) {
            editor.focus();
          }
        }, 300);
      } else {
        editor.focus();
      }
    } else if (!shouldDirectPaste) {
      // Mobile shadow typing: ensure editor is focused so soft keyboard appears for user to type
      editor.focus();
    }

    const currentCursor = editor.posToOffset(editor.getCursor());
    let targetPos = currentCursor;
    let replacedText = "";

    // Exit inquiry mode
    this.isInquiryMode = false;
    this.currentInquiryItem = null;

    let from = -1;
    let to = -1;

    // Replacement should ONLY occur in 3 specific situations:
    // 1. In Polish Mode: replacing the specific fragment/sentence/paragraph that was polished
    if (this.isPolishMode && this.currentPolishItem) {
      const polishSource = (
        this.currentPolishItem.originalEnglishText ||
        this.currentPolishItem.translationSource?.replace(/^消除\s*\([^)]+\):\s*/, "") ||
        ""
      ).trim();
      const pRange = this.currentPolishItem.sourceRange;

      if (pRange) {
        from = Math.min(pRange.from, pRange.to);
        to = Math.max(pRange.from, pRange.to);
      }

      // If text at pRange does not match polishSource, search ONLY in a local window around pRange / cursor, NEVER from index 0!
      if (polishSource && polishSource.length > 0) {
        const expected = fullDoc.slice(Math.max(0, from), Math.min(docLength, to)).trim();
        if (expected !== polishSource) {
          const anchor = (pRange && pRange.from >= 0) ? pRange.from : currentCursor;
          const searchStart = Math.max(0, anchor - 200);
          const searchEnd = Math.min(docLength, anchor + 200);
          const localSlice = fullDoc.slice(searchStart, searchEnd);
          const localIdx = localSlice.indexOf(polishSource);
          if (localIdx !== -1) {
            from = searchStart + localIdx;
            to = from + polishSource.length;
          }
        }
      }
    }
    // 2. Translation Mode: replacing Chinese segment
    else if (kind === "translation" && sourceRange) {
      from = Math.min(sourceRange.from, sourceRange.to);
      to = Math.max(sourceRange.from, sourceRange.to);
    }
    // 3. Explicit editor selection: replacing what user highlighted
    else {
      const selected = editor.getSelection();
      if (selected && selected.trim().length > 0) {
        const fromPos = editor.getCursor("from");
        const toPos = editor.getCursor("to");
        from = editor.posToOffset(fromPos);
        to = editor.posToOffset(toPos);
      }
    }

    // Use direct paste when explicitly requested (e.g. clicking ⚡ 替換 or completing oral shadowing).
    // Otherwise (clicking [✍️ 跟寫] or pressing Alt+1~4), inject ghost text for shadow typing across all platforms!
    if (shouldDirectPaste && this.activeShadowBackup) {
      from = this.activeShadowBackup.from;
      to = Math.max(from, editorView.state.selection.main.head);
      replacedText = this.activeShadowBackup.originalText;
      this.activeShadowBackup = null;
    }

    if (from >= 0 && to >= 0) {
      from = Math.max(0, Math.min(from, docLength));
      to = Math.max(0, Math.min(to, docLength));
      if (!replacedText) {
        replacedText = editorView.state.doc.sliceString(from, to);
      }

      if (shouldDirectPaste) {
        this.activeShadowBackup = null;
        // Direct paste: replace sourceRange directly with cleanText!
        editorView.dispatch({
          changes: { from, to, insert: cleanText },
          selection: { anchor: from + cleanText.length },
          userEvent: "input",
        });
        targetPos = from + cleanText.length;
        this.resetPolishToggleState();
        this.scheduler.clear();
        this.clearGhostText();

        if (cardIdx !== undefined) {
          this.activeReplaceState = {
            cardIdx,
            cardText: cleanText,
            originalText: replacedText,
            from,
            to: from + cleanText.length,
            filePath: this.currentFilePath || activeMarkdownView.file.path,
          };
          this.cardPanel?.setToggledState(cardIdx, "replace");
          new Notice("⚡ 已替換為此表達（再次點擊可復原）", 1500);
        } else {
          this.cardPanel?.renderIdleState();
          new Notice(sourceChannel === "oral" ? "🎉 語音跟讀成功！已自動替換筆記！" : "⚡ 已成功替換！", 1500);
        }
        this.recordAdoption(cleanText, sourceChannel === "oral" ? "oral" : kind, replacedText);
        return;
      } else {
        // Desktop / Mobile shadow typing: backup and delete the original sentence
        this.activeShadowBackup = {
          from,
          originalText: replacedText,
          filePath: this.currentFilePath || activeMarkdownView.file.path,
        };
        editorView.dispatch({
          changes: { from, to, insert: "" },
          selection: { anchor: from },
          userEvent: "delete",
        });
        targetPos = from;
        this.resetPolishToggleState();
      }
    } else {
      // Scheme 3: Dual-Context Aware Snap for inserting new sentences (Continuation / Inquiry)
      const snap = this.resolveDualContextSnap(fullDoc, targetPos, this.lastSelectedRange);
      targetPos = snap.pos;

      // When adopting an English reflection following a Chinese paragraph in Inquiry Mode,
      // automatically open a clean `#### Afterthought` section (if not already inside one)!
      // Once inside `#### Afterthought`, subsequent adoptions append with a single space on the same line (user handles newlines).
      const shouldWrapAfterthought =
        !!this.cardPanel?.hasPinnedInquiry() &&
        !!this.inquirySession?.isChineseDominant &&
        !this.isCursorInsideAfterthought(fullDoc, targetPos);

      if (shouldWrapAfterthought) {
        const before = fullDoc.slice(0, targetPos);
        const leadPrefix =
          before.length === 0
            ? ""
            : before.endsWith("\n\n")
              ? ""
              : before.endsWith("\n")
                ? "\n"
                : "\n\n";
        const framePrefix = `${leadPrefix}#### Afterthought\n`;

        if (shouldDirectPaste) {
          this.activeShadowBackup = null;
          const wrappedInsert = `${framePrefix}${cleanText}`;
          editorView.dispatch({
            changes: { from: targetPos, to: targetPos, insert: wrappedInsert },
            selection: { anchor: targetPos + wrappedInsert.length },
            userEvent: "input",
          });
          this.scheduler.clear();
          this.clearGhostText();

          if (cardIdx !== undefined) {
            this.activeReplaceState = {
              cardIdx,
              cardText: wrappedInsert,
              originalText: "",
              from: targetPos,
              to: targetPos + wrappedInsert.length,
              filePath: this.currentFilePath || activeMarkdownView.file.path,
            };
            this.cardPanel?.setToggledState(cardIdx, "replace");
            new Notice("✦ 已收入 Afterthought（再次點擊可復原）", 1500);
          } else {
            this.cardPanel?.renderIdleState();
            new Notice("✦ 已收入 Afterthought！", 1500);
          }
          this.recordAdoption(cleanText, sourceChannel === "oral" ? "oral" : kind);
          return;
        }

        // Shadow typing inside new Afterthought section: insert `#### Afterthought\n`, place cursor right below, show ghost text!
        this.activeShadowBackup = {
          from: targetPos,
          originalText: "",
          filePath: this.currentFilePath || activeMarkdownView.file.path,
        };
        editorView.dispatch({
          changes: { from: targetPos, to: targetPos, insert: framePrefix },
          selection: { anchor: targetPos + framePrefix.length },
          userEvent: "input",
        });
        targetPos = targetPos + framePrefix.length;
      } else {
        const formattedInsert = snap.formattedText(cleanText);

        if (shouldDirectPaste) {
          this.activeShadowBackup = null;
          // Direct paste: insert at snapped position with anti-glue formatting!
          editorView.dispatch({
            changes: { from: targetPos, to: targetPos, insert: formattedInsert },
            selection: { anchor: targetPos + formattedInsert.length },
            userEvent: "input",
          });
          this.scheduler.clear();
          this.clearGhostText();

          if (cardIdx !== undefined) {
            this.activeReplaceState = {
              cardIdx,
              cardText: formattedInsert,
              originalText: "",
              from: targetPos,
              to: targetPos + formattedInsert.length,
              filePath: this.currentFilePath || activeMarkdownView.file.path,
            };
            this.cardPanel?.setToggledState(cardIdx, "replace");
            new Notice("⚡ 已填入筆記（再次點擊可復原）", 1500);
          } else {
            this.cardPanel?.renderIdleState();
            new Notice(sourceChannel === "oral" ? "🎉 語音跟讀成功！已自動套入筆記！" : "⚡ 已成功填入筆記！", 1500);
          }
          this.recordAdoption(cleanText, sourceChannel === "oral" ? "oral" : kind);
          return;
        }

        this.activeShadowBackup = {
          from: targetPos,
          originalText: "",
          filePath: this.currentFilePath || activeMarkdownView.file.path,
        };

        // For shadow typing: use formatted text as target
        cleanText = formattedInsert;
      }
    }

    // Set cursor to target position
    editor.setCursor(editor.offsetToPos(targetPos));

    // Start shadow typing session for this chosen text at `targetPos`
    this.scheduler.startShadowTyping(cleanText, targetPos);
    this.setGhostText(cleanText, targetPos);

    // Record adoption along with the original replaced text
    this.recordAdoption(cleanText, kind, replacedText);

    if (cardIdx !== undefined) {
      this.cardPanel?.setToggledState(cardIdx, "shadow");
      new Notice("✍️ 已消除原文字，請跟寫練習！（再次點擊可取消復原）", 2000);
    } else {
      new Notice(sourceRange ? "✍️ 已消除原文字，請跟寫練習！" : "✍️ 已套用建議，請跟寫練習！", 2000);
    }
  }

  handleDirectPaste() {
    if (!this.scheduler.isShadowMode()) return;

    const targetText = this.scheduler.getShadowTargetText();
    const anchorPos = this.scheduler.getAnchorPos();
    if (!targetText) return;

    const activeMarkdownView = this.getActiveMarkdownView();
    if (!activeMarkdownView || !activeMarkdownView.file) return;

    const editorView = this.getEditorView();
    if (!editorView) return;

    const editor = activeMarkdownView.editor;
    const currentCursor = editor.posToOffset(editor.getCursor());

    // Replace anything typed since anchorPos with the full targetText!
    editorView.dispatch({
      changes: {
        from: anchorPos,
        to: Math.max(anchorPos, currentCursor),
        insert: targetText,
      },
      selection: { anchor: anchorPos + targetText.length },
      userEvent: "input",
    });

    // Clear shadow state & restore cards
    this.activeShadowBackup = null;
    this.commitReplaceState();
    this.cardPanel?.setToggledState(null, null);
    this.scheduler.clear();
    this.clearGhostText();
    this.cardPanel?.renderIdleState();

    this.recordAdoption(targetText, "continue");
    new Notice("⚡ 已直接填入完整句子！", 1500);

    // Refetch next suggestions for continuation
    editor.focus();
    const newContext = extractContextFromDoc(editor.getValue(), anchorPos + targetText.length);
    const filePath = activeMarkdownView.file.path;
    const paragraphSummary = this.summaryManager.getParagraphSummary(filePath);
    const styleSummary = this.data.styleSummary?.summary;
    this.scheduler.handleDocChange(newContext, styleSummary, paragraphSummary);
  }

  executeOralAdoption(
    text: string,
    kind: "continue" | "alternative" | "translation",
    sourceRange?: { from: number; to: number }
  ) {
    const activeMarkdownView = this.getActiveMarkdownView();
    if (!activeMarkdownView || !activeMarkdownView.file) return;
    this.activeView = activeMarkdownView;

    // Use unified adoptSuggestion with direct paste = true and sourceChannel = "oral"
    this.adoptSuggestion(text, kind, sourceRange, true, "oral");
  }

  recordAdoption(text: string, kind: string, sourceText?: string) {
    if (!text || text.trim().length === 0) return;
    const todayDate = this.activeView?.file ? this.activeView.file.basename : new Date().toISOString().slice(0, 10);
    if (!this.data.adoptions[todayDate]) {
      this.data.adoptions[todayDate] = [];
    }
    this.data.adoptions[todayDate].push({
      text: text.trim(),
      kind: kind as any,
      source: sourceText && sourceText.trim().length > 0 ? sourceText.trim() : undefined,
      timestamp: Date.now(),
    });
    this.saveData(this.data);
  }

  private recordUsage(inTokens: number, outTokens: number) {
    const today = this.getLocalDateStr();
    if (!this.data.usage[today]) {
      this.data.usage[today] = { requests: 0, inputTokens: 0, outputTokens: 0 };
    }
    this.data.usage[today].requests += 1;
    this.data.usage[today].inputTokens += inTokens;
    this.data.usage[today].outputTokens += outTokens;
    this.saveData(this.data);
  }

  private async checkAndGenerateDailyStyleSummary() {
    const today = new Date().toISOString().slice(0, 10);
    if (this.data.styleSummary?.lastUpdated !== today && this.settings.geminiApiKey) {
      const summary = await this.summaryManager.generateStyleSummary(this.settings.diaryFolder);
      if (summary) {
        this.data.styleSummary = {
          summary,
          lastUpdated: today,
        };
        await this.saveData(this.data);
      }
    }
  }

  updateRibbonIcon() {
    const shouldShow = this.settings.showRibbonIcon ?? true;
    if (shouldShow) {
      if (!this.ribbonIconEl) {
        this.ribbonIconEl = this.addRibbonIcon("sparkles", "Diary Copilot (全域開啟／關閉)", () => {
          this.toggleCopilotGlobally();
        });
      }
      this.updateRibbonIconState();
    } else {
      if (this.ribbonIconEl) {
        this.ribbonIconEl.detach();
        this.ribbonIconEl = null;
      }
    }
  }

  private updateRibbonIconState() {
    if (!this.ribbonIconEl) return;
    const isClosed = this.isCopilotGloballyMuted || !this.cardPanel || this.cardPanel.isHidden();
    if (isClosed) {
      this.ribbonIconEl.setAttribute("aria-label", "Diary Copilot (已關閉，點擊開啟)");
      this.ribbonIconEl.style.opacity = "0.45";
    } else {
      this.ribbonIconEl.setAttribute("aria-label", "Diary Copilot (已開啟，點擊關閉)");
      this.ribbonIconEl.style.opacity = "1";
    }
  }
}
