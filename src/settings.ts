import { runWeaknessReview } from "./commands/weaknessReview";
import { App, PluginSettingTab, Setting, Notice } from "obsidian";
import type DiaryCopilotPlugin from "./main";
import { PluginSettings, DiaryTone, EnglishLevel } from "./types";
import { fetchStudyFeed, clearStudyFeedCache } from "./services/studyFeed";

export const DEFAULT_SETTINGS: PluginSettings = {
  geminiApiKey: "",
  model: "gemini-3.5-flash-lite",
  tidyModel: "gemini-3.5-flash-lite",
  diaryFolder: "Diary",
  enableInAllFolders: true,
  englishLevel: "upper-intermediate",
  diaryTone: "casual",
  copilotMode: "compact",
  debounceMs: 180,
  noPunctuationDebounceMs: 350,
  guidanceDelaySec: 20,
  showGhostText: true,
  dailyRequestLimit: 1500,
  cardFontSize: 13.5,
  shadowingFontSize: 15.5,
  panelMinHeight: 160,
  collapsedHeight: 60,
  enableSelectionLookup: true,
  practiceWeaknesses: true,
  showRibbonIcon: true,
  studyFeedUrl: "",
  includeWeakWordsInInquiry: true,
  syncExpressions: true,
};

export const DIARY_TONE_OPTIONS: { id: DiaryTone; label: string; desc: string }[] = [
  { id: "casual", label: "日常自然 (Casual)", desc: "自然親切的日常母語口語表達" },
  { id: "reflective", label: "自我對話 (Reflective)", desc: "內省沉思、情緒覺察與個人深度思考" },
  { id: "motivational", label: "正向激勵 (Empowering)", desc: "肯定進步、感恩視角與行動力量" },
  { id: "vivid", label: "生動故事 (Vivid)", desc: "注重五感描寫與畫面感" },
  { id: "humorous", label: "幽默自嘲 (Humorous)", desc: "輕鬆自嘲與俏皮筆調" },
  { id: "social-science", label: "社科學術期刊 (Social Science)", desc: "社會科學學術期刊論文語調：精準學術術語、概念化框架、客觀分析、嚴謹論述" },
  { id: "sinology", label: "漢學學術期刊 (Sinology)", desc: "漢學學術期刊論文語調：西方漢學/中國研究學術風格，善用文獻考據、義理辨析、歷史脈絡與學術英譯" },
];

export interface GeptLevelOption {
  id: EnglishLevel;
  label: string;
  badge: string;
  desc: string;
  cefr: string;
  icon: string;
}

export const GEPT_LEVEL_OPTIONS: GeptLevelOption[] = [
  {
    id: "beginner",
    label: "GEPT 初級",
    badge: "國中程度 / A2",
    desc: "生活基礎單字（約 2,200 字），清楚易懂的簡單句與核心句型，無生僻難字",
    cefr: "A2",
    icon: "🌱",
  },
  {
    id: "intermediate",
    label: "GEPT 中級",
    badge: "高中程度 / B1",
    desc: "日常社交與生活流暢表達（約 5,000 字），實用片語與自然轉折詞，敘事流暢",
    cefr: "B1",
    icon: "🌿",
  },
  {
    id: "upper-intermediate",
    label: "GEPT 中高級",
    badge: "大學程度 / B2",
    desc: "細膩情感與深度思想（約 8,000 字），豐富地道片語、句構變化與精準修辭",
    cefr: "B2",
    icon: "🌳",
  },
  {
    id: "advanced",
    label: "GEPT 高級",
    badge: "專業流利 / C1",
    desc: "典雅精準用詞、高階修辭、哲思與學術批判筆調，母語級自然洗鍊",
    cefr: "C1",
    icon: "👑",
  },
];

export const RECOMMENDED_MODELS = [
  { id: "gemini-flash-lite-latest", label: "Gemini Flash-Lite Latest（官方永久別名，永不過期，強烈推薦）" },
  { id: "gemini-flash-latest", label: "Gemini Flash Latest（官方永久別名，最新標準 Flash，永不過期）" },
  { id: "gemini-3.5-flash-lite", label: "Gemini 3.5 Flash-Lite（指定版本號）" },
  { id: "gemini-3.8-flash", label: "Gemini 3.8 Flash（高智能指定版本號）" },
];

export class DiaryCopilotSettingTab extends PluginSettingTab {
  plugin: DiaryCopilotPlugin;

  constructor(app: App, plugin: DiaryCopilotPlugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();

    containerEl.createEl("h2", { text: "Diary Copilot 設定" });

    // Informational note
    const infoBox = containerEl.createDiv({ cls: "setting-item-description" });
    infoBox.style.marginBottom = "14px";
    infoBox.style.padding = "8px 12px";
    infoBox.style.borderRadius = "6px";
    infoBox.style.backgroundColor = "var(--background-secondary)";
    infoBox.innerHTML = `
      <b>💡 私人使用說明</b>：此 API Key 僅儲存於您目前的裝置或 Vault（<code>data.json</code>），兩位使用者可各自填入獨立申請的 Google Gemini API Key。絕不會上傳或公開。
    `;

    // Plugin Version & Auto Update Section (Highlighted Card)
    const updateCard = containerEl.createDiv({ cls: "setting-item-description" });
    updateCard.style.marginBottom = "14px";
    updateCard.style.padding = "10px 14px";
    updateCard.style.borderRadius = "8px";
    updateCard.style.border = "1px solid var(--interactive-accent)";
    updateCard.style.backgroundColor = "var(--background-secondary)";

    new Setting(updateCard)
      .setName(`外掛版本：v${this.plugin.manifest.version}（跨平台全裝置支援）`)
      .setDesc("支援本機熱重載與 Obsidian Sync 多裝置同步：點擊右側按鈕可立即偵測 Plugin 資料夾同步狀態並安全重載。")
      .addButton((btn) => {
        btn
          .setButtonText("🚀 立即檢查並更新外掛")
          .setCta()
          .onClick(async () => {
            btn.setDisabled(true);
            btn.setButtonText("正在重載...");
            await this.plugin.checkForUpdates(true);
            btn.setDisabled(false);
            btn.setButtonText("🚀 立即檢查並更新外掛");
          });
      });

    // Gemini API Key
    new Setting(containerEl)
      .setName("Gemini API Key")
      .setDesc("請至 Google AI Studio 申請個人專用 API Key")
      .addText((text) => {
        text
          .setPlaceholder("AQ.Ab8...")
          .setValue(this.plugin.settings.geminiApiKey)
          .onChange(async (value) => {
            this.plugin.settings.geminiApiKey = value.trim();
            await this.plugin.saveSettings();
          });
        text.inputEl.type = "password";
        text.inputEl.style.width = "220px";
      })
      .addButton((btn) => {
        btn.setButtonText("測試連線").onClick(async () => {
          if (!this.plugin.settings.geminiApiKey) {
            new Notice("請先輸入 Gemini API Key");
            return;
          }
          btn.setButtonText("連線中...").setDisabled(true);
          try {
            const ok = await this.plugin.testGeminiConnection();
            if (ok) {
              new Notice("✅ Gemini API 連線成功！");
            } else {
              new Notice("❌ 連線失敗，請檢查 API Key 是否正確。");
            }
          } catch (e: any) {
            new Notice(`❌ 連線錯誤: ${e?.message || e}`);
          } finally {
            btn.setButtonText("測試連線").setDisabled(false);
          }
        });
      });

    // Learning Web App Connection (GEPT / Podcast / Journal)
    new Setting(containerEl)
      .setName("學習網頁連線網址（GEPT / Podcast / Journal）")
      .setDesc("從學習網頁「設定」頁複製你的個人連線網址貼到此處，即可在空白日記按「❓ 提問」挑選今日已精讀文章或待學習單字來聊英文日記（兩帳號各自獨立）。")
      .addText((text) => {
        text
          .setPlaceholder("https://.../api/copilot/...")
          .setValue(this.plugin.settings.studyFeedUrl || "")
          .onChange(async (val) => {
            this.plugin.settings.studyFeedUrl = val.trim();
            clearStudyFeedCache();
            await this.plugin.saveSettings();
          });
      })
      .addButton((btn) => {
        btn.setButtonText("測試連線").onClick(async () => {
          const url = (this.plugin.settings.studyFeedUrl || "").trim();
          if (!url) {
            new Notice("請先貼上學習網頁連線網址");
            return;
          }
          btn.setButtonText("連線中...").setDisabled(true);
          try {
            const feed = await fetchStudyFeed(url, { forceRefresh: true });
            const todayCount = feed.items.filter((i) => i.studiedToday).length;
            new Notice(
              `✅ 已連線（${feed.accountEmail}）：今日已精讀 ${todayCount} 篇、近期共 ${feed.items.length} 篇、待學習單字 ${feed.vocabWords.length} 個`,
              4500
            );
          } catch (e: any) {
            new Notice(`❌ 連線失敗：${e?.message || e}`, 4000);
          } finally {
            btn.setButtonText("測試連線").setDisabled(false);
          }
        });
      });

    new Setting(containerEl)
      .setName("回答建議卡自然融入待學習單字")
      .setDesc("從學習網頁主題展開提問時，適度在範例回答卡裡帶入 1–2 個你的近期弱點單字，方便跟打消化。")
      .addToggle((toggle) => {
        toggle
          .setValue(this.plugin.settings.includeWeakWordsInInquiry !== false)
          .onChange(async (val) => {
            this.plugin.settings.includeWeakWordsInInquiry = val;
            await this.plugin.saveSettings();
          });
      });

    new Setting(containerEl)
      .setName("整理日記時同步表達到 Daily Edition")
      .setDesc("送出今天的新表達，並計算你自己寫出了哪些待練的字。只送單字與片語，不送日記內文；寫進日記過的滿 3 次、沒寫過的閱讀或答題滿 4 次，就移出待複習清單。")
      .addToggle((toggle) => {
        toggle
          .setValue(this.plugin.settings.syncExpressions !== false)
          .onChange(async (val) => {
            this.plugin.settings.syncExpressions = val;
            await this.plugin.saveSettings();
          });
      });

    // Copilot Operating Mode
    new Setting(containerEl)
      .setName("運作模式")
      .setDesc("⚡ 精簡模式：專注於引導問句提問、語音回答、地道潤飾與長篇跟讀（零續寫干擾）；🌟 完整模式：額外包含打字即時續寫卡片與接續鍵。")
      .addDropdown((dropdown) => {
        dropdown.addOption("compact", "⚡ 精簡模式（長篇跟讀 ＋ 引導提問 ＋ 潤飾）");
        dropdown.addOption("full", "🌟 完整模式（跟讀 ＋ 跟寫續寫卡片 ＋ 提問 ＋ 潤飾）");
        dropdown.setValue(this.plugin.settings.copilotMode || "compact");
        dropdown.onChange(async (val: "compact" | "full") => {
          this.plugin.settings.copilotMode = val;
          await this.plugin.saveSettings();
          this.plugin.cardPanel?.setCopilotMode(val);
        });
      });

    // Realtime Suggestion Model
    new Setting(containerEl)
      .setName("建議用模型")
      .setDesc("用於打字時即時猜測與建議（預設最新 Gemini 3.5 Flash-Lite）")
      .addDropdown((dropdown) => {
        for (const m of RECOMMENDED_MODELS) {
          dropdown.addOption(m.id, m.label);
        }
        dropdown.addOption("custom", "自訂模型 ID...");
        const currentModel = this.plugin.settings.model;
        const isPreset = RECOMMENDED_MODELS.some((m) => m.id === currentModel);
        dropdown.setValue(isPreset ? currentModel : "custom");

        dropdown.onChange(async (val) => {
          if (val !== "custom") {
            this.plugin.settings.model = val;
            await this.plugin.saveSettings();
            this.display();
          } else {
            this.display();
          }
        });
      });

    // Custom model input if selected or custom
    const isCustomModel = !RECOMMENDED_MODELS.some((m) => m.id === this.plugin.settings.model);
    if (isCustomModel) {
      new Setting(containerEl)
        .setName("自訂建議模型 ID")
        .setDesc("輸入 Google Gemini API 支援的 Model ID（例如 gemini-3.5-flash-lite）")
        .addText((text) => {
          text
            .setValue(this.plugin.settings.model)
            .onChange(async (val) => {
              this.plugin.settings.model = val.trim();
              await this.plugin.saveSettings();
            });
        });
    }

    // Tidy up model
    new Setting(containerEl)
      .setName("整理用模型")
      .setDesc("執行「整理今日日記」指令時使用的模型")
      .addDropdown((dropdown) => {
        for (const m of RECOMMENDED_MODELS) {
          dropdown.addOption(m.id, m.label);
        }
        dropdown.setValue(this.plugin.settings.tidyModel || "gemini-3.5-flash-lite");
        dropdown.onChange(async (val) => {
          this.plugin.settings.tidyModel = val;
          await this.plugin.saveSettings();
        });
      });

    // Diary folder
    new Setting(containerEl)
      .setName("預設日記資料夾")
      .setDesc("用於「開啟今日日記」指令建立新筆記的預設目錄（預設 Diary）")
      .addText((text) => {
        text
          .setPlaceholder("Diary")
          .setValue(this.plugin.settings.diaryFolder)
          .onChange(async (value) => {
            this.plugin.settings.diaryFolder = value.trim() || "Diary";
            await this.plugin.saveSettings();
          });
      });

    // Enable in all folders
    new Setting(containerEl)
      .setName("在所有資料夾啟用 (Enable in All Folders)")
      .setDesc("開啟後，在筆記庫內任何資料夾書寫英文時，皆會自動呼叫 Copilot 靈感卡片與跟寫功能；關閉時僅在日記資料夾自動啟用，其他筆記可透過側邊欄或指令手動呼叫。")
      .addToggle((toggle) => {
        toggle
          .setValue(this.plugin.settings.enableInAllFolders)
          .onChange(async (val) => {
            this.plugin.settings.enableInAllFolders = val;
            await this.plugin.saveSettings();
            this.plugin.syncActiveView();
          });
      });

    // English Level (GEPT)
    new Setting(containerEl)
      .setName("英文難度偏好（GEPT 全民英檢）")
      .setDesc("控制 AI 建議卡片、地道潤飾、引導提問與全篇整理跟讀的單字難度與句構複雜度")
      .addDropdown((dropdown) => {
        for (const opt of GEPT_LEVEL_OPTIONS) {
          dropdown.addOption(opt.id, `${opt.icon} ${opt.label} (${opt.badge})`);
        }
        dropdown.setValue(this.plugin.settings.englishLevel);
        dropdown.onChange(async (val) => {
          this.plugin.settings.englishLevel = val as EnglishLevel;
          await this.plugin.saveSettings();
        });
      });

    // Diary Tone
    new Setting(containerEl)
      .setName("預設寫作語調")
      .setDesc("控制 AI 建議與潤飾的行文風格（亦可直接在底部面板頂部隨時切換）")
      .addDropdown((dropdown) => {
        for (const t of DIARY_TONE_OPTIONS) {
          dropdown.addOption(t.id, t.label);
        }
        dropdown.setValue(this.plugin.settings.diaryTone || "casual");
        dropdown.onChange(async (val) => {
          this.plugin.settings.diaryTone = val as any;
          await this.plugin.saveSettings();
        });
      });

    // Ghost text toggle (Desktop)
    new Setting(containerEl)
      .setName("顯示灰色預測字 (Desktop)")
      .setDesc("在電腦版游標後方直接顯示卡 1 的預測文字（按 Tab 即可採納）")
      .addToggle((toggle) => {
        toggle
          .setValue(this.plugin.settings.showGhostText)
          .onChange(async (val) => {
            this.plugin.settings.showGhostText = val;
            await this.plugin.saveSettings();
          });
      });

    // UI Appearance Customization
    containerEl.createEl("h3", { text: "卡片文字與版面設定" });

    new Setting(containerEl)
      .setName("卡片文字大小 (Font Size)")
      .setDesc("調整底部建議卡片內的英文文字大小（本裝置獨立保存，預設 13.5px）")
      .addSlider((slider) => {
        slider
          .setLimits(11, 20, 0.5)
          .setValue(this.plugin.getEffectiveFontSize())
          .setDynamicTooltip()
          .onChange(async (val) => {
            this.plugin.setEffectiveFontSize(val);
            await this.plugin.saveSettings();
            this.plugin.applyAppearanceSettings();
          });
      });

    new Setting(containerEl)
      .setName("面板高度手動調整說明")
      .setDesc("面板高度支援直接滑鼠拖曳：在編輯日記時將滑鼠懸停於面板頂部水平手柄上，即可隨時拉高或縮小（本裝置獨立記憶）。")
      .addButton((btn) => {
        btn
          .setButtonText("重設本裝置面板高度為預設值 (160px)")
          .onClick(async () => {
            this.plugin.setEffectivePanelHeight(160);
            await this.plugin.saveSettings();
            this.plugin.applyAppearanceSettings();
            new Notice("本裝置面板高度已恢復為預設 160px");
          });
      });

    new Setting(containerEl)
      .setName("收摺後工具列高度 (Collapsed Height)")
      .setDesc("控制底部工具列在收摺或打字時的高度（本裝置獨立保存，預設 60px）")
      .addSlider((slider) => {
        slider
          .setLimits(44, 90, 2)
          .setValue(this.plugin.getEffectiveCollapsedHeight())
          .setDynamicTooltip()
          .onChange(async (val) => {
            this.plugin.setEffectiveCollapsedHeight(val);
            await this.plugin.saveSettings();
            this.plugin.cardPanel?.applyPanelHeight();
          });
      });

    new Setting(containerEl)
      .setName("在側邊工具列 (Ribbon) 顯示全域開關圖示")
      .setDesc("在 Obsidian 左側功能工具列顯示 ✨ 圖示，點擊可快速全域開啟或關閉 Copilot 面板（開關指令優先，絕不自動重開）")
      .addToggle((toggle) => {
        toggle
          .setValue(this.plugin.settings.showRibbonIcon ?? true)
          .onChange(async (val) => {
            this.plugin.settings.showRibbonIcon = val;
            await this.plugin.saveSettings();
            this.plugin.updateRibbonIcon();
          });
      });

    // Advanced Trigger Timing
    containerEl.createEl("h3", { text: "即時觸發與效能設定" });

    new Setting(containerEl)
      .setName("圈選單字/片語即時翻譯 (Selection Instant Lookup)")
      .setDesc("在筆記中圈選英文單字或短語時，自動彈出極簡詞性與中文釋義氣泡，並可一鍵開啟 Google 翻譯（預設開啟）")
      .addToggle((toggle) => {
        toggle
          .setValue(this.plugin.settings.enableSelectionLookup ?? true)
          .onChange(async (val) => {
            this.plugin.settings.enableSelectionLookup = val;
            await this.plugin.saveSettings();
          });
      });

    new Setting(containerEl)
      .setName("標點／空格停頓觸發延遲 (毫秒)")
      .setDesc("打完逗號、句號、空格後暫停多久開始向 AI 請求建議（預設極速 180ms）")
      .addSlider((slider) => {
        slider
          .setLimits(100, 1000, 20)
          .setValue(this.plugin.settings.debounceMs || 180)
          .setDynamicTooltip()
          .onChange(async (val) => {
            this.plugin.settings.debounceMs = val;
            await this.plugin.saveSettings();
          });
      });

    new Setting(containerEl)
      .setName("無標點長句觸發延遲 (毫秒)")
      .setDesc("持續書寫但未打標點時的延遲（預設極速 350ms）")
      .addSlider((slider) => {
        slider
          .setLimits(200, 1500, 50)
          .setValue(this.plugin.settings.noPunctuationDebounceMs || 350)
          .setDynamicTooltip()
          .onChange(async (val) => {
            this.plugin.settings.noPunctuationDebounceMs = val;
            await this.plugin.saveSettings();
          });
      });

    new Setting(containerEl)
      .setName("每日請求上限")
      .setDesc("防止異常循環請求的保護上限（預設 1500 次）")
      .addText((text) => {
        text
          .setValue(String(this.plugin.settings.dailyRequestLimit))
          .onChange(async (val) => {
            const num = parseInt(val, 10);
            if (!isNaN(num) && num > 0) {
              this.plugin.settings.dailyRequestLimit = num;
              await this.plugin.saveSettings();
            }
          });
      });

    containerEl.createEl("h3", { text: "弱點回顧" });
    new Setting(containerEl)
      .setName("產生弱點回顧")
      .setDesc("彙整反覆出現的錯誤和還沒自己用過的表達（Expressions.md），存到日記資料夾的 Reviews 子資料夾")
      .addButton((btn) => btn.setButtonText("產生").onClick(() => runWeaknessReview(this.app, this.plugin)));
    new Setting(containerEl)
      .setName("提問時引導練習弱點")
      .setDesc("依最近一次回顧的前三項弱點設計提問；先產生過回顧才會生效")
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.settings.practiceWeaknesses).onChange(async (val) => {
          this.plugin.settings.practiceWeaknesses = val;
          await this.plugin.saveSettings();
        })
      );

    // Today's Usage
    const todayStr = this.plugin.getLocalDateStr();
    const dayUsage = this.plugin.data.usage[todayStr] || { requests: 0, inputTokens: 0, outputTokens: 0 };
    containerEl.createEl("h3", { text: "今日使用量統計" });
    const usageBox = containerEl.createDiv({ cls: "setting-item-description" });
    usageBox.innerHTML = `
      <p>今日累計請求次數：<b>${dayUsage.requests}</b> / ${this.plugin.settings.dailyRequestLimit} 次</p>
      <p>今日 Token 用量：輸入約 <b>${dayUsage.inputTokens}</b> tokens，輸出約 <b>${dayUsage.outputTokens}</b> tokens</p>
      <p style="color: var(--text-faint); font-size: 11px;">Gemini 3.5 Flash-Lite 費率極低，個人日記每日費用幾乎趨近於零。</p>
    `;
  }
}
