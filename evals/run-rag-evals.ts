import 'dotenv/config';
import { GoogleGenAI, Type } from '@google/genai';
import { loginOrRegisterByEmail } from '../lib/auth.js';
import { saveUserMemory, saveDocumentWithChunks, hybridSearchUserMemories } from '../lib/rag.js';
import { rewriteSearchQuery, rerankMemories } from '../lib/reranker.js';
import { pool } from '../lib/db.js';

const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY || '' });

interface RagTestCase {
    name: string;
    userQuery: string;
    expectedDedupKeys: string[]; // Які записи ПОВИННІ знайтися (порожній масив = негативний тест на відсутність шуму)
}

const TEST_CASES: RagTestCase[] = [
    {
        name: '1. Непрямий опис технічного терміна (Rewrite + Hybrid + Rerank)',
        userQuery: 'What was that API term when sending a payment twice does not double-charge?',
        expectedDedupKeys: ['vocab:idempotency'],
    },
    {
        name: '2. Пошук минулої граматичної помилки',
        userQuery: 'Remind me what irregular verb mistake I made with the verb go',
        expectedDedupKeys: ['mistake:go-went'],
    },
    {
        name: '3. Пошук конкретного абзацу всередині збереженої статті (Chunking)',
        userQuery: 'Why do unused database indexes slow down INSERT queries?',
        expectedDedupKeys: ['note:pg-guide:chunk-1'],
    },
    {
        name: '4. Негативний кейс: тема, якої взагалі немає в пам’яті (Anti-hallucination)',
        userQuery: 'What did my saved notes say about scuba diving in Egypt?',
        expectedDedupKeys: [],
    },
];

async function checkFaithfulness(params: {
    question: string;
    retrievedContext: string[];
    answer: string;
}): Promise<{ faithful: boolean; reason: string }> {
    const prompt = `You are a strict RAG faithfulness evaluator.
Check if the Tutor Answer relies ONLY on the Retrieved Context (or properly admits the information is missing when context is empty).
If the answer invents facts not supported by the context, mark faithful = false.

Question: "${params.question}"
Retrieved Context:
${params.retrievedContext.length > 0 ? params.retrievedContext.map((c) => `- ${c}`).join('\n') : '(EMPTY - no memories found)'}

Tutor Answer:
"${params.answer}"`;

    const res = await ai.models.generateContent({
        model: 'gemini-3.5-flash-lite',
        contents: prompt,
        config: {
            responseMimeType: 'application/json',
            responseSchema: {
                type: Type.OBJECT,
                properties: {
                    faithful: { type: Type.BOOLEAN },
                    reason: { type: Type.STRING },
                },
                required: ['faithful', 'reason'],
            },
        },
    });

    return JSON.parse(res.text || '{"faithful":false,"reason":"Parse error"}');
}

async function main() {
    const user = await loginOrRegisterByEmail('rag-eval-suite@test.com');
    await pool.query('DELETE FROM user_memories WHERE user_id = $1', [user.id]);

    // 1. Наповнюємо базу знань учня
    await saveUserMemory({
        userId: user.id.toString(),
        kind: 'vocab',
        dedupKey: 'vocab:idempotency',
        content: 'idempotency: retrying a payment request twice will not charge the customer twice',
    });
    await saveUserMemory({
        userId: user.id.toString(),
        kind: 'vocab',
        dedupKey: 'vocab:concurrency',
        content: 'concurrency: handling multiple user requests at the same time safely',
    });
    await saveUserMemory({
        userId: user.id.toString(),
        kind: 'mistake',
        dedupKey: 'mistake:go-went',
        content: 'Student said: "I goed to office" | Correction: Use irregular past tense "went" instead of "goed"',
    });

    const article = `
Morning espresso feels great, yet drinking caffeine after 2 PM blocks adenosine receptors in the brain. Even if you fall asleep easily, deep restorative sleep drops noticeably, leaving you groggy the next morning.

PostgreSQL handles millions of rows smoothly when indexes match your WHERE clauses. However, adding too many unused indexes slows down every INSERT and UPDATE because each index must be maintained on disk.
  `.trim();

    await saveDocumentWithChunks({
        userId: user.id.toString(),
        docId: 'pg-guide',
        title: 'Database & Habits',
        fullText: article,
        maxTokens: 70,
        overlapTokens: 15,
    });

    // Дістаємо мапу id -> dedup_key з БД для перевірки метрик
    const rows = await pool.query<{ id: number; dedup_key: string }>(
        'SELECT id, dedup_key FROM user_memories WHERE user_id = $1',
        [user.id]
    );
    const idToKey = new Map(rows.rows.map((r) => [Number(r.id), r.dedup_key]));

    let hitsAt3 = 0;
    let totalMrr = 0;
    let faithfulCount = 0;

    for (const tc of TEST_CASES) {
        console.log(`\n▶ ${tc.name}`);
        const rewritten = await rewriteSearchQuery({ userMessage: tc.userQuery });
        const candidates = await hybridSearchUserMemories({ userId: user.id.toString(), queryText: rewritten, limit: 6 });
        const top3 = await rerankMemories({ queryText: rewritten, candidates, topK: 3, minScore: 6 });

        const foundKeys = top3.map((item) => idToKey.get(item.id) || 'unknown');
        console.log(`  Rewritten: "${rewritten}"`);
        console.log(`  Found keys: [${foundKeys.join(', ')}]`);

        // Метрики Retrieval: Recall@3 та MRR
        if (tc.expectedDedupKeys.length === 0) {
            // Негативний тест: успіх, якщо нічого зайвого не підтягнулося
            const isClean = foundKeys.length === 0;
            if (isClean) {
                hitsAt3++;
                totalMrr += 1;
            }
            console.log(`  Retrieval (negative test clean): ${isClean ? 'PASS' : 'FAIL'}`);
        } else {
            const target = tc.expectedDedupKeys[0]!;
            const rankIdx = foundKeys.indexOf(target);
            const hit = rankIdx !== -1;
            const rr = hit ? 1 / (rankIdx + 1) : 0;
            if (hit) hitsAt3++;
            totalMrr += rr;
            console.log(`  Retrieval: hit=${hit} | RR=${rr.toFixed(2)}`);
        }

        // Генеруємо відповідь тьютора строго на основі знайденого контексту
        const contextStrings = top3.map((t) => t.content);
        const answerPrompt = `You are a helpful language tutor. Answer the student's question using ONLY the provided memory context.
If the context is empty or does not contain the answer, clearly state that you don't have any saved notes about that topic yet.

Context:
${contextStrings.length > 0 ? contextStrings.join('\n') : '(empty)'}

Question: ${tc.userQuery}`;

        const ansRes = await ai.models.generateContent({
            model: 'gemini-3.5-flash-lite',
            contents: answerPrompt,
        });
        const answerText = ansRes.text?.trim() || '';

        const faith = await checkFaithfulness({
            question: tc.userQuery,
            retrievedContext: contextStrings,
            answer: answerText,
        });
        if (faith.faithful) faithfulCount++;
        console.log(`  Faithfulness: ${faith.faithful ? 'PASS' : 'FAIL'} (${faith.reason})`);
    }

    const n = TEST_CASES.length;
    console.log('\n========================================');
    console.log(`RAG EVAL SUMMARY (${n} cases):`);
    console.log(`  Recall@3:     ${((hitsAt3 / n) * 100).toFixed(0)}% (${hitsAt3}/${n})`);
    console.log(`  MRR:          ${(totalMrr / n).toFixed(2)}`);
    console.log(`  Faithfulness: ${((faithfulCount / n) * 100).toFixed(0)}% (${faithfulCount}/${n})`);
    console.log('========================================');

    await pool.end();
}

main().catch((err) => {
    console.error(err);
    process.exit(1);
});