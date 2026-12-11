import fs from 'node:fs/promises';
import path from 'node:path';

interface EvalCase {
    id: string;
    level: string;
    articleText: string;
}

const ENDPOINT = process.env.EVAL_API_URL || 'http://localhost:3001/api/ai';

function extractWordList(data: Record<string, unknown>): string[] {
    const candidates = [data.target_words, data.vocabulary, data.words];
    const list = candidates.find(Array.isArray) ?? [];

    return list
        .map((item) => {
            if (typeof item === 'string') return item;
            if (item && typeof item === 'object' && 'word' in item && typeof item.word === 'string') {
                return item.word;
            }
            return '';
        })
        .filter(Boolean);
}

async function main() {
    const casesPath = path.resolve(process.cwd(), 'evals/cases.json');
    const cases = JSON.parse(await fs.readFile(casesPath, 'utf-8')) as EvalCase[];

    let passed = 0;

    for (const c of cases) {
        const started = Date.now();
        const res = await fetch(ENDPOINT, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                action: 'generateLesson',
                articleText: c.articleText,
                level: c.level,
            }),
        });

        const durationMs = Date.now() - started;

        if (!res.ok) {
            const errBody = await res.text();
            console.log(`FAIL [${c.id}] HTTP ${res.status} (${durationMs}ms): ${errBody}`);
            continue;
        }

        const data = (await res.json()) as Record<string, unknown>;
        const words = extractWordList(data);
        const articleLower = c.articleText.toLowerCase();
// 1. Беремо текст питання і ріжемо по пробілах, щоб порахувати слова
        const questionText = typeof data.first_question === 'string' ? data.first_question.trim() : '';
        const questionWordCount = questionText ? questionText.split(/\s+/).length : 0;

// 2. Визначаємо стелю слів під рівень учня (трохи з запасом від того, що просили в промпті)
        const maxWordsByLevel: Record<string, number> = {
            A2: 14,
            B1: 18,
            B2: 24,
        };
        const maxWords = maxWordsByLevel[c.level] ?? 18;
        const checks = {
            hasIntro: typeof data.scenario_intro === 'string' && data.scenario_intro.trim().length > 10,
            hasQuestion: typeof data.first_question === 'string' && data.first_question.includes('?'),
            hasWords: words.length >= 3,
            wordsInArticle: words.every((w) => phraseMatchesArticle(w, articleLower)),
            simpleQuestion: questionWordCount > 0 && questionWordCount <= maxWords,
        };
        if (!checks.simpleQuestion) {
            console.log(`  question (${questionWordCount}w): "${questionText}"`);
        }
        const ok = Object.values(checks).every(Boolean);
        if (ok) passed++;

        console.log(`${ok ? 'PASS' : 'FAIL'} [${c.id}] ${durationMs}ms`, checks, words);
    }

    console.log(`\nResult: ${passed}/${cases.length} passed`);
    if (passed < cases.length) process.exitCode = 1;
}

main().catch((err) => {
    console.error(err);
    process.exit(1);
});

function tokenMatchesArticle(token: string, articleLower: string): boolean {
    const clean = token.toLowerCase().replace(/[^a-z0-9]/g, '');
    if (clean.length < 3) return true;
    if (articleLower.includes(clean)) return true;

    const stem = clean.endsWith('y') && clean.length > 4
        ? clean.slice(0, -1)
        : clean.replace(/(ing|ed|es|s|e)$/, '');

    return stem.length >= 3 && articleLower.includes(stem);
}

function phraseMatchesArticle(phrase: string, articleLower: string): boolean {
    const tokens = phrase
        .split(/\s+/)
        .filter((t) => !['a', 'an', 'the', 'to', 'of', 'in', 'on'].includes(t.toLowerCase()));

    return tokens.length > 0 && tokens.every((t) => tokenMatchesArticle(t, articleLower));
}
