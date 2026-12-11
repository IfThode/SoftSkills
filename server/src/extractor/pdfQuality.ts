export interface PdfQualityResult {
  score: number;
  needsOcr: boolean;
  reasons: string[];
}

export function assessPdfPageQuality(
  markdown: string,
  expectedLanguageHint: string = ''
): PdfQualityResult {
  const text = markdown.replace(/<!--[^]*?-->/g, '').trim();
  const chars = Array.from(text);
  const meaningful = chars.filter((char) => /[\p{L}\p{N}]/u.test(char));
  const garbage = chars.filter((char) =>
    /[\uFFFD\uE000-\uF8FF\u0000-\u0008\u000B\u000C\u000E-\u001F]/u.test(char)
  ).length + (text.match(/ï¿½/g)?.length || 0);
  const reasons: string[] = [];

  if (meaningful.length < 100) reasons.push('fewer than 100 meaningful characters');
  if (chars.length > 0 && garbage / chars.length > 0.1) {
    reasons.push('more than 10% replacement, private-use, or control characters');
  }

  const hint = expectedLanguageHint.toLowerCase();
  const expectedEthiopic = /amharic|ethiopic|ethiopia|አማርኛ|ትግርኛ/.test(hint);
  const expectedArabic = /arabic|العربية|عربي/.test(hint);
  const letterCount = Math.max(1, chars.filter((char) => /\p{L}/u.test(char)).length);
  const ethiopicCount = chars.filter((char) => /[\u1200-\u137F]/u.test(char)).length;
  const arabicCount = chars.filter((char) => /[\u0600-\u06FF\u0750-\u077F]/u.test(char)).length;

  if (expectedEthiopic && ethiopicCount / letterCount < 0.03) {
    reasons.push('text has almost no Ethiopic script for the expected language');
  }
  if (expectedArabic && arabicCount / letterCount < 0.03) {
    reasons.push('text has almost no Arabic script for the expected language');
  }
  if (
    expectedArabic &&
    meaningful.length >= 100 &&
    arabicCount / letterCount < 0.15 &&
    chars.filter((char) => /[A-Za-z]/.test(char)).length / letterCount > 0.5
  ) {
    reasons.push('possible reversed or scrambled RTL text');
  }

  const score = Math.max(
    0,
    Math.min(1, meaningful.length / 300) * (1 - Math.min(1, garbage / Math.max(1, chars.length)))
  );
  return { score, needsOcr: reasons.length > 0, reasons };
}

export function splitTelegramText(text: string, maxLength: number = 4096): string[] {
  const normalized = text.replace(/\r\n/g, '\n').trim();
  if (!normalized) return [];
  const chunks: string[] = [];
  let current = '';

  const appendPiece = (piece: string) => {
    const candidate = current ? `${current}\n${piece}` : piece;
    if (candidate.length <= maxLength) {
      current = candidate;
      return;
    }
    if (current) chunks.push(current);
    current = '';
    if (piece.length <= maxLength) {
      current = piece;
      return;
    }
    // Prefer a whitespace boundary; long unbroken tokens are split only as a last resort.
    let rest = piece;
    while (rest.length > maxLength) {
      let cut = rest.lastIndexOf(' ', maxLength);
      if (cut < 1) {
        throw new Error(`A single word exceeds Telegram's ${maxLength}-character text limit.`);
      }
      chunks.push(rest.slice(0, cut));
      rest = rest.slice(cut).trimStart();
    }
    current = rest;
  };

  for (const paragraph of normalized.split(/\n{2,}/)) {
    if (paragraph.length <= maxLength) {
      appendPiece(paragraph);
      continue;
    }
    for (const line of paragraph.split('\n')) {
      if (line.length <= maxLength) {
        appendPiece(line);
        continue;
      }
      const words = line.split(/\s+/);
      let segment = '';
      for (const word of words) {
        const next = segment ? `${segment} ${word}` : word;
        if (next.length > maxLength) {
          appendPiece(segment);
          segment = word;
        } else {
          segment = next;
        }
      }
      if (segment) appendPiece(segment);
    }
  }
  if (current) chunks.push(current);
  return chunks;
}
