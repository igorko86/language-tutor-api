import { GoogleGenAI } from '@google/genai';
import { pool } from './db';

const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY || '' });

export async function embedText(text: string): Promise<number[]> {
    const res = await ai.models.embedContent({
        model: 'gemini-embedding-001',
        contents: text.slice(0, 2000),
        config: { outputDimensionality: 768 },
    });

    const values = res.embeddings?.[0]?.values;
    if (!values || values.length !== 768) {
        throw new Error('Failed to generate 768-dim embedding');
    }
    return values;
}

function toPgVector(vec: number[]): string {
    return `[${vec.join(',')}]`;
}

export async function saveUserMemory(params: {
    userId: string;
    kind: 'vocab' | 'mistake' | 'note';
    content: string;
}): Promise<void> {
    const clean = params.content.trim();
    if (!clean) return;

    const vec = await embedText(clean);
    await pool.query(
        `INSERT INTO user_memories (user_id, kind, content, embedding)
     VALUES ($1, $2, $3, $4::vector)`,
        [params.userId, params.kind, clean, toPgVector(vec)]
    );
}

export async function searchUserMemories(params: {
    userId: string;
    queryText: string;
    limit?: number;
}): Promise<{ kind: string; content: string; similarity: number }[]> {
    const clean = params.queryText.trim();
    if (!clean) return [];

    const vec = await embedText(clean);
    const limit = params.limit ?? 5;

    const res = await pool.query<{ kind: string; content: string; similarity: number }>(
        `SELECT kind,
            content,
            1 - (embedding <=> $2::vector) AS similarity
     FROM user_memories
     WHERE user_id = $1
       AND 1 - (embedding <=> $2::vector) >= 0.6
     ORDER BY embedding <=> $2::vector
     LIMIT $3`,
        [params.userId, toPgVector(vec), limit]
    );

    return res.rows;
}
