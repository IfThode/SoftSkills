import { env } from '../config/env.js';

export interface OcrProvider {
  transcribePage(image: Buffer): Promise<string>;
}

export class GeminiFlashOcrProvider implements OcrProvider {
  async transcribePage(image: Buffer): Promise<string> {
    if (!env.geminiApiKey) {
      throw new Error('GEMINI_API_KEY is required to OCR scanned PDF pages.');
    }
    const url = new URL(
      `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(env.ocrModel)}:generateContent`
    );
    url.searchParams.set('key', env.geminiApiKey);
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(12000),
      body: JSON.stringify({
        contents: [{
          role: 'user',
          parts: [
            { text: 'Transcribe this page exactly into Markdown. Preserve headings, lists, tables and the original language/script. Do not translate, summarize or add commentary. Return only the Markdown.' },
            { inline_data: { mime_type: 'image/png', data: image.toString('base64') } },
          ],
        }],
        generationConfig: { temperature: 0, maxOutputTokens: 8192 },
      }),
    });
    const payload = await response.json().catch(() => ({})) as {
      candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
      error?: { message?: string };
    };
    if (!response.ok) {
      const safeError = (payload.error?.message || `HTTP ${response.status}`)
        .split(env.geminiApiKey).join('[redacted]');
      throw new Error(`Gemini OCR request failed: ${safeError}`);
    }
    const text = payload.candidates?.[0]?.content?.parts
      ?.map((part) => part.text || '')
      .join('')
      .trim();
    if (!text) throw new Error('Gemini OCR returned an empty page.');
    return text;
  }
}
