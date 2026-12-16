import { GoogleGenAI, Type } from '@google/genai';
import type { HybridSearchResult } from './rag.js';

const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY || '' });

// Використовуємо найшвидшу модель, бо rewrite і rerank стоять на критичному шляху перед відповіддю чату
const FAST_MODEL = 'gemini-3.5-flash-lite';

export interface RankedMemory extends HybridSearchResult {
    rerankScore: number; // Оцінка від 0 до 10, наскільки запис реально відповідає на запит
    rerankReason: string;
}

/**
 * Pre-Retrieval: Query Rewriting.
 * Перетворює розмовну або нечітку репліку учня (з урахуванням контексту діалогу)
 * у чистий пошуковий запит із ключовими словами та синонімами для Hybrid Search.
 */
export async function rewriteSearchQuery(params: {
    userMessage: string;
    recentHistory?: { role: string; text: string }[];
}): Promise<string> {
    const historySnippet = (params.recentHistory ?? [])
        .slice(-3)
        .map((m) => `${m.role}: ${m.text}`)
        .join('\n');

    const prompt = `You are a search query optimizer for a language-learning memory database (vocabulary, grammar mistakes, article notes).
        Convert the student's latest message into a concise, keyword-rich English search query (max 15 words) that captures the core topic, target vocabulary, or grammar rule.
        Resolve pronouns like "it", "that word", "yesterday's mistake" using the recent chat history if provided.
        Return ONLY the rewritten search query text, nothing else.
        
        Recent chat:
        ${historySnippet || '(none)'}
        
        Student message:
        ${params.userMessage}`;

    try {
        const res = await ai.models.generateContent({
            model: FAST_MODEL,
            contents: prompt,
        });
        const rewritten = res.text?.trim();
        return rewritten && rewritten.length > 0 ? rewritten : params.userMessage;
    } catch {
        // Fallback: якщо реврайтер тимчасово недоступний — не ламаємо пошук, ідемо з оригінальним запитом
        return params.userMessage;
    }
}

/**
 * Post-Retrieval: LLM Reranker (аналог Cross-Encoder).
 * Отримує топ-N кандидатів із Hybrid Search і оцінює кожен у парі з питанням учня (0..10),
 * відсікаючи семантично близький «шум» (наприклад, сусідні терміни, які не відповідають на питання).
 */
export async function rerankMemories(params: {
    queryText: string;
    candidates: HybridSearchResult[];
    topK?: number;
    minScore?: number;
}): Promise<RankedMemory[]> {
    const { queryText, candidates } = params;
    const topK = params.topK ?? 3;
    const minScore = params.minScore ?? 6;

    if (candidates.length === 0) return [];

    const numberedList = candidates
        .map((c, idx) => `[${idx}] (${c.kind}) ${c.content}`)
        .join('\n');

    const prompt = `You are a strict relevance judge for a RAG memory system.
        Score each candidate memory from 0 to 10 based on how directly useful it is to answer or support the user's query:
        - 9-10: Direct match (exact concept, word, or grammar rule asked about)
        - 6-8: Strongly related and helpful context
        - 0-5: Tangential or unrelated noise (same broad domain, but does NOT answer the query)
        
        Query: "${queryText}"
        
        Candidates:
        ${numberedList}`;

    let rawJson: string | undefined;

    for (let attempt = 0; attempt < 2; attempt++) {
        try {
            const res = await ai.models.generateContent({
                model: FAST_MODEL,
                contents: prompt,
                config: {
                    responseMimeType: 'application/json',
                    responseSchema: {
                        type: Type.ARRAY,
                        items: {
                            type: Type.OBJECT,
                            properties: {
                                index: { type: Type.INTEGER },
                                score: { type: Type.NUMBER },
                                reason: { type: Type.STRING },
                            },
                            required: ['index', 'score', 'reason'],
                        },
                    },
                },
            });
            rawJson = res.text;
            break;
        } catch {
            if (attempt === 0) {
                await new Promise((r) => setTimeout(r, 1500));
            }
        }
    }

    // Fallback: якщо LLM-реранкер тимчасово лежить (503/429),
    // не валим запит — віддаємо топ-K з Hybrid Search вище порогу схожості 0.53.
    if (!rawJson) {
        return candidates
            .filter((c) => c.vectorSimilarity >= 0.53 || c.keywordRank > 0)
            .slice(0, topK)
            .map((c) => ({
                ...c,
                rerankScore: Math.round(c.vectorSimilarity * 10),
                rerankReason: 'Fallback to hybrid score (reranker unavailable)',
            }));
    }

    const judgments = JSON.parse(rawJson || '[]') as {
        index: number;
        score: number;
        reason: string;
    }[];

    const ranked: RankedMemory[] = [];
    for (const j of judgments) {
        const candidate = candidates[j.index];
        if (!candidate) continue;
        if (j.score < minScore) continue;

        ranked.push({
            ...candidate,
            rerankScore: j.score,
            rerankReason: j.reason,
        });
    }

    return ranked
        .sort((a, b) => b.rerankScore - a.rerankScore)
        .slice(0, topK);
}