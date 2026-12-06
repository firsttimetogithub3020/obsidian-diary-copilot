export type EnglishLevel = "beginner" | "intermediate" | "upper-intermediate" | "advanced";

export type DiaryTone =
  | "casual"
  | "reflective"
  | "motivational"
  | "vivid"
  | "humorous"
  | "social-science"
  | "sinology";

export type CopilotMode = "compact" | "full";

export interface PluginSettings {
  geminiApiKey: string;
  model: string;
  tidyModel: string;
  diaryFolder: string;
  enableInAllFolders: boolean;
  englishLevel: EnglishLevel;
  diaryTone: DiaryTone;
  copilotMode: CopilotMode;
  debounceMs: number;
  noPunctuationDebounceMs: number;
  guidanceDelaySec: number;
  showGhostText: boolean;
  dailyRequestLimit: number;
  cardFontSize: number;
  shadowingFontSize?: number;
  panelMinHeight: number;
  collapsedHeight?: number;
  enableSelectionLookup: boolean;
  showRibbonIcon: boolean;
}

export interface SuggestionItem {
  card1: string;
  card2: string;
  card3: string;
  card4: string;
  // Faithful minimal-edit proofread for original English sentences/paragraphs
  proofreadText?: string | null;
  proofreadNote?: string | null;
  originalEnglishText?: string | null;
  polishScope?: "fragment" | "sentence" | "paragraph";
  // Aliases for compatibility
  continueText: string;
  alternativeText: string;
  translationText?: string | null;
  translationSource?: string | null;
  sourceRange?: { from: number; to: number };
}

export interface InquiryItem {
  closedQuestion: string;
  closedChinese?: string;
  yes1: string;
  yes2: string;
  no1: string;
  no2: string;
  openQuestion: string;
  openChinese?: string;
  openStyle1: string;
  openStyle2: string;
  openStyle3: string;
  openStyle4: string;
  round?: number;
}

export interface AdoptionRecord {
  text: string;
  kind: "continue" | "alternative" | "translation";
  source?: string;
  timestamp: number;
}

export interface DayUsage {
  requests: number;
  inputTokens: number;
  outputTokens: number;
}

export interface PluginData {
  settings: PluginSettings;
  adoptions: Record<string, AdoptionRecord[]>; // Keyed by YYYY-MM-DD
  styleSummary: {
    summary: string;
    lastUpdated: string; // YYYY-MM-DD
  };
  usage: Record<string, DayUsage>; // Keyed by YYYY-MM-DD
}
