/**
 * Plain-text sanitization and KMarkdown literal escaping for KOOK.
 *
 * KOOK's /api/v3/message/update only supports type=9 (KMarkdown) and type=10 (Card),
 * not type=1 (plain text). To get 100% literal plain text + Unicode emojis AND support
 * in-place editing of "思考中…", we:
 *   1) Strip Markdown syntax into clean plain text while preserving Unicode emojis.
 *   2) Redact any accidental secret token or local filesystem path.
 *   3) Split long text cleanly before escaping.
 *   4) Escape KMarkdown metacharacters so KOOK renders the message as pure literal text.
 */

export function stripMarkdownToPlainText(input) {
  let s = String(input ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');

  // Remove fenced code block delimiters (```lang ... ```), preserving inner code lines
  s = s.replace(/^[ \t]*```[a-zA-Z0-9_+#.-]*[ \t]*$/gm, '');
  s = s.replace(/^[ \t]*~~~[a-zA-Z0-9_+#.-]*[ \t]*$/gm, '');

  // Remove Markdown images pointing to local paths or file:// URIs
  s = s.replace(/!\[[^\]]*\]\((?:file:\/\/|[A-Za-z]:[\\/])[^\s)]+\)/gi, '');

  // Markdown images ![alt](url) -> url
  s = s.replace(/!\[([^\]]*)\]\((https?:\/\/[^\s)]+)\)/g, (_m, _alt, url) => url);

  // Markdown links pointing to file:// URIs -> label (or empty if label looks like a local image path/filename)
  s = s.replace(/\[([^\]]+)\]\(file:\/\/[^\s)]+\)/gi, (_m, label) => {
    const cleanLabel = String(label || '').trim();
    if (!cleanLabel || /[\\/]|\.(?:png|jpe?g|webp|gif)$/i.test(cleanLabel)) return '';
    return cleanLabel;
  });

  // Markdown links [label](url) -> label (url) or url
  s = s.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, (_m, label, url) => {
    const cleanLabel = String(label || '').trim();
    const cleanUrl = String(url || '').trim();
    if (!cleanLabel || cleanLabel === cleanUrl) return cleanUrl;
    return `${cleanLabel} (${cleanUrl})`;
  });

  // Process line-by-line for headings, lists, blockquotes, horizontal rules, and tables
  const lines = s.split('\n');
  const outLines = [];
  for (let line of lines) {
    // Drop pure horizontal rules
    if (/^\s*(?:[-*_]\s*){3,}$/.test(line)) {
      continue;
    }
    // Drop Markdown table alignment separator rows (e.g. | --- | :---: |)
    if (/^\s*\|?(?:\s*:?-{2,}:?\s*\|)+\s*:?-{2,}:?\s*\|?\s*$/.test(line)) {
      continue;
    }
    // Simplify Markdown table rows: | a | b | -> a | b
    if (/^\s*\|.+\|\s*$/.test(line)) {
      line = line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim()).join(' | ');
    }
    // Strip ATX headings (# Title -> Title)
    line = line.replace(/^\s*#{1,6}\s+/, '');
    // Strip blockquote prefix (> text -> text)
    line = line.replace(/^\s*(?:>\s?)+/, '');
    // Convert unordered bullet markers (- item / * item -> • item)
    line = line.replace(/^(\s*)[*-]\s+/, '$1• ');
    outLines.push(line);
  }
  s = outLines.join('\n');

  // Inline formatting: code, bold, italic, strikethrough
  s = s.replace(/`([^`\n]+)`/g, '$1');
  s = s.replace(/\*\*([^*\n]+)\*\*/g, '$1');
  s = s.replace(/__([^_\n]+)__/g, '$1');
  s = s.replace(/~~([^~\n]+)~~/g, '$1');
  s = s.replace(/(^|[\s(（【「])\*([^*\n]+)\*(?=[\s.,!?;:，。！？；：)）】」]|$)/g, '$1$2');

  // Collapse 3+ consecutive newlines to 2
  s = s.replace(/\n{3,}/g, '\n\n');
  return s.trim();
}

export function redactSensitiveOutbound(text, botToken = '') {
  let s = String(text ?? '');
  const tok = String(botToken || '').trim();
  if (tok.length >= 8) {
    s = s.split(tok).join('[REDACTED]');
  }
  // Redact local Windows sensitive paths (file:// URIs and Users / ProgramData / Windows / AppData)
  s = s.replace(/file:\/\/\/[A-Za-z]:\/(?:Users|ProgramData|Windows|AppData)(?:\/[^\s"'<>|)\]]*)*/gi, '[本地路径已隐藏]');
  s = s.replace(/[A-Za-z]:\\(?:Users|ProgramData|Windows|AppData)(?:\\[^\s"'<>|)\]]*)*/gi, '[本地路径已隐藏]');
  s = s.replace(/[A-Za-z]:\/(?:Users|ProgramData|Windows|AppData)(?:\/[^\s"'<>|)\]]*)*/gi, '[本地路径已隐藏]');
  return s;
}

export function cleanReplyWhenImagesAttached(safePlainText) {
  let s = String(safePlainText ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const lines = s.split('\n');
  const kept = [];
  for (const line of lines) {
    const trimmed = line.trim();
    // Drop lines that are purely local-path placeholders or "文件路径：[本地路径已隐藏]" boilerplate
    if (/^(?:[•\-*]\s*)?(?:(?:文件|图片|保存|输出)?路径|File\s*Path|Path|Saved(?:\s+at|\s+to)?)?\s*[:：]?\s*\[本地路径已隐藏\][。！!.，,]?$/i.test(trimmed)) {
      continue;
    }
    kept.push(line);
  }
  s = kept.join('\n').replace(/\n{3,}/g, '\n\n').trim();
  if (!s || s === '(模型未返回内容)' || s === '(空回复)') {
    return '';
  }
  return s;
}

export function escapeKMarkdownLiteral(plainText) {
  return String(plainText ?? '').replace(/([\\*~`\[\]()>])/g, '\\$1');
}

function adjustSurrogateBoundary(str, idx) {
  if (idx <= 0 || idx >= str.length) return idx;
  const prev = str.charCodeAt(idx - 1);
  // If idx lands right after a high surrogate (0xD800..0xDBFF), back up 1 code unit so emoji is never split
  if (prev >= 0xd800 && prev <= 0xdbff) {
    return idx - 1;
  }
  return idx;
}

export function splitPlainChunks(text, maxChars = 2800) {
  const s = String(text ?? '').trim();
  if (!s) return ['(空回复)'];
  if (s.length <= maxChars) return [s];

  const chunks = [];
  let remaining = s;
  while (remaining.length > maxChars) {
    let cut = remaining.lastIndexOf('\n\n', maxChars);
    if (cut < Math.floor(maxChars * 0.4)) {
      cut = remaining.lastIndexOf('\n', maxChars);
    }
    if (cut < Math.floor(maxChars * 0.4)) {
      cut = adjustSurrogateBoundary(remaining, maxChars);
    }
    if (cut <= 0) cut = Math.min(remaining.length, maxChars);
    const piece = remaining.slice(0, cut).trim();
    if (piece) chunks.push(piece);
    remaining = remaining.slice(cut).trim();
  }
  if (remaining) chunks.push(remaining);
  return chunks.length > 0 ? chunks : ['(空回复)'];
}

/**
 * Splits plain text into KMarkdown-escaped chunks guaranteed to stay within `maxEscapedLen`
 * while preserving paragraph/line boundaries and never bisecting UTF-16 surrogate pairs (emojis).
 */
export function splitEscapedKMarkdownChunks(plainText, maxEscapedLen = 2800) {
  const s = String(plainText ?? '').trim();
  if (!s) return [escapeKMarkdownLiteral('(空回复)')];
  const escapedAll = escapeKMarkdownLiteral(s);
  if (escapedAll.length <= maxEscapedLen) return [escapedAll];

  const chunks = [];
  let remaining = s;
  while (remaining.length > 0) {
    if (escapeKMarkdownLiteral(remaining).length <= maxEscapedLen) {
      chunks.push(escapeKMarkdownLiteral(remaining));
      break;
    }
    // Find max plain prefix index whose escaped form fits within maxEscapedLen
    let escapedLen = 0;
    let limitIdx = 0;
    for (let i = 0; i < remaining.length; ) {
      const cp = remaining.codePointAt(i);
      const step = cp > 0xffff ? 2 : 1;
      const ch = remaining.slice(i, i + step);
      const addLen = step === 1 && /[\\*~`\[\]()>]/.test(ch) ? 2 : step;
      if (escapedLen + addLen > maxEscapedLen) break;
      escapedLen += addLen;
      i += step;
      limitIdx = i;
    }
    if (limitIdx <= 0) {
      const cp = remaining.codePointAt(0);
      limitIdx = cp > 0xffff ? 2 : 1;
    }

    let cut = remaining.lastIndexOf('\n\n', limitIdx);
    if (cut < Math.floor(limitIdx * 0.4)) {
      cut = remaining.lastIndexOf('\n', limitIdx);
    }
    if (cut < Math.floor(limitIdx * 0.4)) {
      cut = adjustSurrogateBoundary(remaining, limitIdx);
    }
    if (cut <= 0) cut = limitIdx;

    const piece = remaining.slice(0, cut).trim();
    if (piece) chunks.push(escapeKMarkdownLiteral(piece));
    remaining = remaining.slice(cut).trim();
  }
  return chunks.length > 0 ? chunks : [escapeKMarkdownLiteral('(空回复)')];
}
