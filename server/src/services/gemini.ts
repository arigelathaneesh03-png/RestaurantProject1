import { GoogleGenAI } from '@google/genai';
import { env } from '../config/env.js';

interface InteractionStepLike {
  type?: string;
  content?: Array<{ type?: string; text?: string }>;
}

interface InteractionLike {
  output_text?: string;
  status?: string;
  errors?: Array<{ message?: string }>;
  steps?: InteractionStepLike[];
}

export function extractInteractionText(interaction: InteractionLike): string {
  if (interaction.status === 'failed' || (interaction.errors && interaction.errors.length > 0)) {
    throw new Error(interaction.errors?.[0]?.message || 'Gemini interaction failed');
  }

  if (typeof interaction.output_text === 'string' && interaction.output_text.trim().length > 0) {
    return interaction.output_text;
  }

  const parts: string[] = [];
  for (const step of interaction.steps ?? []) {
    if (step.type !== 'model_output') continue;
    for (const item of step.content ?? []) {
      if (item.type === 'text' && typeof item.text === 'string') {
        parts.push(item.text);
      }
    }
  }
  return parts.join('');
}

function sanitizeMessage(msg: string): string {
  if (!env.geminiApiKey) return msg;
  return msg.split(env.geminiApiKey).join('[REDACTED]');
}

function findErrorMessageInObject(obj: unknown): string | null {
  if (!obj) return null;
  if (Array.isArray(obj)) {
    for (const item of obj) {
      const found = findErrorMessageInObject(item);
      if (found) return found;
    }
    return null;
  }
  if (typeof obj === 'object') {
    const rec = obj as Record<string, unknown>;
    if (typeof rec.message === 'string' && rec.message.trim()) {
      return rec.message.trim();
    }
    if (rec.error) {
      const nested = findErrorMessageInObject(rec.error);
      if (nested) return nested;
    }
  }
  return null;
}

export function extractGeminiErrorMessage(err: unknown, fallback = 'Gemini API request failed'): string {
  if (err && typeof err === 'object') {
    const rec = err as { body?: unknown; error?: unknown; message?: unknown };
    if (typeof rec.body === 'string' && rec.body.trim().startsWith('{') || (typeof rec.body === 'string' && rec.body.trim().startsWith('['))) {
      try {
        const parsedBody = JSON.parse(rec.body) as unknown;
        const bodyMsg = findErrorMessageInObject(parsedBody);
        if (bodyMsg) return sanitizeMessage(bodyMsg);
      } catch {
        // fall through
      }
    } else if (rec.body && typeof rec.body === 'object') {
      const bodyMsg = findErrorMessageInObject(rec.body);
      if (bodyMsg) return sanitizeMessage(bodyMsg);
    }

    const nestedMsg = findErrorMessageInObject(rec.error);
    if (nestedMsg) return sanitizeMessage(nestedMsg);
  }

  if (err instanceof Error && err.message) {
    return sanitizeMessage(err.message);
  }
  return fallback;
}

export async function createGeminiTextInteraction(options: {
  input: string;
  responseSchema?: Record<string, unknown>;
}): Promise<string> {
  const ai = new GoogleGenAI({ apiKey: env.geminiApiKey });
  const interaction = await ai.interactions.create({
    model: env.geminiModel,
    input: options.input,
    ...(options.responseSchema
      ? {
          response_format: {
            type: 'text' as const,
            mime_type: 'application/json' as const,
            schema: options.responseSchema,
          },
        }
      : {}),
  });

  return extractInteractionText(interaction);
}
