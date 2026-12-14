import { type GenerateContentParameters, GoogleGenAI } from '@google/genai';
import { z } from 'zod';

export async function runStructuredAiGateway<T>(
    ctx: GatewayContext,
    schema: z.ZodType<T>,
    advisors: Advisor[] = DEFAULT_ADVISORS
): Promise<{ data: T; meta: GatewayResult }> {
    let currentPrompt = ctx.prompt;
    let lastError: unknown;

    for (let attempt = 0; attempt < 2; attempt++) {
        const meta = await runAiGateway({ ...ctx, prompt: currentPrompt }, advisors);

        try {
            const raw = JSON.parse(meta.text);
            const parsed = schema.safeParse(raw);

            if (parsed.success) {
                return { data: parsed.data, meta };
            }

            lastError = parsed.error;
            currentPrompt = `${ctx.prompt}\n\nPrevious output failed schema validation: ${parsed.error.message}. Return valid JSON matching the required fields only.`;
        } catch (err) {
            lastError = err;
            currentPrompt = `${ctx.prompt}\n\nPrevious output was not valid JSON. Return valid JSON only.`;
        }
    }

    throw lastError;
}

export const MODELS = [
    'gemini-3.5-flash-lite',
    'gemini-3.5-flash',
    'gemini-3.8-flash',
] as const;

export type ModelName = (typeof MODELS)[number];

const PRICE_PER_1M_TOKENS: Record<ModelName, { input: number; output: number }> = {
    'gemini-3.5-flash-lite': { input: 0.1, output: 0.4 },
    'gemini-3.5-flash': { input: 0.3, output: 2.5 },
    'gemini-3.8-flash': { input: 0.3, output: 2.5 },
};

export interface GatewayContext {
    action: string;
    prompt: string;
    config?: GenerateContentParameters['config'];
    timeoutMs?: number;
}

export interface GatewayResult {
    text: string;
    model: ModelName;
    durationMs: number;
    inputTokens: number;
    outputTokens: number;
    estimatedCostUsd: number;
}



export type Advisor = (
    ctx: GatewayContext,
    next: (updatedCtx: GatewayContext) => Promise<GatewayResult>
) => Promise<GatewayResult>;

const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY || '' });

export const trimPromptAdvisor: Advisor = async (ctx, next) => {
    const maxChars = 12_000;
    const safePrompt =
        ctx.prompt.length > maxChars ? ctx.prompt.slice(0, maxChars) : ctx.prompt;

    return next({ ...ctx, prompt: safePrompt });
};

export const loggingAdvisor: Advisor = async (ctx, next) => {
    const result = await next(ctx);
    console.log(
        `[aiGateway] action=${ctx.action} model=${result.model} ms=${result.durationMs} in=${result.inputTokens} out=${result.outputTokens} cost=$${result.estimatedCostUsd.toFixed(6)}`
    );
    return result;
};

async function callModelWithTimeout(
    model: ModelName,
    ctx: GatewayContext
): Promise<GatewayResult> {
    const started = Date.now();
    const timeoutMs = ctx.timeoutMs ?? 15_000;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
        const response = await ai.models.generateContent({
            model,
            contents: ctx.prompt,
            config: {
                ...ctx.config,
                abortSignal: controller.signal,
            },
        });

        const text = response.text ?? '';
        if (!text) {
            throw new Error(`Empty response from ${model}`);
        }

        const inputTokens = response.usageMetadata?.promptTokenCount ?? 0;
        const outputTokens = response.usageMetadata?.candidatesTokenCount ?? 0;
        const price = PRICE_PER_1M_TOKENS[model];
        const estimatedCostUsd =
            (inputTokens / 1_000_000) * price.input +
            (outputTokens / 1_000_000) * price.output;

        return {
            text,
            model,
            durationMs: Date.now() - started,
            inputTokens,
            outputTokens,
            estimatedCostUsd,
        };
    } finally {
        clearTimeout(timer);
    }
}

async function runWithFallback(ctx: GatewayContext): Promise<GatewayResult> {
    let lastError: unknown;

    for (const model of MODELS) {
        for (let attempt = 0; attempt < 2; attempt++) {
            try {
                return await callModelWithTimeout(model, ctx);
            } catch (err: unknown) {
                lastError = err;
                const status = (err as { status?: number })?.status;
                const isAbort = err instanceof Error && err.name === 'AbortError';
                const retryable = isAbort || status === 429 || status === 503;

                if (!retryable) break;
                if (attempt === 0) {
                    await new Promise((r) => setTimeout(r, 800));
                }
            }
        }
    }

    throw lastError;
}

const DEFAULT_ADVISORS: Advisor[] = [loggingAdvisor, trimPromptAdvisor];

export async function runAiGateway(
    ctx: GatewayContext,
    advisors: Advisor[] = DEFAULT_ADVISORS
): Promise<GatewayResult> {
    const chain = advisors.reduceRight<() => Promise<GatewayResult>>(
        (next, advisor) => () => advisor(ctx, (updated) => {
            ctx = updated;
            return next();
        }),
        () => runWithFallback(ctx)
    );

    return chain();
}
