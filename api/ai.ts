import type { VercelRequest, VercelResponse } from '@vercel/node';
import { Type } from '@google/genai';
import {runAiGateway, runStructuredAiGateway} from "../lib/aiGateway.js";
import { z } from 'zod';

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

type ApiRequest = GenerateLessonRequest | ChatRequest | AdaptTextRequest;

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
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method Not Allowed' });
  }

  if (!process.env.GEMINI_API_KEY) {
    return res.status(500).json({ error: 'GEMINI_API_KEY environment variable is missing' });
  }

  const body = req.body as ApiRequest;

  if (!body || typeof body !== 'object' || !body.action) {
    return res.status(400).json({ error: 'Invalid or missing request body' });
  }

  try {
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

      const {data} = await runStructuredAiGateway({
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

      const prompt = `You are a friendly language tutor. Create a short lesson based on the provided article for a student at CEFR level "${level}".
        - Select 3 to 5 useful vocabulary items from the article with translations and context sentences.
        - Write a brief scenario_intro (1-2 short sentences matching level ${level}).
        - Question rule for first_question: ${getQuestionRules(level)}
        
        Article:
        ${articleText}`;

      const {data} = await runStructuredAiGateway({
        action: body.action,
        prompt,
        config: {
          responseMimeType: 'application/json',
          responseSchema: generateLessonSchema,
        },
      }, generateLessonOutputSchema);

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
      const prompt = `You are an interactive AI language tutor chatting with a student at CEFR level "${level}" about an article.
        Article Context: ${articleText}
        Target Vocabulary to practice: ${targetWords.join(', ')}
        
        Chat History:
        ${historyContext}
        
        Student: ${userMessage}
        
        Instructions:
        1. Reply naturally in 1-2 short sentences matching level ${level} to keep the dialogue moving.
        2. End tutor_reply with a question following this rule: ${getQuestionRules(level)}
        3. Identify which target words the student successfully used in their last message and list them in 'used_words'.
        4. If the student made grammar or vocabulary mistakes, provide one brief, gentle correction in 'grammar_feedback'. Otherwise set it to null.
        5. Offer a short, natural reply the student could say next in 'suggested_reply' (matching level ${level}).`;


      const {data} = await runStructuredAiGateway({
        action: body.action,
        prompt,
        config: {
          responseMimeType: 'application/json',
          responseSchema: chatSchema,
        },
      }, chatOutputSchema);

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
