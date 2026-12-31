import { requestUrl } from "obsidian";
import { LLMProvider, LLMRequest } from "./provider";

export const FALLBACK_MODELS = [
  "gemini-flash-lite-latest",
  "gemini-flash-latest",
  "gemini-2.5-flash",
  "gemini-2.5-pro",
];

export interface UsageHooks {
  /** Return false to block the request (daily limit reached). */
  canRequest: () => boolean;
  record: (inputTokens: number, outputTokens: number) => void;
}

export class GeminiProvider implements LLMProvider {
  usageHooks?: UsageHooks;
  private apiKey: string;
  private primaryModel: string;
  private activeWorkingModel: string;
  private discoveredModels: string[] = [];

  constructor(apiKey: string, primaryModel: string) {
    this.apiKey = apiKey;
    this.primaryModel = primaryModel || "gemini-flash-lite-latest";
    this.activeWorkingModel = this.primaryModel;
  }

  private assertWithinLimit() {
    if (this.usageHooks && !this.usageHooks.canRequest()) {
      throw new Error("今日 AI 請求次數已達上限，可在外掛設定中調高「每日請求上限」。");
    }
  }

  private recordUsage(meta: any) {
    this.usageHooks?.record(
      meta?.promptTokenCount || 0,
      (meta?.candidatesTokenCount || 0) + (meta?.thoughtsTokenCount || 0)
    );
  }

  updateConfig(apiKey: string, primaryModel: string) {
    this.apiKey = apiKey;
    this.primaryModel = primaryModel || "gemini-flash-lite-latest";
    this.activeWorkingModel = this.primaryModel;
  }

  getActiveModel(): string {
    return this.activeWorkingModel;
  }

  async discoverAvailableModels(): Promise<string[]> {
    if (!this.apiKey) return [];
    if (this.discoveredModels.length > 0) return this.discoveredModels;

    try {
      const url = `https://generativelanguage.googleapis.com/v1beta/models`;
      const resp = await requestUrl({
        url,
        method: "GET",
        headers: { "x-goog-api-key": this.apiKey.trim() },
      });
      if (resp.status === 200 && resp.json?.models) {
        const found: string[] = [];
        for (const m of resp.json.models) {
          const name = (m.name || "").replace(/^models\//, "");
          const methods = m.supportedGenerationMethods || [];
          const isTextGemini =
            methods.includes("generateContent") &&
            (name.includes("flash") || name.includes("gemini")) &&
            !/embedding|imagen|veo|tts|audio|robotics|aqa/i.test(name);
          if (isTextGemini) {
            found.push(name);
          }
        }
        // Prioritize lightweight/fast models: flash-lite, then flash, then latest
        found.sort((a, b) => {
          if (a.includes("flash-lite") && !b.includes("flash-lite")) return -1;
          if (!a.includes("flash-lite") && b.includes("flash-lite")) return 1;
          if (a.includes("latest") && !b.includes("latest")) return -1;
          if (!a.includes("latest") && b.includes("latest")) return 1;
          return 0;
        });
        this.discoveredModels = found;
        return found;
      }
    } catch {
      // Discovery failed or offline
    }
    return [];
  }

  async testConnection(): Promise<boolean> {
    if (!this.apiKey) return false;

    const modelsToTry = [
      this.activeWorkingModel,
      ...FALLBACK_MODELS.filter((m) => m !== this.activeWorkingModel),
    ];

    for (const model of modelsToTry) {
      if (await this.pingModel(model)) {
        this.activeWorkingModel = model;
        return true;
      }
    }

    // Dynamic discovery fallback if all hardcoded models fail
    const discovered = await this.discoverAvailableModels();
    for (const model of discovered) {
      if (!modelsToTry.includes(model)) {
        if (await this.pingModel(model)) {
          this.activeWorkingModel = model;
          return true;
        }
      }
    }

    return false;
  }

  private async pingModel(model: string): Promise<boolean> {
    try {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
      const resp = await requestUrl({
        url,
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-goog-api-key": this.apiKey.trim(),
        },
        body: JSON.stringify({
          contents: [{ parts: [{ text: "ping" }] }],
          generationConfig: { maxOutputTokens: 5 },
        }),
      });
      return resp.status === 200;
    } catch {
      return false;
    }
  }

  private buildPayload(req: LLMRequest, model?: string) {
    const requestedMax = req.maxOutputTokens ?? 200;
    const isRealtimeTask = requestedMax <= 2500;
    const generationConfig: Record<string, any> = {
      temperature: req.temperature ?? 0.7,
      // Reserve ample headroom so JSON output is never truncated
      maxOutputTokens: Math.max(requestedMax, 1600),
      responseMimeType: "application/json",
    };

    // Disable background thinking on fast real-time tasks (suggestions, polish, inquiry)
    // for sub-second speed, while keeping full thinking for long-form Tidy Up (8192 tokens).
    if (isRealtimeTask && model && /2\.5|flash-latest|flash-lite-latest/i.test(model) && !/2\.0/i.test(model)) {
      generationConfig.thinkingConfig = { thinkingBudget: 0 };
    }

    return {
      contents: [
        {
          role: "user",
          parts: [{ text: req.userPrompt }],
        },
      ],
      systemInstruction: {
        parts: [{ text: req.systemPrompt }],
      },
      generationConfig,
    };
  }

  async stream(req: LLMRequest, onChunk: (accumulatedText: string) => void): Promise<string> {
    if (!this.apiKey) {
      throw new Error("Gemini API key is not configured.");
    }
    this.assertWithinLimit();

    const modelsToTry = [
      req.modelOverride || this.activeWorkingModel,
      ...FALLBACK_MODELS.filter((m) => m !== (req.modelOverride || this.activeWorkingModel)),
    ];

    let lastError: any = null;

    for (const currentModel of modelsToTry) {
      try {
        const result = await this.streamWithModel(currentModel, req, onChunk);
        this.activeWorkingModel = currentModel;
        return result;
      } catch (err: any) {
        lastError = err;
        if (req.signal?.aborted) {
          throw err;
        }

        // If 404 or deprecated model, try next fallback
        if (err.message && (err.message.includes("404") || err.message.includes("not found") || err.message.includes("no longer available"))) {
          continue;
        }

        // Try non-streaming requestUrl fallback
        try {
          const nonStreamResult = await this.completeWithModel(currentModel, req);
          onChunk(nonStreamResult);
          this.activeWorkingModel = currentModel;
          return nonStreamResult;
        } catch (completeErr) {
          lastError = completeErr;
        }
      }
    }

    // Dynamic discovery fallback if all standard fallback models fail
    try {
      const discovered = await this.discoverAvailableModels();
      for (const currentModel of discovered) {
        if (modelsToTry.includes(currentModel)) continue;
        try {
          const result = await this.streamWithModel(currentModel, req, onChunk);
          this.activeWorkingModel = currentModel;
          return result;
        } catch {
          // Continue trying discovered models
        }
      }
    } catch {
      // Ignored
    }

    throw lastError || new Error("Failed to get suggestion from Gemini API.");
  }

  private async streamWithModel(
    model: string,
    req: LLMRequest,
    onChunk: (accumulatedText: string) => void
  ): Promise<string> {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`;
    const payload = this.buildPayload(req, model);

    const response = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": this.apiKey.trim(),
      },
      body: JSON.stringify(payload),
      signal: req.signal,
    });

    if (!response.ok) {
      const errText = await response.text().catch(() => "");
      throw new Error(`Gemini API HTTP ${response.status}: ${errText}`);
    }

    if (!response.body) {
      throw new Error("No response body received from Gemini stream.");
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder("utf-8");
    let buffer = "";
    let accumulatedText = "";
    let usageMetadata: any;

    try {
      while (true) {
        if (req.signal?.aborted) {
          await reader.cancel();
          throw new DOMException("Aborted", "AbortError");
        }

        const { done, value } = await reader.read();
        if (done) break;

        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";

        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed.startsWith("data:")) continue;

          const jsonStr = trimmed.slice(5).trim();
          if (!jsonStr || jsonStr === "[DONE]") continue;

          try {
            const data = JSON.parse(jsonStr);
            if (data.usageMetadata) usageMetadata = data.usageMetadata;
            const candidates = data.candidates;
            if (candidates && candidates.length > 0) {
              const parts = candidates[0].content?.parts;
              if (parts && parts.length > 0) {
                for (const part of parts) {
                  if (part.text) {
                    accumulatedText += part.text;
                    onChunk(accumulatedText);
                  }
                }
              }
            }
          } catch {
            // Partial JSON chunk
          }
        }
      }
    } finally {
      reader.releaseLock();
      this.recordUsage(usageMetadata);
    }

    return accumulatedText;
  }

  async complete(req: LLMRequest): Promise<string> {
    if (!this.apiKey) {
      throw new Error("Gemini API key is not configured.");
    }
    this.assertWithinLimit();

    const modelsToTry = [
      req.modelOverride || this.activeWorkingModel,
      ...FALLBACK_MODELS.filter((m) => m !== (req.modelOverride || this.activeWorkingModel)),
    ];

    let lastError: any = null;
    for (const currentModel of modelsToTry) {
      try {
        const res = await this.completeWithModel(currentModel, req);
        this.activeWorkingModel = currentModel;
        return res;
      } catch (err: any) {
        lastError = err;
        if (err.message && (err.message.includes("404") || err.message.includes("not found") || err.message.includes("no longer available"))) {
          continue;
        }
      }
    }

    // Dynamic discovery fallback
    try {
      const discovered = await this.discoverAvailableModels();
      for (const currentModel of discovered) {
        if (modelsToTry.includes(currentModel)) continue;
        try {
          const res = await this.completeWithModel(currentModel, req);
          this.activeWorkingModel = currentModel;
          return res;
        } catch {
          // Continue
        }
      }
    } catch {
      // Ignored
    }

    throw lastError || new Error("Failed to complete request with Gemini API.");
  }

  async lookupWordOrPhrase(text: string): Promise<{ pos: string; translation: string } | null> {
    if (!this.apiKey || !text.trim()) return null;

    try {
      const isEnglish = /[a-zA-Z]/.test(text);
      const systemPrompt = isEnglish
        ? "You are an ultra-fast concise English-to-Traditional Chinese dictionary and translator. For the given English word or phrase, focus primarily on the exact part of speech and complete, concise definition in Traditional Chinese. Output a compact JSON object with exactly two keys: {\"pos\": \"標準詞性簡稱 (e.g. n., v., adj., adv., prep., phr., 句)\", \"translation\": \"完整清楚的繁體中文釋義 (完整呈現核心意思，簡明精準，不省略關鍵字義)\"}. Do not include markdown fences or any other text, only valid JSON."
        : "You are an ultra-fast concise Chinese-to-English translator. For the given Chinese text, output a compact JSON object with exactly two keys: {\"pos\": \"中翻英\", \"translation\": \"完整自然道地的英文翻譯\"}. Do not include markdown fences or any other text, only valid JSON.";

      const response = await this.complete({
        systemPrompt,
        userPrompt: `Translate or define: ${text.trim()}`,
        temperature: 0.1,
        maxOutputTokens: 200,
      });

      let clean = response.trim();
      if (clean.startsWith("```")) {
        clean = clean.replace(/^```(?:json)?\s*\n?/, "").replace(/\n?```$/, "");
      }
      const data = JSON.parse(clean);
      if (data && (data.translation || data.pos)) {
        return {
          pos: data.pos || "",
          translation: data.translation || "",
        };
      }
    } catch (e) {
      console.warn("Failed to lookup word via Gemini:", e);
    }
    return null;
  }

  private async completeWithModel(
    model: string,
    req: LLMRequest
  ): Promise<string> {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
    const payload = this.buildPayload(req, model);

    const resp = await requestUrl({
      url,
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": this.apiKey.trim(),
      },
      body: JSON.stringify(payload),
    });

    if (resp.status !== 200) {
      throw new Error(`Gemini API error ${resp.status}: ${resp.text}`);
    }

    const data = resp.json;
    this.recordUsage(data.usageMetadata);
    const candidates = data.candidates;
    if (candidates && candidates.length > 0) {
      const parts = candidates[0].content?.parts;
      if (parts && parts.length > 0) {
        return parts.map((p: any) => p.text || "").join("");
      }
    }

    return "";
  }
}
