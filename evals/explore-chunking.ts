import 'dotenv/config';
import { loginOrRegisterByEmail } from '../lib/auth.js';
import { saveUserMemory, saveDocumentWithChunks, searchUserMemories } from '../lib/rag.js';
import { pool } from '../lib/db.js';

const MULTI_TOPIC_ARTICLE = `
Morning espresso feels great, yet drinking caffeine after 2 PM blocks adenosine receptors in the brain. Even if you fall asleep easily, deep restorative sleep drops noticeably, leaving you groggy the next morning.

Remote engineering teams often fail when decisions happen in private direct messages. Moving discussions into public channels and writing short decision logs keeps everyone aligned without extra meetings.

PostgreSQL handles millions of rows smoothly when indexes match your WHERE clauses. However, adding too many unused indexes slows down every INSERT and UPDATE because each index must be maintained on disk.

Winter commuting by ferry across the bay requires checking tide alerts. Strong coastal winds frequently delay departures by twenty minutes, so keeping a flexible buffer before morning standup is essential.
`.trim();

async function main() {
    const wholeUser = await loginOrRegisterByEmail('chunk-whole@test.com');
    const chunkedUser = await loginOrRegisterByEmail('chunk-split@test.com');

    await pool.query('DELETE FROM user_memories WHERE user_id IN ($1, $2)', [
        wholeUser.id,
        chunkedUser.id,
    ]);

    // Варіант А: пхаємо всю статтю в ОДИН вектор (антипатерн)
    await saveUserMemory({
        userId: wholeUser.id.toString(),
        kind: 'note',
        content: MULTI_TOPIC_ARTICLE,
        metadata: { mode: 'whole' },
        dedupKey: 'note:guide-whole',
    });

    // Варіант Б: ріжемо статтю на чанки по 320 символів із перекриттям 60
    const count = await saveDocumentWithChunks({
        userId: chunkedUser.id.toString(),
        docId: 'guide-1',
        title: 'Mixed Work & Life Notes',
        fullText: MULTI_TOPIC_ARTICLE,
        maxTokens: 320,
        overlapTokens: 60,
    });
    console.log(`Saved ${count} chunks for chunkedUser.`);

    const query = 'Why do too many database indexes make writes slower?';
    console.log(`\nQuery: "${query}"\n`);

    const wholeRes = await searchUserMemories({ userId: wholeUser.id.toString(), queryText: query, minSimilarity: 0 });
    console.log('--- WHOLE ARTICLE (1 vector) ---');
    console.log(`sim=${wholeRes[0]?.similarity.toFixed(3)} | len=${wholeRes[0]?.content.length} chars`);

    const chunkRes = await searchUserMemories({ userId: chunkedUser.id.toString(), queryText: query, minSimilarity: 0, limit: 2 });
    console.log('\n--- CHUNKED ARTICLE ---');
    for (const r of chunkRes) {
        console.log(`sim=${r.similarity.toFixed(3)} | chunk=#${r.metadata.chunkIndex} | "${r.content}"`);
    }

    await pool.end();
}

main().catch((err) => {
    console.error(err);
    process.exit(1);
});