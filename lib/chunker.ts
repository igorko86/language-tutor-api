
export interface TextChunk {
    index: number;
    text: string;
    estimatedTokens: number;
}

/**
 * Оцінює кількість токенів для тексту.
 * Латиниця й пробіли дають ~1 токен на 4 символи; кирилиця, спецсимволи та цифри — ~1 токен на 1.8 символа.
 */
export function estimateTokens(text: string): number {
    let latinChars = 0;
    let otherChars = 0;

    for (const ch of text) {
        if (/[a-zA-Z0-9\s.,!?'"-]/.test(ch)) {
            latinChars++;
        } else {
            otherChars++;
        }
    }

    return Math.ceil(latinChars / 4 + otherChars / 1.8);
}

/**
 * Token-aware чанкер:
 * 1. Ріже текст на природні одиниці (абзаци -> речення -> слова), ніколи не розриваючи слово навпіл.
 * 2. Набирає чанк до ліміту maxTokens.
 * 3. Робить overlap цілими словами/реченнями з хвоста попереднього чанка.
 */
export function chunkTextByTokens(
    rawText: string,
    options: { maxTokens?: number; overlapTokens?: number } = {}
): TextChunk[] {
    const maxTokens = options.maxTokens ?? 90;
    const overlapTokens = options.overlapTokens ?? 18;

    if (overlapTokens >= maxTokens) {
        throw new Error('overlapTokens must be smaller than maxTokens');
    }

    const normalized = rawText.replace(/\r\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
    if (!normalized) return [];

    // Ділимо на речення/абзаци, зберігаючи розділювачі, щоб не склеювати слова
    const sentences = normalized
        .split(/(?<=[.!?])\s+|\n{2,}/)
        .map((s) => s.trim())
        .filter(Boolean);

    // Якщо одне речення довше за maxTokens — розбиваємо його по словах
    const units: string[] = [];
    for (const sentence of sentences) {
        if (estimateTokens(sentence) <= maxTokens) {
            units.push(sentence);
        } else {
            const words = sentence.split(/\s+/);
            let part: string[] = [];
            for (const w of words) {
                const candidate = [...part, w].join(' ');
                if (part.length > 0 && estimateTokens(candidate) > maxTokens) {
                    units.push(part.join(' '));
                    part = [w];
                } else {
                    part.push(w);
                }
            }
            if (part.length > 0) units.push(part.join(' '));
        }
    }

    const chunks: TextChunk[] = [];
    let currentUnits: string[] = [];

    for (const unit of units) {
        const candidateText = [...currentUnits, unit].join(' ');

        if (currentUnits.length > 0 && estimateTokens(candidateText) > maxTokens) {
            const finalized = currentUnits.join(' ');
            chunks.push({
                index: chunks.length,
                text: finalized,
                estimatedTokens: estimateTokens(finalized),
            });

            // Формуємо overlap з хвоста currentUnits цілими реченнями/словами
            const overlapUnits: string[] = [];
            for (let i = currentUnits.length - 1; i >= 0; i--) {
                const unitItem = currentUnits[i];
                if (!unitItem) continue;
                const nextOverlap = [currentUnits[i], ...overlapUnits].join(' ');
                if (estimateTokens(nextOverlap) > overlapTokens) break;
                overlapUnits.unshift(currentUnits[i] || '');
            }
            currentUnits = [...overlapUnits, unit];
        } else {
            currentUnits.push(unit);
        }
    }

    if (currentUnits.length > 0) {
        const finalized = currentUnits.join(' ');
        chunks.push({
            index: chunks.length,
            text: finalized,
            estimatedTokens: estimateTokens(finalized),
        });
    }

    return chunks;
}
