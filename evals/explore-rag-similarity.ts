import 'dotenv/config';
import { loginOrRegisterByEmail } from '../lib/auth.js';
import { saveUserMemory, searchUserMemories } from '../lib/rag.js';
import { pool } from '../lib/db.js';

async function main() {
    const user = await loginOrRegisterByEmail('rag-lab@test.com');

    // Очищаємо попередні дані саме цього тестового юзера
    await pool.query('DELETE FROM user_memories WHERE user_id = $1', [user.id]);

    // 1. Записуємо 5 різнопланових спогадів (і перевіряємо дедуплікацію на першому)
    await saveUserMemory({ userId: user.id.toString(), kind: 'vocab', dedupKey: 'vocab:delayed', content: 'Mastered word: "delayed" (the train was late)' });
    await saveUserMemory({ userId: user.id.toString(), kind: 'vocab', dedupKey: 'vocab:delayed', content: 'Mastered word: "delayed" (the train was late)' });
    await saveUserMemory({ userId: user.id.toString(), kind: 'vocab', dedupKey: 'vocab:stale', content: 'Mastered word: "stale" (old bread or outdated cache)' });
    await saveUserMemory({ userId: user.id.toString(), kind: 'mistake', dedupKey: 'mistake:goed', content: 'Student said: "I goed to office" | Correction: Use irregular past "went"' });
    await saveUserMemory({ userId: user.id.toString(), kind: 'vocab', dedupKey: 'vocab:caffeine', content: 'Mastered word: "caffeine" (coffee keeps me awake at night)' });

    // 2. Перевіряємо 4 різні запити з низьким порогом (0.0), щоб побачити ВСІ оцінки схожості
    const queries = [
        'Public transport and railway schedule problems',
        'Drinking espresso before bedtime',
        'Past tense grammar mistakes in English',
        'Quantum physics and black holes in deep space',
    ];

    for (const q of queries) {
        console.log(`\n=== QUERY: "${q}" ===`);
        const found = await searchUserMemories({
            userId: user.id.toString(),
            queryText: q,
            limit: 5,
            minSimilarity: 0.0,
        });

        for (const item of found) {
            console.log(`  sim=${item.similarity.toFixed(3)} | hits=${item.hitCount} | [${item.kind}] ${item.content}`);
        }
    }

    await pool.end();
}

main().catch((err) => {
    console.error(err);
    process.exit(1);
});