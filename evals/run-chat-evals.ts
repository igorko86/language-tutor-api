interface ChatCase {
    id: string;
    level: string;
    targetWord: string;
    userMessage: string;
    expectCorrection: boolean;
}

const ENDPOINT = process.env.EVAL_API_URL || 'http://localhost:3001/api/ai';

const CHAT_CASES: ChatCase[] = [
    {
        id: 'grammar-slip-b1',
        level: 'B1',
        targetWord: 'handoff',
        userMessage: 'Yesterday we have bad handoff because nobody write notes.',
        expectCorrection: true,
    },
    {
        id: 'good-answer-a2',
        level: 'A2',
        targetWord: 'sleepy',
        userMessage: 'I feel sleepy after lunch when I eat pasta.',
        expectCorrection: false,
    },
    {
        id: 'off-topic-pushback-b1',
        level: 'B1',
        targetWord: 'stale',
        userMessage: 'idk, boring topic',
        expectCorrection: false,
    },
];

function extractReply(data: Record<string, unknown>): string {
    const candidates = [
        data.tutor_reply,
        data.tutor_message,
        data.reply,
        data.message,
        data.response,
        data.text,
    ];
    const found = candidates.find((v) => typeof v === 'string');
    return typeof found === 'string' ? found.trim() : '';
}


async function main() {
    let passed = 0;

    for (const c of CHAT_CASES) {
        const started = Date.now();
        const res = await fetch(ENDPOINT, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                action: 'chat',
                level: c.level,
                targetWords: [c.targetWord],
                articleText: `Short article context about "${c.targetWord}".`,
                userMessage: c.userMessage,
                chatHistory: [
                    { role: 'tutor', text: `Try using "${c.targetWord}" in one sentence.` },
                ],
            }),
        });

        const durationMs = Date.now() - started;

        if (!res.ok) {
            const errBody = await res.text();
            console.log(`FAIL [${c.id}] HTTP ${res.status} (${durationMs}ms): ${errBody}`);
            continue;
        }

        const data = (await res.json()) as Record<string, unknown>;

        const reply = extractReply(data);
        if (!reply) {
            console.log(`  keys [${c.id}]:`, Object.keys(data));
        }
        const wordCount = reply ? reply.split(/\s+/).length : 0;

        const checks = {
            hasReply: reply.length > 0,
            notALecture: wordCount > 0 && wordCount <= 120,
            keepsDialogueGoing: reply.includes('?'),
            mentionsCorrectionWhenNeeded:
                !c.expectCorrection ||
                typeof data.correction === 'string' ||
                /had|wrote|instead|better/i.test(reply),
        };

        const ok = Object.values(checks).every(Boolean);
        if (ok) passed++;

        console.log(`${ok ? 'PASS' : 'FAIL'} [${c.id}] ${durationMs}ms (${wordCount}w)`, checks);
    }

    console.log(`\nChat result: ${passed}/${CHAT_CASES.length} passed`);
    if (passed < CHAT_CASES.length) process.exitCode = 1;
}

main().catch((err) => {
    console.error(err);
    process.exit(1);
});
