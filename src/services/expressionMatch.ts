import type { AdoptionRecord } from "../types";

/** Pure text helpers for the expression loop. No Obsidian imports, so they can be tested alone. */

export interface HubExpression {
  phrase: string;
  meaning: string;
  date: string;
}

const MAX_PHRASE_CHARS = 60;
const MAX_PHRASE_WORDS = 7;

const POSSESSIVE = new Set(["my", "your", "his", "her", "its", "our", "their", "one's"]);
const REFLEXIVE = new Set([
  "myself", "yourself", "himself", "herself", "itself", "ourselves", "yourselves", "themselves", "oneself",
]);

const IRREGULAR: Record<string, string> = {
  am: "be", is: "be", are: "be", was: "be", were: "be", been: "be", being: "be",
  has: "have", had: "have", having: "have",
  does: "do", did: "do", done: "do",
  goes: "go", went: "go", gone: "go",
  held: "hold", kept: "keep", left: "leave", made: "make", took: "take", taken: "take",
  gave: "give", given: "give", got: "get", gotten: "get", came: "come", became: "become",
  found: "find", felt: "feel", thought: "think", brought: "bring", bought: "buy", caught: "catch",
  taught: "teach", told: "tell", said: "say", paid: "pay", laid: "lay", met: "meet", lost: "lose",
  ran: "run", began: "begin", begun: "begin", broke: "break", broken: "break", spoke: "speak",
  spoken: "speak", chose: "choose", chosen: "choose", fell: "fall", fallen: "fall", grew: "grow",
  grown: "grow", knew: "know", known: "know", drew: "draw", drawn: "draw", threw: "throw",
  thrown: "throw", wrote: "write", written: "write", rode: "ride", ridden: "ride", rose: "rise",
  risen: "rise", stood: "stand", understood: "understand", struck: "strike", stuck: "stick",
  spent: "spend", sent: "send", built: "build", dealt: "deal", meant: "mean", slept: "sleep",
  swept: "sweep", won: "win", wore: "wear", worn: "wear", tore: "tear", torn: "tear", bore: "bear",
  drove: "drive", driven: "drive", saw: "see", seen: "see", fought: "fight", sought: "seek",
  shook: "shake", shaken: "shake", sank: "sink", sunk: "sink", woke: "wake", led: "lead", fed: "feed",
};

function stem(token: string): string {
  let t = IRREGULAR[token] || token;
  const cut = (suffix: string) => {
    const base = t.slice(0, -suffix.length);
    return t.endsWith(suffix) && base.length >= 3 && /[aeiouy]/.test(base) ? base : null;
  };
  if (!t.endsWith("ss")) {
    t = cut("ing") ?? cut("ed") ?? cut("es") ?? cut("s") ?? t;
  }
  if (t.length > 3 && t.endsWith("e")) t = t.slice(0, -1);
  if (t.length > 2 && t.endsWith("y")) t = `${t.slice(0, -1)}i`;
  if (t.length > 2 && /([b-df-hj-np-tv-z])\1$/.test(t)) t = t.slice(0, -1);
  return t;
}

function tokenize(text: string): string[] {
  const clean = text.toLowerCase().replace(/[\u2018\u2019]/g, "'");
  const parts = clean.match(/[a-z0-9]+(?:'[a-z]+)?|[^a-z0-9\s'-]/g) || [];
  return parts.map((p) => {
    // Punctuation breaks a phrase, so words from two sentences never join up.
    if (!/[a-z0-9]/.test(p)) return "|";
    if (POSSESSIVE.has(p)) return "<poss>";
    if (REFLEXIVE.has(p)) return "<refl>";
    return stem(p);
  });
}

/** Match in order, allowing one extra word inside phrases of three or more ("keep my anxiety at bay"). */
function containsPhrase(haystack: string[], phrase: string[]): boolean {
  const maxExtra = phrase.length >= 3 ? 1 : 0;
  const matchFrom = (h: number, p: number, extra: number): boolean => {
    if (p === phrase.length) return true;
    if (h >= haystack.length || haystack[h] === "|") return false;
    if (haystack[h] === phrase[p] && matchFrom(h + 1, p + 1, extra)) return true;
    return p > 0 && extra > 0 && matchFrom(h + 1, p, extra - 1);
  };
  return haystack.some((_, i) => matchFrom(i, 0, maxExtra));
}

/** Which of `words` appear in `text`, allowing for tense, plurals, my/your/one's and one extra word. */
export function findWrittenWords(text: string, words: string[]): string[] {
  const haystack = tokenize(text);
  return words.filter((word) => {
    const tokens = tokenize(word);
    return tokens.length > 0 && !tokens.includes("|") && containsPhrase(haystack, tokens);
  });
}

/**
 * Keep only what the user typed: drop headings, quotes and suggestions pasted with one click.
 * A suggestion that was shadow-typed to the end also has a "shadow" record, so it stays.
 */
export function extractOwnWriting(rawText: string, adoptions: AdoptionRecord[]): string {
  let text = rawText
    .replace(/^---\n[\s\S]*?\n---\s*/, "")
    .split("\n")
    .filter((line) => !/^\s*(?:#{1,6}\s|>)/.test(line))
    .join("\n");

  const normalize = (s: string) => s.replace(/\s+/g, " ").trim();
  const typed = new Set(
    adoptions.filter((a) => (a.kind as string) === "shadow").map((a) => normalize(a.text))
  );
  text = normalize(text);
  const pasted = adoptions
    .map((a) => normalize(a.text.replace(/^\s*#{1,6}\s.*$/gm, "")))
    .filter((t) => t.length > 0 && !typed.has(t))
    .sort((a, b) => b.length - a.length);
  for (const p of pasted) {
    text = text.split(p).join(" | ");
  }
  return text;
}

/** A form short and plain enough to practise, or "" when there is none. */
export function toPracticePhrase(value: unknown): string {
  const text = String(value ?? "")
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[.,;:!?]+$/, "");
  if (!text || text.length > MAX_PHRASE_CHARS || text.split(" ").length > MAX_PHRASE_WORDS) return "";
  return /^[A-Za-z][A-Za-z0-9' -]*$/.test(text) ? text : "";
}

/** Read `- **phrase** — meaning` bullets under dated headings, newest date first. */
export function parseExpressionsHub(content: string): HubExpression[] {
  const out: HubExpression[] = [];
  let date = "";
  for (const line of content.split("\n")) {
    if (/^##\s/.test(line)) {
      date = line.match(/^##\s+(?:\[\[)?(\d{4}-\d{2}-\d{2})/)?.[1] || "";
      continue;
    }
    const m = date ? line.match(/^\s*-\s+\*\*(.+?)\*\*\s*(?:[—–-]+\s*(.*))?$/) : null;
    if (m) out.push({ phrase: m[1].trim(), meaning: (m[2] || "").trim(), date });
  }
  return out.sort((a, b) => b.date.localeCompare(a.date));
}
