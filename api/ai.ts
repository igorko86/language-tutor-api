import type { VercelRequest, VercelResponse } from '@vercel/node';
import { Type } from '@google/genai';
import { runStructuredAiGateway } from '../lib/aiGateway.js';
import { loginOrRegisterByEmail, requireUser } from '../lib/auth.js';
import { z } from 'zod';

import crypto from 'node:crypto';
import {
  saveUserMemory,
  saveDocumentWithChunks,
  hybridSearchUserMemories,
} from '../lib/rag.js';
import { rewriteSearchQuery, rerankMemories } from '../lib/reranker.js';

export interface VocabularyItem {
  word: string;
  translation: string;
  context_sentence: string;
}

export interface GenerateLessonRequest {
  action: 'generateLesson';
  articleText: string;
  level: string;
}

export interface ChatRequest {
  action: 'chat';
  articleText: string;
  targetWords: string[];
  chatHistory: { role: 'user' | 'tutor'; text: string }[];
  userMessage: string;
  level?: string;
}

export interface AdaptTextRequest {
  action: 'adaptText';
  sourceText: string;
  level: 'A2' | 'B1' | 'B2';
}

export interface LoginRequest {
  action: 'login';
  email: string;
}

export interface SaveNoteRequest {
  action: 'saveNote';
  fullText: string;       // Обов'язково: текст статті або конспекту для збереження
  title?: string;         // Необов'язково: заголовок статті (за замовчуванням 'Saved Article')
  docId?: string;         // Необов'язково: стабільний ID (наприклад, URL сторінки)
}

type ApiRequest = GenerateLessonRequest | ChatRequest | AdaptTextRequest | LoginRequest | SaveNoteRequest;

const loginZodSchema = z.object({
  action: z.literal('login'),
  email: z.string().email(),
});

const adaptTextZodSchema = z.object({
  action: z.literal('adaptText'),
  sourceText: z.string().min(1, 'sourceText is required'),
  level: z.enum(['A2', 'B1', 'B2']),
});

const adaptTextOutputSchema = z.object({
  adapted_text: z.string().min(1),
});

const generateLessonOutputSchema = z.object({
  vocabulary: z
    .array(
      z.object({
        word: z.string().min(1),
        translation: z.string().min(1),
        context_sentence: z.string().min(1),
      })
    )
    .min(1),
  scenario_intro: z.string().min(1),
  first_question: z.string().min(1),
});

const chatOutputSchema = z.object({
  tutor_reply: z.string().min(1),
  used_words: z.array(z.string()),
  grammar_feedback: z.string().nullable().optional().transform((v) => v ?? null),
  suggested_reply: z.string().min(1),
});

const generateLessonSchema = {
  type: Type.OBJECT,
  properties: {
    vocabulary: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          word: { type: Type.STRING },
          translation: { type: Type.STRING },
          context_sentence: { type: Type.STRING },
        },
        required: ['word', 'translation', 'context_sentence'],
      },
    },
    scenario_intro: { type: Type.STRING },
    first_question: { type: Type.STRING },
  },
  required: ['vocabulary', 'scenario_intro', 'first_question'],
};

const chatSchema = {
  type: Type.OBJECT,
  properties: {
    tutor_reply: { type: Type.STRING },
    used_words: {
      type: Type.ARRAY,
      items: { type: Type.STRING },
    },
    grammar_feedback: { type: Type.STRING, nullable: true },
    suggested_reply: { type: Type.STRING },
  },
  required: ['tutor_reply', 'used_words', 'suggested_reply'],
};

const adaptTextResponseSchema = {
  type: Type.OBJECT,
  properties: {
    adapted_text: { type: Type.STRING },
  },
  required: ['adapted_text'],
};

export default async function handler(req: VercelRequest, res: VercelResponse) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method Not Allowed' });
  }

  const body = req.body as ApiRequest;

  if (!body || typeof body !== 'object' || !body.action) {
    return res.status(400).json({ error: 'Invalid or missing request body' });
  }

  try {
    if (body.action === 'login') {
      const validationResult = loginZodSchema.safeParse(body);
      if (!validationResult.success) {
        return res.status(400).json({
          error: 'Invalid parameters',
          details: validationResult.error.issues,
        });
      }

      const user = await loginOrRegisterByEmail(validationResult.data.email);
      return res.status(200).json({
        userId: user.id,
        email: user.email,
        token: user.api_token,
      });
    }

    const authHeader = Array.isArray(req.headers.authorization)
      ? req.headers.authorization[0]
      : req.headers.authorization;
    const user = await requireUser(authHeader);
    if (!user) {
      return res.status(401).json({ error: 'Unauthorized' });
    }

    if (!process.env.GEMINI_API_KEY) {
      return res.status(500).json({ error: 'GEMINI_API_KEY environment variable is missing' });
    }

    if (body.action === 'saveNote') {
      const title = typeof body.title === 'string' ? body.title.trim() : 'Saved Article';
      const fullText = typeof body.fullText === 'string' ? body.fullText.trim() : '';

      if (!fullText) {
        return res.status(400).json({ error: 'fullText is required' });
      }

      // Генеруємо стабільний docId від заголовка або URL, щоб повторне збереження оновлювало статтю
      const rawDocKey = typeof body.docId === 'string' && body.docId.trim()
          ? body.docId.trim()
          : title.toLowerCase();
      const docId = crypto.createHash('sha1').update(rawDocKey).digest('hex').slice(0, 12);

      const chunksSaved = await saveDocumentWithChunks({
        userId: user.id.toString(),
        docId,
        title,
        fullText,
        maxTokens: 80,
        overlapTokens: 16,
      });

      return res.status(200).json({
        ok: true,
        docId,
        title,
        chunksSaved,
      });
    }


    if (body.action === 'adaptText') {
      const validationResult = adaptTextZodSchema.safeParse(body);
      if (!validationResult.success) {
        return res.status(400).json({
          error: 'Invalid parameters',
          details: validationResult.error.issues,
        });
      }

      const { sourceText, level } = validationResult.data;

      const prompt = `Rewrite the following text to adapt it to the CEFR language level "${level}".
Keep all facts, main ideas, and key details intact while adjusting the vocabulary, complexity, and sentence structure to fit the ${level} level.
        
Source Text:
${sourceText}`;

      const { data } = await runStructuredAiGateway(
        {
          action: body.action,
          prompt,
          config: {
            responseMimeType: 'application/json',
            responseSchema: adaptTextResponseSchema,
          },
        },
        adaptTextOutputSchema
      );

      return res.status(200).json(data);
    }

    if (body.action === 'generateLesson') {
      const { articleText, level } = body;

      if (!articleText || typeof articleText !== 'string' || !level || typeof level !== 'string') {
        return res.status(400).json({ error: 'Missing or invalid parameters: articleText, level' });
      }

      const lessonQuery = articleText.slice(0, 800);
      const candidates = await hybridSearchUserMemories({
        userId: user.id.toString(),
        queryText: lessonQuery,
        limit: 8,
      });

      const topMemories = await rerankMemories({
        queryText: lessonQuery,
        candidates,
        topK: 4,
        minScore: 6,
      });

      const memoryBlock =
          topMemories.length > 0
              ? `\nStudent's relevant past vocabulary, mistakes & saved notes (weave 1-2 naturally into practice if fitting):\n${topMemories
                  .map((m) => `- [${m.kind}] ${m.content}`)
                  .join('\n')}\n`
              : '';

      const prompt = `You are a friendly language tutor. Create a short lesson based on the provided article for a student at CEFR level "${level}".
- Select 3 to 5 useful vocabulary items from the article with translations and context sentences.
- Write a brief scenario_intro (1-2 short sentences matching level ${level}).
- Question rule for first_question: ${getQuestionRules(level)}
${memoryBlock}
Article:
${articleText}`;


      const { data } = await runStructuredAiGateway(
        {
          action: body.action,
          prompt,
          config: {
            responseMimeType: 'application/json',
            responseSchema: generateLessonSchema,
          },
        },
        generateLessonOutputSchema
      );

      return res.status(200).json(data);
    }

    if (body.action === 'chat') {
      const { articleText, targetWords, chatHistory, userMessage } = body;

      if (
        !articleText ||
        typeof articleText !== 'string' ||
        !Array.isArray(targetWords) ||
        !Array.isArray(chatHistory) ||
        typeof userMessage !== 'string'
      ) {
        return res.status(400).json({ error: 'Missing or invalid parameters for chat action' });
      }

      const historyContext = chatHistory
        .map((msg) => `${msg.role === 'user' ? 'Student' : 'Tutor'}: ${msg.text}`)
        .join('\n');
      const level = body.level || 'B1';

      const rewrittenQuery = await rewriteSearchQuery({
        userMessage,
        recentHistory: Array.isArray(body.chatHistory) ? body.chatHistory : [],
      });

      const chatCandidates = await hybridSearchUserMemories({
        userId: user.id.toString(),
        queryText: rewrittenQuery,
        limit: 6,
      });

      const relevantMemories = await rerankMemories({
        queryText: rewrittenQuery,
        candidates: chatCandidates,
        topK: 3,
        minScore: 6,
      });

      const chatMemoryBlock =
          relevantMemories.length > 0
              ? `\nRelevant student memory (use ONLY if directly helpful to answer or reinforce past learning; never invent memories not listed here):\n${relevantMemories
                  .map((m) => `- [${m.kind}] ${m.content}`)
                  .join('\n')}\n`
              : '';

      const prompt =
`You are an interactive AI language tutor chatting with a student at CEFR level "${level}" about an article.
Article Context: ${articleText}
Target Vocabulary to practice: ${targetWords.join(', ')}
${chatMemoryBlock}
Chat History:
${historyContext}

Student: ${userMessage}

Instructions:
1. Reply naturally in 1-2 short sentences matching level ${level} to keep the dialogue moving.
2. End tutor_reply with a question following this rule: ${getQuestionRules(level)}
3. Identify which target words the student successfully used in their last message and list them in 'used_words'.
4. If the student made grammar or vocabulary mistakes, provide one brief, gentle correction in 'grammar_feedback'. Otherwise set it to null.
5. Offer a short, natural reply the student could say next in 'suggested_reply' (matching level ${level}).`;


      const { data } = await runStructuredAiGateway(
        {
          action: body.action,
          prompt,
          config: {
            responseMimeType: 'application/json',
            responseSchema: chatSchema,
          },
        },
        chatOutputSchema
      );

      const tasks: Promise<void>[] = [];

      for (const word of data.used_words) {
        const cleanWord = word.trim().toLowerCase();
        if (!cleanWord) continue;

        tasks.push(
            saveUserMemory({
              userId: user.id.toString(),
              kind: 'vocab',
              dedupKey: `vocab:${cleanWord}`,
              content: `Mastered word: "${word}"`,
              metadata: { level, source: 'chat' },
            })
        );
      }

      if (data.grammar_feedback) {
        // Нормалізуємо фразу учня (прибираємо зайві пробіли та регістр) і обрізаємо до 80 символів,
        // щоб однакова помилка в тій самій фразі збільшувала hit_count замість нового рядка.
        const normalizedMsg = userMessage.trim().toLowerCase().replace(/\s+/g, ' ').slice(0, 80);


        tasks.push(
            saveUserMemory({
              userId: user.id.toString(),
              kind: 'mistake',
              dedupKey: `mistake:${crypto.createHash('sha1').update(normalizedMsg).digest('hex').slice(0, 12)}`,
              content: `Student said: "${userMessage}" | Correction: ${data.grammar_feedback}`,
              metadata: { level, source: 'chat' },
            })
        );
      }

      if (tasks.length > 0) {
        await Promise.allSettled(tasks);
      }

      return res.status(200).json(data);
    }


    return res.status(400).json({ error: 'Unsupported action' });
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : 'Internal Server Error';
    return res.status(500).json({ error: message });
  }
}

function getQuestionRules(level: string): string {
  switch (level.toUpperCase()) {
    case 'A2':
      return 'Output ONLY one short, direct question sentence (8-12 words). Put all context in scenario_intro, NOT in first_question. Use basic everyday words.';
    case 'B2':
      return 'Output ONLY one natural question sentence (12-20 words). Do not add a statement before the question.';
    default:
      return 'Output ONLY one clear conversational question sentence (10-15 words) about one idea. No intro sentence before the question.';
  }
}