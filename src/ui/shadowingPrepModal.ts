import { App, Modal, TFile } from "obsidian";
import type DiaryCopilotPlugin from "../main";
import { tidyUpTodayDiary, extractTidySections, TidySectionItem } from "../commands/tidyUp";
import { FullTextShadowingModal } from "./fullTextShadowingModal";
import { setupPinchZoom, PinchZoomController } from "./pinchZoom";

export class ShadowingPrepModal extends Modal {
  private plugin: DiaryCopilotPlugin;
  private rawDraftText: string;
  private file: TFile;
  private existingEnglish: string | null;
  private fullDocContent: string;
  private pinchZoomCtrl: PinchZoomController | null = null;
  private sections: TidySectionItem[] = [];
  private selectedIds = new Set<string>();

  constructor(
    app: App,
    plugin: DiaryCopilotPlugin,
    rawDraftText: string,
    file: TFile,
    existingEnglish: string | null = null,
    fullDocContent?: string
  ) {
    super(app);
    this.plugin = plugin;
    this.rawDraftText = rawDraftText;
    this.file = file;
    this.existingEnglish = existingEnglish;
    this.fullDocContent = fullDocContent || rawDraftText;
  }

  onOpen() {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("diary-copilot-shadowing-prep-modal");

    // Initialize Pinch-to-Zoom gesture on mobile / Ctrl+Wheel on desktop
    const initialFontSize = this.plugin.settings.shadowingFontSize || 15.5;
    this.pinchZoomCtrl = setupPinchZoom({
      containerEl: contentEl,
      initialSize: initialFontSize,
      minSize: 12,
      maxSize: 28,
      cssVariable: "--shadowing-prep-font-size",
      onSizeChange: async (newSize) => {
        this.plugin.settings.shadowingFontSize = newSize;
        await this.plugin.saveSettings();
      },
    });

    // Extract selectable heading sections
    const existingTitleMatch = this.fullDocContent.match(/^title:\s*["']?(.*?)["']?\s*$/m);
    const noteTitle = existingTitleMatch?.[1]?.trim() || this.file.basename;
    const parsed = extractTidySections(this.fullDocContent, this.file.basename, noteTitle);
    this.sections = parsed.sections;

    const uncompiledSections = this.sections.filter((s) => s.source === "uncompiled");
    const tidiedSections = this.sections.filter((s) => s.source === "tidied");
    const hasMixed = uncompiledSections.length > 0 && tidiedSections.length > 0;
    const showChecklist = this.sections.length >= 2;

    // Default selection: if there are newly added/uncompiled sections alongside tidied ones, pre-select only uncompiled!
    this.selectedIds.clear();
    if (hasMixed) {
      uncompiledSections.forEach((s) => this.selectedIds.add(s.id));
    } else {
      this.sections.forEach((s) => this.selectedIds.add(s.id));
    }

    contentEl.createEl("h3", { text: "✨ 整理今日日記與跟讀準備" });

    const descEl = contentEl.createDiv({ cls: "shadowing-prep-desc" });
    if (hasMixed) {
      descEl.setText("偵測到上方有尚未整理的標題章節，已自動為您勾選（未勾選的章節將完整保留不受影響）：");
    } else if (showChecklist) {
      descEl.setText("可勾選想整理的標題章節（未勾選的章節會安全保留在筆記原處，隨時可再整理）：");
    } else {
      descEl.setText(
        this.existingEnglish
          ? "您已整理過今日日記，您希望重新整理改編，還是直接開始跟讀？"
          : "今日日記尚未整理改編成完整英文文章，您希望："
      );
    }

    let tidyBtn: HTMLButtonElement;
    let rawBtn: HTMLButtonElement;
    let countLabelEl: HTMLElement | null = null;
    const checkboxMap = new Map<string, HTMLInputElement>();

    const refreshButtons = () => {
      const count = this.selectedIds.size;
      const total = this.sections.length;

      if (countLabelEl) {
        countLabelEl.setText(`📑 選擇標題章節 (${count}/${total})`);
      }

      if (showChecklist) {
        if (count === 0) {
          tidyBtn.disabled = true;
          tidyBtn.setText("請至少勾選 1 個標題章節");
        } else {
          tidyBtn.disabled = false;
          if (count < total) {
            tidyBtn.setText(`✨ 僅整理已勾選章節 (${count}/${total}) ➔ 存入表達庫並開啟跟讀`);
          } else {
            tidyBtn.setText(
              this.existingEnglish
                ? `✨ 重新整理全部章節 (${total}/${total}) ➔ 存入表達庫並開啟跟讀`
                : `✨ 整理全部章節 (${total}/${total}) ➔ 存入表達庫並開啟跟讀`
            );
          }
        }

        if (!this.existingEnglish) {
          rawBtn.disabled = count === 0;
          rawBtn.setText(
            count > 0 && count < total
              ? `📖 直接以已勾選草稿開啟跟讀 (${count}/${total})`
              : "📖 直接以現有草稿原文開啟跟讀"
          );
        }
      }
    };

    // Section Selection Checklist (shown when note has 2+ heading sections)
    if (showChecklist) {
      const box = contentEl.createDiv({ cls: "shadowing-prep-sections-box" });
      const boxHeader = box.createDiv({ cls: "shadowing-prep-sections-header" });
      countLabelEl = boxHeader.createSpan({ cls: "shadowing-prep-sections-title" });

      const quickBtns = boxHeader.createDiv({ cls: "shadowing-prep-quick-btns" });
      if (hasMixed) {
        const onlyNewBtn = quickBtns.createEl("button", {
          cls: "shadowing-prep-mini-btn",
          text: "僅未整理",
        });
        onlyNewBtn.addEventListener("click", () => {
          this.selectedIds.clear();
          uncompiledSections.forEach((s) => this.selectedIds.add(s.id));
          checkboxMap.forEach((cb, id) => (cb.checked = this.selectedIds.has(id)));
          refreshButtons();
        });
      }

      const selectAllBtn = quickBtns.createEl("button", {
        cls: "shadowing-prep-mini-btn",
        text: "全選",
      });
      selectAllBtn.addEventListener("click", () => {
        this.sections.forEach((s) => this.selectedIds.add(s.id));
        checkboxMap.forEach((cb) => (cb.checked = true));
        refreshButtons();
      });

      const clearAllBtn = quickBtns.createEl("button", {
        cls: "shadowing-prep-mini-btn",
        text: "全不選",
      });
      clearAllBtn.addEventListener("click", () => {
        this.selectedIds.clear();
        checkboxMap.forEach((cb) => (cb.checked = false));
        refreshButtons();
      });

      const listEl = box.createDiv({ cls: "shadowing-prep-sections-list" });
      for (const sec of this.sections) {
        const row = listEl.createEl("label", { cls: "shadowing-prep-section-row" });
        const cb = row.createEl("input", { type: "checkbox", cls: "shadowing-prep-section-cb" });
        cb.checked = this.selectedIds.has(sec.id);
        checkboxMap.set(sec.id, cb);

        cb.addEventListener("change", () => {
          if (cb.checked) {
            this.selectedIds.add(sec.id);
          } else {
            this.selectedIds.delete(sec.id);
          }
          refreshButtons();
        });

        row.createSpan({ cls: "shadowing-prep-section-name", text: sec.title });

        if (parsed.hasTidiedTemplate) {
          row.createSpan({
            cls: `shadowing-prep-section-badge ${sec.source === "uncompiled" ? "is-new" : "is-tidied"}`,
            text: sec.source === "uncompiled" ? "未整理" : "已整理",
          });
        }

        row.createSpan({ cls: "shadowing-prep-section-meta", text: `${sec.charCount}字` });
      }
    }

    const btnContainer = contentEl.createDiv({ cls: "shadowing-prep-btn-col" });

    // Option 1: AI Tidy Up & Shadow
    tidyBtn = btnContainer.createEl("button", {
      cls: "diary-copilot-prep-tidy-btn",
      text: this.existingEnglish
        ? "✨ 重新呼叫 AI 整理日記 ➔ 存入表達庫並開啟跟讀"
        : "✨ 整理改編成優美文章 ➔ 存入表達庫並開啟跟讀",
    });
    tidyBtn.addEventListener("click", async () => {
      if (showChecklist && this.selectedIds.size === 0) return;
      const chosenIds = showChecklist ? Array.from(this.selectedIds) : undefined;
      this.close();
      await tidyUpTodayDiary(this.app, this.plugin, chosenIds);
    });

    // Option 2: Shadow directly
    rawBtn = btnContainer.createEl("button", {
      cls: "diary-copilot-prep-raw-btn",
      text: this.existingEnglish
        ? "🎧 直接朗讀已整理的英文文章"
        : "📖 直接以現有草稿原文開啟跟讀",
    });
    rawBtn.addEventListener("click", () => {
      let targetText = this.existingEnglish || this.rawDraftText;
      if (!this.existingEnglish && showChecklist && this.selectedIds.size > 0 && this.selectedIds.size < this.sections.length) {
        targetText = this.sections
          .filter((s) => this.selectedIds.has(s.id))
          .map((s) => s.rawMarkdown)
          .join("\n\n");
      }
      this.close();
      new FullTextShadowingModal(this.app, this.plugin, targetText, this.file).open();
    });

    refreshButtons();
  }

  onClose() {
    if (this.pinchZoomCtrl) {
      this.pinchZoomCtrl.cleanup();
      this.pinchZoomCtrl = null;
    }
    const { contentEl } = this;
    contentEl.empty();
  }
}
