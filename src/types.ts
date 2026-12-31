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
  practiceWeaknesses: boolean;
  showRibbonIcon: boolean;
  studyFeedUrl?: string;
  includeWeakWordsInInquiry?: boolean;
  syncExpressions?: boolean;
}

export interface StudyFeedItem {
  id: string;
  source: "gept" | "podcast" | "journal" | "vocab";
  sourceLabel: string;
  title: string;
  level?: string | null;
  studiedDate: string;
  studiedAt?: string;
  studiedToday: boolean;
  excerpt: string;
  difficultWords: string[];
}

export interface StudyVocabWord {
  word: string;
  meaning: string;
  kind?: "word" | "phrase";
}

export interface StudyFeedResponse {
  accountEmail: string;
  todayDate: string;
  hasStudiedToday: boolean;
  items: StudyFeedItem[];
  vocabWords: StudyVocabWord[];
  practiceWords?: string[];
  supportsDiarySync?: boolean;
}

export interface PracticeExpression {
  word: string;
  meaning: string;
  date: string; // YYYY-MM-DD of the diary it came from
}

export interface ExpressionSyncPayload {
  diaryDate: string;
  expressions: PracticeExpression[];
  used: string[];
}

export interface StoredSectionStudyContext {
  topicId: string;
  source: "gept" | "podcast" | "journal" | "vocab";
  sourceLabel: string;
  title: string;
  excerpt: string;
  difficultWords: string[];
  targetWeakWords: string[];
  savedDate: string;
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
  usedStudyTopicIds?: Record<string, string>; // topicId -> YYYY-MM-DD
  sectionStudyContexts?: Record<string, StoredSectionStudyContext>; // `${filePath}::${sectionHeading}` -> context
  practiceWords?: string[]; // last known practice list, for matching while offline
  sentExpressions?: Record<string, string>; // lowercased expression -> YYYY-MM-DD
  pendingExpressionSync?: ExpressionSyncPayload[];
  lastExpressionBacklogDate?: string;
  weaknessFocus?: string[]; // top recurring weak points from the latest review
}
