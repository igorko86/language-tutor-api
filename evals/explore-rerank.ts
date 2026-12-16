import 'dotenv/config';
import { loginOrRegisterByEmail } from '../lib/auth.js';
import { hybridSearchUserMemories } from '../lib/rag.js';
import { rewriteSearchQuery, rerankMemories } from '../lib/reranker.js';
import { pool } from '../lib/db.js';

async function main() {
    const user = await loginOrRegisterByEmail('hybrid-lab@test.com');

    // Розмите розмовне питання без слова "idempotency"
    const rawMessage = 'Hey, what was that backend word when retrying a payment twice does not double-charge?';
    console.log(`1. RAW MESSAGE:\n   "${rawMessage}"\n`);

    const rewritten = await rewriteSearchQuery({ userMessage: rawMessage });
    console.log(`2. REWRITTEN QUERY:\n   "${rewritten}"\n`);

    const hybridCandidates = await hybridSearchUserMemories({
        userId: user.id.toString(),
        queryText: rewritten,
        limit: 6,
    });
    console.log(`3. HYBRID CANDIDATES (${hybridCandidates.length}):`);
    for (const c of hybridCandidates) {
        console.log(`   rrf=${c.rrfScore.toFixed(4)} | ${c.content}`);
    }

    const finalTop = await rerankMemories({
        queryText: rewritten,
        candidates: hybridCandidates,
        topK: 3,
        minScore: 6,
    });
    console.log(`\n4. AFTER RERANKER (kept ${finalTop.length} above score >= 6):`);
    for (const r of finalTop) {
        console.log(`   score=${r.rerankScore}/10 (${r.rerankReason}) | ${r.content}`);
    }

    await pool.end();
}

main().catch((err) => {
    console.error(err);
    process.exit(1);
});