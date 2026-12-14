import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';

const MAX_IMAGES_PER_MESSAGE = 4;
const MAX_FILES_PER_MESSAGE = 3;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const IMAGE_DOWNLOAD_TIMEOUT_MS = 15_000;
const MEDIA_MAX_AGE_MS = 2 * 60 * 60 * 1000;
const MEDIA_MAX_FILES = 60;

const KOOK_IMG_URL_RE = /https?:\/\/img\.(?:kookapp\.cn|kaiheila\.cn)\/[^\s)\]"'<>]+/gi;
const IMAGE_EXT_RE = /\.(png|jpe?g|webp|gif)(?:$|\?)/i;

function pushUniqueUrl(list, url) {
  const clean = String(url ?? '').trim();
  if (!clean || !/^https?:\/\//i.test(clean)) return;
  if (!list.includes(clean) && list.length < MAX_IMAGES_PER_MESSAGE) {
    list.push(clean);
  }
}

function pushUniqueFile(list, { url, name = '', size = 0 } = {}) {
  const cleanUrl = String(url ?? '').trim();
  if (!cleanUrl || !/^https?:\/\//i.test(cleanUrl)) return;
  if (list.some((item) => item.url === cleanUrl) || list.length >= MAX_FILES_PER_MESSAGE) return;
  const cleanName = String(name || '').trim() || path.basename(cleanUrl.split('?')[0]) || 'file';
  list.push({
    url: cleanUrl,
    name: cleanName,
    size: Number.isFinite(Number(size)) ? Number(size) : 0,
  });
}

function walkCardNode(node, textParts, imageUrls, files) {
  if (!node) return;
  if (Array.isArray(node)) {
    for (const item of node) walkCardNode(item, textParts, imageUrls, files);
    return;
  }
  if (typeof node !== 'object') return;

  const t = String(node.type || '').toLowerCase();
  if (t === 'image' && typeof node.src === 'string') {
    pushUniqueUrl(imageUrls, node.src);
    return;
  }
  if (t === 'file' && typeof node.src === 'string') {
    const fileName = String(node.title || node.name || '').trim();
    if (IMAGE_EXT_RE.test(fileName) || IMAGE_EXT_RE.test(node.src)) {
      pushUniqueUrl(imageUrls, node.src);
    } else {
      pushUniqueFile(files, { url: node.src, name: fileName, size: node.size });
    }
    return;
  }
  if ((t === 'plain-text' || t === 'kmarkdown') && typeof node.content === 'string') {
    const c = node.content.trim();
    if (c) textParts.push(c);
    return;
  }

  if (node.text) walkCardNode(node.text, textParts, imageUrls, files);
  if (node.accessory) walkCardNode(node.accessory, textParts, imageUrls, files);
  if (Array.isArray(node.modules)) walkCardNode(node.modules, textParts, imageUrls, files);
  if (Array.isArray(node.elements)) walkCardNode(node.elements, textParts, imageUrls, files);
  if (Array.isArray(node.fields)) walkCardNode(node.fields, textParts, imageUrls, files);
}

/**
 * Extracts text, image URLs, and file attachments from KOOK incoming message event payload `d`.
 * Supports:
 * - type 1: plain text
 * - type 2: single image
 * - type 4: file attachment
 * - type 9: KMarkdown (including embedded KOOK image URLs)
 * - type 10: Card message (mixed text + images + file modules)
 */
export function extractKookMessageContent(d) {
  const msgType = Number(d?.type);
  const rawContent = String(d?.content ?? '');
  const extra = d?.extra && typeof d.extra === 'object' ? d.extra : {};
  const attachments = extra?.attachments ?? d?.attachments;
  const kmarkdown = extra?.kmarkdown ?? d?.kmarkdown;
  const imageUrls = [];
  const files = [];

  if (attachments?.type === 'image' && attachments.url) {
    pushUniqueUrl(imageUrls, attachments.url);
  } else if (attachments?.type === 'file' && attachments.url) {
    const attName = String(attachments.name || '').trim();
    if (IMAGE_EXT_RE.test(attName) || IMAGE_EXT_RE.test(attachments.url)) {
      pushUniqueUrl(imageUrls, attachments.url);
    } else {
      pushUniqueFile(files, { url: attachments.url, name: attName, size: attachments.size });
    }
  }

  if (msgType === 1) {
    return { text: rawContent.trim(), imageUrls, files };
  }

  if (msgType === 2) {
    pushUniqueUrl(imageUrls, attachments?.url || rawContent);
    return { text: '', imageUrls, files };
  }

  if (msgType === 4) {
    const fileUrl = String(attachments?.url || rawContent).trim();
    const fileName = String(attachments?.name || '').trim();
    if (fileUrl) {
      if (IMAGE_EXT_RE.test(fileName) || IMAGE_EXT_RE.test(fileUrl)) {
        pushUniqueUrl(imageUrls, fileUrl);
      } else {
        pushUniqueFile(files, { url: fileUrl, name: fileName, size: attachments?.size });
      }
    }
    return { text: '', imageUrls, files };
  }

  if (msgType === 9) {
    let text = String(kmarkdown?.raw_content ?? rawContent);
    // Extract any embedded KOOK image links
    for (const m of rawContent.matchAll(KOOK_IMG_URL_RE)) {
      pushUniqueUrl(imageUrls, m[0]);
    }
    // Remove raw Markdown image syntax pointing to extracted KOOK images
    text = text.replace(/!\[[^\]]*\]\((https?:\/\/img\.(?:kookapp\.cn|kaiheila\.cn)\/[^\s)]+)\)/gi, '');
    // Clean KOOK mention / channel control tags if raw_content wasn't stripped
    text = text.replace(/\(met\)\d+\(met\)/g, '').replace(/\(chn\)\d+\(chn\)/g, '');
    return { text: text.trim(), imageUrls, files };
  }

  if (msgType === 10) {
    const textParts = [];
    try {
      const parsed = JSON.parse(rawContent);
      walkCardNode(parsed, textParts, imageUrls, files);
    } catch {
      // Fallback: scan for KOOK image URLs in raw content
      for (const m of rawContent.matchAll(KOOK_IMG_URL_RE)) {
        pushUniqueUrl(imageUrls, m[0]);
      }
    }
    const text = textParts.join('\n').replace(/\(met\)\d+\(met\)/g, '').trim();
    return { text, imageUrls, files };
  }

  return { text: '', imageUrls: [], files: [] };
}

export function extractKookQuoteInfo(d) {
  const extra = d?.extra && typeof d.extra === 'object' ? d.extra : {};
  const q = (extra?.quote && typeof extra.quote === 'object')
    ? extra.quote
    : (d?.quote && typeof d.quote === 'object' ? d.quote : null);
  if (!q) return null;

  const quoteId = String(q.rong_id || q.id || q.msg_id || '').trim();
  const authorId = String(q.author?.id || '').trim();
  const authorName = String(q.author?.nickname || q.author?.username || '群成员').trim();
  const { text, imageUrls, files } = extractKookMessageContent(q);
  return {
    quoteId,
    authorId,
    authorName,
    text,
    imageUrls,
    files,
  };
}

function isPrivateOrReservedIpv4(ip) {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  if (a >= 224) return true; // Multicast / reserved
  return false;
}

function expandIpv6ToHextets(ipStr) {
  let s = String(ipStr || '').trim().toLowerCase();
  const zoneIdx = s.indexOf('%');
  if (zoneIdx >= 0) s = s.slice(0, zoneIdx);
  if (!s.includes(':')) return null;

  // Handle trailing dotted IPv4 embedded in IPv6 (e.g. ::ffff:127.0.0.1 or 64:ff9b::10.0.0.1)
  const lastColon = s.lastIndexOf(':');
  const tail = s.slice(lastColon + 1);
  if (tail.includes('.')) {
    const octets = tail.split('.').map(Number);
    if (octets.length !== 4 || octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    s = `${s.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const parts = s.split('::');
  if (parts.length > 2) return null;
  const left = parts[0] ? parts[0].split(':') : [];
  const right = parts.length === 2 && parts[1] ? parts[1].split(':') : [];
  const missing = parts.length === 2 ? 8 - (left.length + right.length) : 0;
  if (missing < 0 || (parts.length === 1 && left.length !== 8)) return null;

  const full = [...left, ...Array(missing).fill('0'), ...right];
  if (full.length !== 8) return null;
  const hextets = full.map((h) => (/^[0-9a-f]{1,4}$/.test(h) ? parseInt(h, 16) : -1));
  return hextets.some((n) => n < 0) ? null : hextets;
}

export function isBlockedIpAddress(ip) {
  const s = String(ip || '').trim().toLowerCase();
  if (!s) return true;
  const ver = net.isIP(s);
  if (ver === 4) return isPrivateOrReservedIpv4(s);
  if (ver === 6) {
    const h = expandIpv6ToHextets(s);
    if (!h) return true;
    const allZero6 = h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0;
    // :: (unspecified) and ::1 (loopback)
    if (allZero6 && h[6] === 0 && (h[7] === 0 || h[7] === 1)) return true;
    // ::ffff:0:0/96 (IPv4-mapped) or ::0:0/96 (IPv4-compatible) -> validate embedded IPv4
    if ((h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0 && (h[5] === 0xffff || h[5] === 0))) {
      const v4 = `${(h[6] >> 8) & 0xff}.${h[6] & 0xff}.${(h[7] >> 8) & 0xff}.${h[7] & 0xff}`;
      return isPrivateOrReservedIpv4(v4);
    }
    // 64:ff9b::/96 (NAT64 well-known prefix) -> validate embedded IPv4
    if (h[0] === 0x0064 && h[1] === 0xff9b && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0) {
      const v4 = `${(h[6] >> 8) & 0xff}.${h[6] & 0xff}.${(h[7] >> 8) & 0xff}.${h[7] & 0xff}`;
      return isPrivateOrReservedIpv4(v4);
    }
    // 100::/64 (discard-only)
    if (h[0] === 0x0100 && h[1] === 0 && h[2] === 0 && h[3] === 0) return true;
    // 2001:db8::/32 (documentation)
    if (h[0] === 0x2001 && h[1] === 0x0db8) return true;
    // fc00::/7 (ULA)
    if ((h[0] & 0xfe00) === 0xfc00) return true;
    // fe80::/10 (link-local) and fec0::/10 (deprecated site-local)
    if ((h[0] & 0xffc0) === 0xfe80 || (h[0] & 0xffc0) === 0xfec0) return true;
    // ff00::/8 (multicast)
    if ((h[0] & 0xff00) === 0xff00) return true;
    return false;
  }
  return true;
}

const KOOK_CDN_HOST_RE = /(?:^|\.)(?:kookapp\.cn|kaiheila\.cn)$/i;

export function isOfficialKookCdnHost(hostname) {
  return KOOK_CDN_HOST_RE.test(String(hostname || '').trim().toLowerCase());
}

export function stripUrlQuery(rawUrl) {
  const s = String(rawUrl || '').trim();
  if (!s) return '';
  try {
    const u = new URL(s);
    return `${u.origin}${u.pathname}`;
  } catch {
    return s.split('?')[0].split('#')[0];
  }
}

function detectImageExt(buf) {
  if (!buf || buf.length < 12) return '';
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return '.png';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return '.jpg';
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38) return '.gif';
  if (
    buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46
    && buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50
  ) {
    return '.webp';
  }
  return '';
}

export function pruneOldMedia(mediaDir) {
  try {
    if (!fs.existsSync(mediaDir)) return;
    const now = Date.now();
    const entries = fs.readdirSync(mediaDir)
      .map((name) => {
        const full = path.join(mediaDir, name);
        try {
          const st = fs.statSync(full);
          return st.isFile() ? { full, mtimeMs: st.mtimeMs } : null;
        } catch {
          return null;
        }
      })
      .filter(Boolean)
      .sort((a, b) => a.mtimeMs - b.mtimeMs);

    for (let i = 0; i < entries.length; i++) {
      const tooOld = now - entries[i].mtimeMs > MEDIA_MAX_AGE_MS;
      const tooMany = entries.length - i > MEDIA_MAX_FILES;
      if (tooOld || tooMany) {
        try { fs.unlinkSync(entries[i].full); } catch {}
      }
    }
  } catch {}
}

function extToMime(ext) {
  switch (String(ext || '').toLowerCase()) {
    case '.jpg':
    case '.jpeg':
      return 'image/jpeg';
    case '.gif':
      return 'image/gif';
    case '.webp':
      return 'image/webp';
    default:
      return 'image/png';
  }
}

export async function assertSafePublicUrl(rawUrl, { requireKookCdn = false } = {}) {
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error(`不支持的链接协议: ${parsed.protocol}`);
  }
  if (parsed.username || parsed.password) {
    throw new Error('拒绝携带内嵌凭据的链接');
  }
  if (parsed.port && !['80', '443'].includes(parsed.port)) {
    throw new Error(`拒绝非常规端口链接: ${parsed.port}`);
  }
  if (requireKookCdn && !isOfficialKookCdnHost(parsed.hostname)) {
    throw new Error(`拒绝非 KOOK 官方附件域名: ${parsed.hostname}`);
  }
  const records = await dns.lookup(parsed.hostname, { all: true });
  if (!records || records.length === 0) {
    throw new Error(`域名解析失败: ${parsed.hostname}`);
  }
  for (const rec of records) {
    if (isBlockedIpAddress(rec.address)) {
      throw new Error(`SSRF 拦截：拒绝访问内网/保留地址 (${rec.address})`);
    }
  }
  return parsed;
}

const IMAGE_FETCH_HEADERS = Object.freeze({
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  Accept: 'image/webp,image/png,image/jpeg,image/gif,*/*;q=0.8',
});

export async function fetchSafeImageBuffer(
  urlStr,
  { maxBytes = MAX_IMAGE_BYTES, timeoutMs = IMAGE_DOWNLOAD_TIMEOUT_MS, requireKookCdn = false } = {},
) {
  let currentUrl = String(urlStr || '').trim();
  if (!currentUrl) throw new Error('图片链接为空');

  const deadline = Date.now() + timeoutMs;
  let res = null;
  for (let hop = 0; hop <= 3; hop += 1) {
    const remainMs = deadline - Date.now();
    if (remainMs <= 0) throw new Error('图片下载超时');
    const parsed = await assertSafePublicUrl(currentUrl, { requireKookCdn });
    res = await fetch(parsed.toString(), {
      method: 'GET',
      redirect: 'manual',
      signal: AbortSignal.timeout(remainMs),
      headers: IMAGE_FETCH_HEADERS,
    });
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('location');
      if (!loc) throw new Error('图片重定向缺少目标地址');
      if (hop === 3) throw new Error('图片重定向次数过多');
      currentUrl = new URL(loc, parsed).toString();
      continue;
    }
    break;
  }

  if (!res || !res.ok) {
    throw new Error(`下载图片失败 HTTP ${res?.status ?? '?'}`);
  }

  const chunks = [];
  let total = 0;
  for await (const chunk of res.body) {
    total += chunk.length;
    if (total > maxBytes) {
      throw new Error('图片超过 10MB 大小上限');
    }
    chunks.push(chunk);
  }
  const buffer = Buffer.concat(chunks, total);
  const ext = detectImageExt(buffer);
  if (!ext) {
    throw new Error('下载内容不是受支持的图片格式 (PNG/JPG/GIF/WEBP)');
  }
  return { buffer, ext, mime: extToMime(ext) };
}

export async function downloadSafeImage(urlStr, mediaDir) {
  const { buffer, ext } = await fetchSafeImageBuffer(urlStr, { requireKookCdn: true });
  fs.mkdirSync(mediaDir, { recursive: true });
  pruneOldMedia(mediaDir);
  const filename = `${Date.now()}-${crypto.randomBytes(4).toString('hex')}${ext}`;
  const filePath = path.join(mediaDir, filename);
  fs.writeFileSync(filePath, buffer);
  return filePath;
}
