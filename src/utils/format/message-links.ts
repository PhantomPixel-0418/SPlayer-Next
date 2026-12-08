export type MessageTextPart = { type: "text"; value: string } | { type: "link"; value: string };

const MESSAGE_URL_PATTERN = /https?:\/\/[^\s<>"']+/giu;
const TRAILING_PUNCTUATION_PATTERN = /[\]),.!?;:，。！？；：、）】》}”’…]+$/u;
const CLOSING_BRACKET_OPENERS: Record<string, string> = {
  ")": "(",
  "]": "[",
  "}": "{",
};

/**
 * 去掉链接末尾标点，但保留与链接内左括号配对的右括号
 * @param value - 候选链接
 * @returns 清理后的链接
 */
const trimTrailingPunctuation = (value: string): string => {
  const bracketBalances: Record<string, number> = {};
  for (const char of value) {
    if (char === "(") bracketBalances[")"] = (bracketBalances[")"] ?? 0) + 1;
    else if (char === "[") bracketBalances["]"] = (bracketBalances["]"] ?? 0) + 1;
    else if (char === "{") bracketBalances["}"] = (bracketBalances["}"] ?? 0) + 1;
    else if (char in CLOSING_BRACKET_OPENERS) {
      bracketBalances[char] = (bracketBalances[char] ?? 0) - 1;
    }
  }

  let end = value.length;
  while (end > 0) {
    const trailing = value[end - 1];
    if (!TRAILING_PUNCTUATION_PATTERN.test(trailing)) break;
    const isClosingBracket = trailing in CLOSING_BRACKET_OPENERS;
    if (isClosingBracket && (bracketBalances[trailing] ?? 0) >= 0) break;
    if (isClosingBracket) bracketBalances[trailing] += 1;
    end -= 1;
  }
  return value.slice(0, end);
};

/**
 * 将私信正文拆分为普通文本与 HTTP(S) 链接
 * @param text - 私信正文
 * @returns 保持原始顺序的文本片段
 */
export const splitMessageLinks = (text: string): MessageTextPart[] => {
  const parts: MessageTextPart[] = [];
  let cursor = 0;

  const pushText = (value: string): void => {
    if (!value) return;
    const previous = parts.at(-1);
    if (previous?.type === "text") previous.value += value;
    else parts.push({ type: "text", value });
  };

  for (const match of text.matchAll(MESSAGE_URL_PATTERN)) {
    const start = match.index;
    if (start === undefined) continue;
    const candidate = match[0];
    const url = trimTrailingPunctuation(candidate);
    if (!url) continue;

    pushText(text.slice(cursor, start));
    parts.push({ type: "link", value: url });
    pushText(candidate.slice(url.length));
    cursor = start + candidate.length;
  }

  pushText(text.slice(cursor));
  return parts.length > 0 ? parts : [{ type: "text", value: text }];
};
