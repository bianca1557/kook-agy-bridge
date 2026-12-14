import dns from 'node:dns/promises';
import { isBlockedIpAddress } from './media.mjs';

const MAX_FETCH_BYTES = 512 * 1024;
const DEFAULT_MAX_CHARS = 25_000;
const DEFAULT_TIMEOUT_MS = 15_000;
const ALLOWED_PORTS = new Set(['', '80', '443', '8080', '8443']);
const BLOCKED_CONTENT_TYPE_RE = /^(?:image\/|video\/|audio\/|application\/(?:octet-stream|pdf|zip|gzip|x-rar|x-7z|msword|vnd\.))/i;

function decodeHtmlEntities(str) {
  return String(str ?? '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&quot;/gi, '"')
    .replace(/&#34;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&apos;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&amp;/gi, '&')
    .replace(/&#(\d+);/g, (_m, dec) => {
      const code = Number(dec);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    })
    .replace(/&#x([0-9a-f]+);/gi, (_m, hex) => {
      const code = parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    });
}

export function extractReadableTextFromHtml(html, maxChars = DEFAULT_MAX_CHARS) {
  const raw = String(html ?? '');
  const titleMatch = raw.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const title = titleMatch
    ? decodeHtmlEntities(titleMatch[1]).replace(/\s+/g, ' ').trim().slice(0, 200)
    : '';

  let body = raw
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|noscript|svg|template|iframe)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(?:p|div|section|article|main|header|footer|aside|nav|li|ul|ol|h[1-6]|tr|blockquote|pre|dt|dd)>/gi, '\n')
    .replace(/<(?:hr)\b[^>]*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, ' ');

  body = decodeHtmlEntities(body)
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .split('\n')
    .map((line) => line.replace(/[ \t\f\v]+/g, ' ').trim())
    .filter(Boolean)
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  const limit = Math.max(500, Math.min(50_000, Number(maxChars) || DEFAULT_MAX_CHARS));
  const truncated = body.length > limit;
  const content = truncated ? `${body.slice(0, limit)}…（正文已截断，原提取长度 ${body.length} 字）` : body;
  return { title, content };
}

async function assertSafeWebUrl(rawUrl) {
  const parsed = new URL(String(rawUrl || '').trim());
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error(`不支持的协议: ${parsed.protocol}`);
  }
  if (parsed.username || parsed.password) {
    throw new Error('拒绝携带内嵌凭据的链接');
  }
  if (!ALLOWED_PORTS.has(parsed.port)) {
    throw new Error(`拒绝非常规 Web 端口: ${parsed.port}`);
  }
  const records = await dns.lookup(parsed.hostname, { all: true });
  if (!records || records.length === 0) {
    throw new Error(`域名解析失败: ${parsed.hostname}`);
  }
  for (const rec of records) {
    if (isBlockedIpAddress(rec.address)) {
      throw new Error(`SSRF 拦截：拒绝访问内网/本机地址 (${rec.address})`);
    }
  }
  return parsed;
}

export async function safeWebFetch(rawUrl, { maxChars = DEFAULT_MAX_CHARS, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  let currentUrl = String(rawUrl || '').trim();
  if (!currentUrl) throw new Error('URL 不能为空');

  const deadline = Date.now() + timeoutMs;
  let res = null;
  let finalUrl = currentUrl;
  for (let hop = 0; hop <= 4; hop += 1) {
    const remainMs = deadline - Date.now();
    if (remainMs <= 0) throw new Error('网页请求超时');
    const parsed = await assertSafeWebUrl(currentUrl);
    finalUrl = parsed.toString();
    res = await fetch(finalUrl, {
      method: 'GET',
      redirect: 'manual',
      signal: AbortSignal.timeout(remainMs),
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        Accept: 'text/html,application/xhtml+xml,text/plain,text/markdown,application/json;q=0.9,*/*;q=0.5',
        'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
      },
    });
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('location');
      if (!loc) throw new Error('重定向缺少目标地址');
      if (hop === 4) throw new Error('重定向次数过多');
      currentUrl = new URL(loc, parsed).toString();
      continue;
    }
    break;
  }

  if (!res || !res.ok) {
    throw new Error(`网页请求失败 HTTP ${res?.status ?? '?'}`);
  }

  const contentType = String(res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
  if (contentType && BLOCKED_CONTENT_TYPE_RE.test(contentType)) {
    throw new Error(`不支持抓取二进制/媒体资源 (${contentType})`);
  }

  const chunks = [];
  let total = 0;
  for await (const chunk of res.body) {
    total += chunk.length;
    if (total > MAX_FETCH_BYTES) {
      const keep = Math.max(0, MAX_FETCH_BYTES - (total - chunk.length));
      if (keep > 0) chunks.push(chunk.subarray(0, keep));
      break;
    }
    chunks.push(chunk);
  }
  const rawText = Buffer.concat(chunks).toString('utf8');
  const limit = Math.max(500, Math.min(50_000, Number(maxChars) || DEFAULT_MAX_CHARS));

  const looksHtml = contentType.includes('html') || /^\s*<(?:!doctype|html|head|body)\b/i.test(rawText);
  if (looksHtml) {
    const { title, content } = extractReadableTextFromHtml(rawText, limit);
    return {
      url: finalUrl,
      contentType: contentType || 'text/html',
      ...(title ? { title } : {}),
      content,
    };
  }

  const trimmed = rawText.trim();
  const content = trimmed.length > limit
    ? `${trimmed.slice(0, limit)}…（内容已截断，原文 ${trimmed.length} 字）`
    : trimmed;
  return {
    url: finalUrl,
    contentType: contentType || 'text/plain',
    content,
  };
}
