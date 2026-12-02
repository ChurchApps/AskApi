import OpenAI from "openai";
import { Environment } from "./Environment.js";
import { SwaggerHelper } from "./SwaggerHelper.js";

interface AskQuestionResult {
  answer: string;
  inputTokens?: number;
  cachedInputTokens?: number;
  outputTokens?: number;
  startTime: number;
  endTime: number;
}

// Models, by OpenRouter id. Haiku for the quick structured calls (search filters, routing, doc
// chat, page JSON), Sonnet where quality matters more than speed (sections, image alt text).
// Without an OpenRouter key every call falls back to OpenAI's gpt-4o-mini.
export const FAST_MODEL = "anthropic/claude-haiku-5.5";
export const QUALITY_MODEL = "anthropic/claude-sonnet-5.5";
const OPENAI_FALLBACK_MODEL = "gpt-4o-mini";

type Effort = "low" | "medium" | "high";

export class OpenAiHelper {
  private static openai: OpenAI | null = null;
  private static openrouter: OpenAI | null = null;
  private static OPENAI_API_KEY = Environment.openAiApiKey || "";
  private static OPENROUTER_API_KEY = Environment.openRouterApiKey || "";

  public static async initialize() {
    // Always initialize OpenAI for people search functionality
    if (!this.OPENAI_API_KEY) {
      throw new Error("Missing ApiKey for OpenAi provider.");
    }
    if (!this.openai) {
      this.openai = new OpenAI({ apiKey: this.OPENAI_API_KEY });
    }

    // Initialize OpenRouter for website generation
    if (this.OPENROUTER_API_KEY && !this.openrouter) {
      this.openrouter = new OpenAI({
        apiKey: this.OPENROUTER_API_KEY,
        baseURL: "https://openrouter.ai/api/v1"
      });
    }

    // Load all swagger files on startup
    await SwaggerHelper.loadAllSwaggerFiles();

    return this.openai;
  }

  private static getOpenAi(): OpenAI {
    if (!this.openai) throw new Error("OpenAiHelper has not been initialized.");
    return this.openai;
  }

  // One chat completion. On OpenRouter the Claude models think before answering, so effort keeps
  // that short and max_tokens leaves room for it; they also reject temperature, which is only
  // sent to the OpenAI fallback.
  private static async complete(
    messages: OpenAI.Chat.ChatCompletionMessageParam[],
    opts: { model?: string; maxTokens: number; temperature: number; effort?: Effort }
  ): Promise<string> {
    const useOpenRouter = !!this.openrouter;
    const client = this.openrouter || this.getOpenAi();
    const model = useOpenRouter ? opts.model || FAST_MODEL : OPENAI_FALLBACK_MODEL;
    const payload: OpenAI.Chat.ChatCompletionCreateParamsNonStreaming & { reasoning?: { effort: Effort } } = useOpenRouter
      ? { model, messages, max_tokens: opts.maxTokens, reasoning: { effort: opts.effort || "low" } }
      : { model, messages, max_tokens: opts.maxTokens, temperature: opts.temperature };
    const response = await client.chat.completions.create(payload);
    return response.choices[0]?.message?.content || "";
  }

  public static async execute(systemRole: string, prompt: string): Promise<AskQuestionResult> {
    const content = await this.complete(
      [
        { role: "system", content: systemRole },
        { role: "user", content: prompt }
      ],
      { maxTokens: 4000, temperature: 0 }
    );
    console.log("RESPONSE IS:", content);

    try {
      const jsonStart = content.indexOf("[");
      const jsonEnd = content.lastIndexOf("]") + 1;
      const jsonStr = content.slice(jsonStart, jsonEnd);
      return JSON.parse(jsonStr);
    } catch (error) {
      throw new Error("Failed to interpret the query results: " + error);
    }
  }

  public static async executeText(systemRole: string, prompt: string) {
    const content = await this.complete(
      [
        { role: "system", content: systemRole },
        { role: "user", content: prompt }
      ],
      { maxTokens: 4000, temperature: 0 }
    );
    console.log("RESPONSE IS:", content);
    return content;
  }

  public static async executeDocChat(
    systemRole: string,
    userQuestion: string,
    conversationHistory: Array<{ role: "user" | "assistant"; content: string }>
  ): Promise<string> {
    const messages: OpenAI.Chat.ChatCompletionMessageParam[] = [{ role: "system", content: systemRole }];

    const recentHistory = conversationHistory.slice(-20);
    for (const msg of recentHistory) {
      messages.push({ role: msg.role, content: msg.content });
    }

    messages.push({ role: "user", content: userQuestion });

    return this.complete(messages, { maxTokens: 4000, temperature: 0.2 });
  }

  public static async classifyTopics(indexPrompt: string, question: string): Promise<string[]> {
    const content =
      (await this.complete(
        [
          { role: "system", content: indexPrompt },
          { role: "user", content: question }
        ],
        { maxTokens: 2000, temperature: 0 }
      )) || "[]";
    try {
      const jsonStart = content.indexOf("[");
      const jsonEnd = content.lastIndexOf("]") + 1;
      return JSON.parse(content.slice(jsonStart, jsonEnd));
    } catch {
      return ["index", "introduction"];
    }
  }

  public static async executeWebsiteGeneration(systemRole: string, prompt: string, modelOverride?: string) {
    // Haiku by default: fast enough for API Gateway's 29s timeout. Sections pass QUALITY_MODEL.
    const model = modelOverride || FAST_MODEL;
    console.log(`Using provider: ${this.openrouter ? "openrouter" : "openai"}, model: ${this.openrouter ? model : OPENAI_FALLBACK_MODEL}`);

    try {
      const content = await this.complete(
        [
          { role: "system", content: systemRole },
          { role: "user", content: prompt || "Generate the page JSON now." }
        ],
        { model, maxTokens: 8000, temperature: 0.3 }
      );
      console.log("Website Generation Response:", content);
      return content;
    } catch (error: any) {
      console.error("OpenRouter/OpenAI Error Details:", { message: error.message, status: error.status, code: error.code, type: error.type, error: error.error });
      throw error;
    }
  }

  public static async executeVision(systemRole: string, userText: string, imageUrls: string[], modelOverride?: string) {
    const model = modelOverride || QUALITY_MODEL;

    const content: OpenAI.Chat.ChatCompletionContentPart[] = [{ type: "text", text: userText || "Generate the alt text JSON now." }];
    imageUrls.forEach((url) => content.push({ type: "image_url", image_url: { url } }));

    try {
      return await this.complete(
        [
          { role: "system", content: systemRole },
          { role: "user", content }
        ],
        { model, maxTokens: 4000, temperature: 0.2 }
      );
    } catch (error: any) {
      console.error("Vision Error Details:", { message: error.message, status: error.status, code: error.code, type: error.type, error: error.error });
      throw error;
    }
  }
}
