import { GoogleGenAI } from '@google/genai';
import { pool } from './db.js';
import { chunkTextByTokens } from './chunker.js';

const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY || '' });

export interface HybridSearchResult {
    id: number;
    kind: string;
    content: string;
    vectorSimilarity: number;
    keywordRank: number;
    rrfScore: number;
    hitCount: number;
    metadata: Record<string, unknown>;
}

/**
 * Гібридний пошук (Dense Vector + Sparse Keyword + Reciprocal Rank Fusion).
 * 1. vector_hits бере топ-20 кандидатів за косинусною близькістю (синоніми та зміст).
 * 2. keyword_hits бере топ-20 кандидатів за точними основами слів через tsvector (рідкісні терміни, коди, ідіоми).
 * 3. FULL OUTER JOIN об'єднує обидва списки й рахує RRF = 1/(60 + rank_vec) + 1/(60 + rank_kw).
 */
export async function hybridSearchUserMemories(params: {
    userId: string;
    queryText: string;
    kind?: 'vocab' | 'mistake' | 'note';
    limit?: number;
}): Promise<HybridSearchResult[]> {
    const clean = params.queryText.trim();
    if (!clean) return [];

    const vec = await embedText(clean);
    const limit = params.limit ?? 5;
    const rrfK = 60;

    const res = await pool.query<{
        id: number;
        kind: string;
        content: string;
        vector_similarity: number;
        keyword_rank: number;
        rrf_score: number;
        hit_count: number;
        metadata: Record<string, unknown>;
    }>(

`WITH or_query AS (
        -- Перетворюємо "What does idempotency mean in API design?"
    -- спочатку в 'idempot' & 'mean' & 'api' & 'design', а потім міняємо & на | (OR),
        -- щоб збіг хоча б за одним важливим словом (idempotency) уже знаходив запис!
    SELECT NULLIF(
        replace(plainto_tsquery('english', $4)::text, ' & ', ' | '),
        ''
    )::tsquery AS q
),
    vector_hits AS (
        SELECT
    id,
    1 - (embedding <=> $2::vector) AS similarity,
        ROW_NUMBER() OVER (ORDER BY embedding <=> $2::vector ASC) AS rank
    FROM user_memories
    WHERE user_id = $1
    AND ($3::text IS NULL OR kind = $3)
    AND 1 - (embedding <=> $2::vector) >= 0.45
    ORDER BY embedding <=> $2::vector ASC
    LIMIT 20
),
    keyword_hits AS (
        SELECT
    m.id,
        ts_rank_cd(m.search_tsv, oq.q) AS kw_score,
        ROW_NUMBER() OVER (
        ORDER BY ts_rank_cd(m.search_tsv, oq.q) DESC
) AS rank
    FROM user_memories m
    CROSS JOIN or_query oq
    WHERE m.user_id = $1
    AND ($3::text IS NULL OR m.kind = $3)
    AND oq.q IS NOT NULL
    AND m.search_tsv @@ oq.q
    ORDER BY kw_score DESC
    LIMIT 20
)
    SELECT
    m.id,
        m.kind,
        m.content,
        COALESCE(v.similarity, 1 - (m.embedding <=> $2::vector)) AS vector_similarity,
        COALESCE(k.kw_score, 0) AS keyword_rank,
        (
            COALESCE(1.0 / ($5 + v.rank), 0.0) +
            COALESCE(1.0 / ($5 + k.rank), 0.0)
        ) AS rrf_score,
        m.hit_count,
        m.metadata
    FROM user_memories m
    LEFT JOIN vector_hits v ON m.id = v.id
    LEFT JOIN keyword_hits k ON m.id = k.id
    WHERE m.user_id = $1
    AND (v.id IS NOT NULL OR k.id IS NOT NULL)
    ORDER BY rrf_score DESC
    LIMIT $6`,
        [params.userId, toPgVector(vec), params.kind ?? null, clean, rrfK, limit]
    );

    return res.rows.map((row) => ({
        id: Number(row.id),
        kind: row.kind,
        content: row.content,
        vectorSimilarity: Number(row.vector_similarity),
        keywordRank: Number(row.keyword_rank),
        rrfScore: Number(row.rrf_score),
        hitCount: row.hit_count,
        metadata: row.metadata ?? {},
    }));
}

/**
 * Розбиває довгий документ (статтю або конспект) на чанки та зберігає кожен із власним вектором.
 * У metadata записуємо docId і chunkIndex, щоб завжди можна було відновити джерело.
 */
export async function saveDocumentWithChunks(params: {
    userId: string;
    docId: string;
    title: string;
    fullText: string;
    maxTokens?: number;
    overlapTokens?: number;
}): Promise<number> {
    const chunks = chunkTextByTokens(params.fullText, {
        maxTokens: params.maxTokens ?? 400,
        overlapTokens: params.overlapTokens ?? 70,
    });

    for (const ch of chunks) {
        await saveUserMemory({
            userId: params.userId,
            kind: 'note',
            content: ch.text,
            dedupKey: `note:${params.docId}:chunk-${ch.index}`,
            metadata: {
                docId: params.docId,
                title: params.title,
                chunkIndex: ch.index,
                totalChunks: chunks.length,
            },
        });
    }

    return chunks.length;
}
// Розмірність вектора має суворо збігатися з колонкою vector(768) у PostgreSQL.
// Якщо змінити модель або розмірність тут — старі вектори в базі стануть несумісними.
const EMBEDDING_MODEL = 'gemini-embedding-001';
const EMBEDDING_DIM = 768;

// Мінімальний поріг косинусної схожості (від 0 до 1).
// Усе, що нижче цього порогу — вважаємо нерелевантним шумом і НЕ підсовуємо в промпт.
const DEFAULT_MIN_SIMILARITY = 0.53;

export interface MemorySearchResult {
    id: number;
    kind: string;
    content: string;
    similarity: number;
    hitCount: number;
    metadata: Record<string, unknown>;
}

/**
 * Перетворює довільний текст у числовий вектор (список із 768 чисел).
 * Тексти зі схожим змістом отримують вектори, які розташовані близько один до одного у просторі.
 */
export async function embedText(text: string): Promise<number[]> {
    // Обрізаємо вхід до 2000 символів: модель ембедінгів має ліміт токенів,
    // а занадто довгий текст «розмазує» зміст у середнє арифметичне.
    const normalized = text.trim().slice(0, 2000);

    const res = await ai.models.embedContent({
        model: EMBEDDING_MODEL,
        contents: normalized,
        config: { outputDimensionality: EMBEDDING_DIM },
    });

    const values = res.embeddings?.[0]?.values;
    if (!values || values.length !== EMBEDDING_DIM) {
        throw new Error(`Expected ${EMBEDDING_DIM}-dim embedding, got ${values?.length ?? 0}`);
    }
    return values;
}

/**
 * Форматує JS-масив чисел у текстовий формат '[0.12,-0.45,...]', який розуміє pgvector.
 */
function toPgVector(vec: number[]): string {
    return `[${vec.join(',')}]`;
}

/**
 * Зберігає факт/слово/помилку в довгострокову пам'ять користувача.
 * Завдяки ON CONFLICT не плодит дублікати, а збільшує лічильник повторень hit_count.
 */
export async function saveUserMemory(params: {
    userId: string;
    kind: 'vocab' | 'mistake' | 'note';
    dedupKey: string;
    content: string;
    metadata?: Record<string, unknown>;
}): Promise<void> {
    const clean = params.content.trim();
    const key = params.dedupKey.trim().toLowerCase();
    if (!clean || !key) return;

    const vec = await embedText(clean);

    await pool.query(
        `INSERT INTO user_memories (user_id, kind, dedup_key, content, embedding, metadata)
         VALUES ($1, $2, $3, $4, $5::vector, $6::jsonb)
             ON CONFLICT (user_id, dedup_key)
     DO UPDATE SET
            content = EXCLUDED.content,
                         embedding = EXCLUDED.embedding,
                         hit_count = user_memories.hit_count + 1,
                         updated_at = NOW(),
                         metadata = user_memories.metadata || EXCLUDED.metadata`,
        [
            params.userId,
            params.kind,
            key,
            clean,
            toPgVector(vec),
            JSON.stringify(params.metadata ?? {}),
        ]
    );
}


/**
 * Шукає найближчі за змістом записи ТІЛЬКИ поточного користувача.
 * Важливо: фільтрація по user_id та minSimilarity відбувається всередині SQL до LIMIT,
 * щоб чужі записи чи нерелевантний шум не витіснили корисні результати.
 */
export async function searchUserMemories(params: {
    userId: string;
    queryText: string;
    kind?: 'vocab' | 'mistake' | 'note';
    limit?: number;
    minSimilarity?: number;
}): Promise<MemorySearchResult[]> {
    const clean = params.queryText.trim();
    if (!clean) return [];

    const vec = await embedText(clean);
    const limit = params.limit ?? 5;
    const minSimilarity = params.minSimilarity ?? DEFAULT_MIN_SIMILARITY;

    // Оператор <=> у pgvector — це косинусна відстань (0 = ідентичні, 2 = протилежні).
    // Тому 1 - (embedding <=> vector) дає косинусну схожість (1 = ідентичні, 0 = перпендикулярні).
    // Якщо передано kind — звужуємо пошук до конкретного типу записів (наприклад, тільки 'mistake' або тільки 'vocab').
    const res = await pool.query<{
        id: number;
        kind: string;
        content: string;
        similarity: number;
        hit_count: number;
        metadata: Record<string, unknown>;
    }>(
        `SELECT
             id,
             kind,
             content,
             1 - (embedding <=> $2::vector) AS similarity,
             hit_count,
             metadata
         FROM user_memories
         WHERE user_id = $1
           AND ($3::text IS NULL OR kind = $3)
           AND 1 - (embedding <=> $2::vector) >= $4
         ORDER BY embedding <=> $2::vector ASC
             LIMIT $5`,
        [params.userId, toPgVector(vec), params.kind ?? null, minSimilarity, limit]
    );

    return res.rows.map((row) => ({
        id: Number(row.id),
        kind: row.kind,
        content: row.content,
        similarity: Number(row.similarity),
        hitCount: row.hit_count,
        metadata: row.metadata ?? {},
    }));
}