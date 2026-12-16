import 'dotenv/config';
import { loginOrRegisterByEmail } from '../lib/auth.js';
import { saveUserMemory, searchUserMemories, hybridSearchUserMemories } from '../lib/rag.js';
import { pool } from '../lib/db.js';

async function main() {
    const user = await loginOrRegisterByEmail('hybrid-lab@test.com');
    await pool.query('DELETE FROM user_memories WHERE user_id = $1', [user.id]);

    const items = [
        { key: 'vocab:idempotency', text: 'idempotency: retrying a payment request twice will not charge the customer twice' },
        { key: 'vocab:concurrency', text: 'concurrency: handling multiple user requests at the same time safely' },
        { key: 'vocab:latency', text: 'latency: the delay between sending a request and receiving the first byte' },
        { key: 'vocab:throughput', text: 'throughput: how many operations a system processes per second' },
        { key: 'vocab:errands', text: 'run errands: doing short everyday tasks like buying groceries or visiting the post office' },
    ];

    for (const item of items) {
        await saveUserMemory({
            userId: user.id.toString(),
            kind: 'vocab',
            dedupKey: item.key,
            content: item.text,
        });
    }

    // Запит з точним рідкісним словом, де багато записів мають схожий технічний контекст
    const query = 'What does idempotency mean in API design?';
    console.log(`Query: "${query}"\n`);

    const vecOnly = await searchUserMemories({ userId: user.id.toString(), queryText: query, limit: 3, minSimilarity: 0.4 });
    console.log('--- VECTOR ONLY ---');
    for (const r of vecOnly) {
        console.log(`  sim=${r.similarity.toFixed(3)} | ${r.content}`);
    }

    const hybrid = await hybridSearchUserMemories({ userId: user.id.toString(), queryText: query, limit: 3 });
    console.log('\n--- HYBRID (Vector + Keyword + RRF) ---');
    for (const r of hybrid) {
        console.log(
            `  rrf=${r.rrfScore.toFixed(4)} (vecSim=${r.vectorSimilarity.toFixed(3)}, kw=${r.keywordRank.toFixed(3)}) | ${r.content}`
        );
    }

    await pool.end();
}

main().catch((err) => {
    console.error(err);
    process.exit(1);
});