import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { assertSafePublicUrl, pruneOldMedia } from './media.mjs';

export const MAX_INCOMING_FILE_BYTES = 10 * 1024 * 1024; // 10MB
export const MAX_INCOMING_FILES_PER_TURN = 3;
export const MAX_EXTRACTED_TEXT_CHARS = 80_000;

const FILE_DOWNLOAD_TIMEOUT_MS = 25_000;
const MAX_ZIP_ENTRIES = 500;
const MAX_ZIP_ENTRY_UNCOMPRESSED = 15 * 1024 * 1024;
const MAX_ZIP_TOTAL_UNCOMPRESSED = 30 * 1024 * 1024;

export const IMAGE_FILE_EXT_RE = /\.(png|jpe?g|webp|gif)$/i;
export const DIRECT_TEXT_EXT_RE = /\.(txt|md|markdown|json|jsonl|csv|tsv|xml|ya?ml|toml|ini|cfg|conf|log|html?|css|svg|m?js|cjs|tsx?|jsx|py|java|c|cpp|h|hpp|cs|go|rs|rb|php|sql)$/i;
export const ALLOWED_MEDIA_READ_EXT_RE = /\.(png|jpe?g|webp|gif|pdf|txt|md|markdown|json|jsonl|csv|tsv|xml|ya?ml|toml|ini|cfg|conf|log|html?|css|svg|m?js|cjs|tsx?|jsx|py|java|c|cpp|h|hpp|cs|go|rs|rb|php|sql)$/i;

const FILE_FETCH_HEADERS = Object.freeze({
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  Accept: '*/*',
});

function decodeXmlEntities(str) {
  return String(str || '').replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (full, ent) => {
    const low = ent.toLowerCase();
    if (low === 'amp') return '&';
    if (low === 'lt') return '<';
    if (low === 'gt') return '>';
    if (low === 'quot') return '"';
    if (low === 'apos') return "'";
    if (low.startsWith('#x')) {
      const cp = parseInt(low.slice(2), 16);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
    }
    if (low.startsWith('#')) {
      const cp = parseInt(low.slice(1), 10);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
    }
    return full;
  });
}

function isZipBuffer(buf) {
  return Buffer.isBuffer(buf) && buf.length >= 22
    && buf[0] === 0x50 && buf[1] === 0x4b
    && (buf[2] === 0x03 || buf[2] === 0x05)
    && (buf[3] === 0x04 || buf[3] === 0x06);
}

/**
 * Pure zero-dependency ZIP reader using the Central Directory (supports bit-3 data descriptors)
 * with strict entry-count and decompression byte limits to block ZIP bombs.
 */
export function extractZipEntries(buf, wantedFilter = null) {
  if (!isZipBuffer(buf)) {
    throw new Error('文件不是有效的 Office OpenXML (ZIP) 格式');
  }

  // Locate End of Central Directory (EOCD: 0x06054b50) scanning backwards in last 65KB + 22 bytes
  const minOffset = Math.max(0, buf.length - 65557);
  let eocdOffset = -1;
  for (let i = buf.length - 22; i >= minOffset; i -= 1) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      const commentLen = buf.readUInt16LE(i + 20);
      if (i + 22 + commentLen <= buf.length) {
        eocdOffset = i;
        break;
      }
    }
  }
  if (eocdOffset < 0) {
    throw new Error('压缩包结构损坏（未找到 ZIP 目录索引）');
  }

  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  const cdSize = buf.readUInt32LE(eocdOffset + 12);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);
  if (totalEntries > MAX_ZIP_ENTRIES) {
    throw new Error(`压缩包条目过多（超过 ${MAX_ZIP_ENTRIES} 个）`);
  }
  if (cdOffset + cdSize > buf.length) {
    throw new Error('压缩包目录越界，已拒绝解析');
  }

  const out = new Map();
  let cursor = cdOffset;
  let totalUncompressed = 0;

  for (let i = 0; i < totalEntries; i += 1) {
    if (cursor + 46 > buf.length || buf.readUInt32LE(cursor) !== 0x02014b50) {
      break;
    }
    const method = buf.readUInt16LE(cursor + 10);
    const compSize = buf.readUInt32LE(cursor + 20);
    const uncompSize = buf.readUInt32LE(cursor + 24);
    const nameLen = buf.readUInt16LE(cursor + 28);
    const extraLen = buf.readUInt16LE(cursor + 30);
    const commentLen = buf.readUInt16LE(cursor + 32);
    const localOffset = buf.readUInt32LE(cursor + 42);

    const entryName = buf.subarray(cursor + 46, cursor + 46 + nameLen).toString('utf8').replace(/\\/g, '/');
    cursor += 46 + nameLen + extraLen + commentLen;

    if (entryName.endsWith('/')) continue;
    if (wantedFilter && !wantedFilter(entryName)) continue;

    if (uncompSize > MAX_ZIP_ENTRY_UNCOMPRESSED) {
      throw new Error(`压缩包内单文件过大: ${entryName}`);
    }
    if (localOffset + 30 > buf.length || buf.readUInt32LE(localOffset) !== 0x04034b50) {
      throw new Error(`压缩包条目头损坏: ${entryName}`);
    }
    const localNameLen = buf.readUInt16LE(localOffset + 26);
    const localExtraLen = buf.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compSize;
    if (dataEnd > buf.length) {
      throw new Error(`压缩包数据区越界: ${entryName}`);
    }
    const rawSlice = buf.subarray(dataStart, dataEnd);

    let inflated;
    if (method === 0) {
      inflated = Buffer.from(rawSlice);
    } else if (method === 8) {
      inflated = zlib.inflateRawSync(rawSlice, { maxOutputLength: MAX_ZIP_ENTRY_UNCOMPRESSED });
    } else {
      throw new Error(`不支持的 ZIP 压缩方式 (${method}): ${entryName}`);
    }

    totalUncompressed += inflated.length;
    if (totalUncompressed > MAX_ZIP_TOTAL_UNCOMPRESSED) {
      throw new Error('文件解压后体积超过 30MB 安全上限，已中止');
    }
    out.set(entryName, inflated);
  }

  return out;
}

function parseWordXmlText(xml, budget) {
  const src = String(xml || '');
  const parts = [];
  const tokenRe = /<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>|<w:delText(?:\s[^>]*)?>[\s\S]*?<\/w:delText>|<w:(tab|br|cr)(?:\s[^>]*)?\/?>|<\/w:(p|tc|tr)>/gi;
  let m;
  while ((m = tokenRe.exec(src)) !== null) {
    if (budget && budget.remaining <= 0) {
      budget.truncated = true;
      break;
    }
    let piece = '';
    if (m[1] !== undefined) {
      piece = decodeXmlEntities(m[1]);
    } else if (m[2]) {
      const tag = m[2].toLowerCase();
      piece = tag === 'tab' ? '\t' : '\n';
    } else if (m[3]) {
      const endTag = m[3].toLowerCase();
      if (endTag === 'p') piece = '\n';
      else if (endTag === 'tc') piece = ' | ';
      else if (endTag === 'tr') piece = '\n';
    }
    if (!piece) continue;
    if (budget) {
      if (piece.length > budget.remaining) {
        parts.push(piece.slice(0, budget.remaining));
        budget.remaining = 0;
        budget.truncated = true;
        break;
      }
      budget.remaining -= piece.length;
    }
    parts.push(piece);
  }
  return parts
    .join('')
    .replace(/[ \t]*\|[ \t]*\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function extractDocxText(buf, { maxChars = MAX_EXTRACTED_TEXT_CHARS } = {}) {
  const entries = extractZipEntries(buf, (name) => /^word\/(?:document|header\d+|footer\d+|footnotes|endnotes|comments)\.xml$/i.test(name));
  const mainXml = entries.get('word/document.xml');
  if (!mainXml) {
    throw new Error('无效的 .docx 文件（缺少 word/document.xml）');
  }

  const budget = { remaining: maxChars, truncated: false };
  const sections = [];
  const mainText = parseWordXmlText(mainXml.toString('utf8'), budget);
  if (mainText) sections.push(mainText);

  for (const extraName of ['word/footnotes.xml', 'word/endnotes.xml', 'word/comments.xml']) {
    if (budget.remaining <= 0) {
      budget.truncated = true;
      break;
    }
    const raw = entries.get(extraName);
    if (!raw) continue;
    const t = parseWordXmlText(raw.toString('utf8'), budget);
    if (t) {
      const label = extraName.includes('footnote') ? '脚注' : (extraName.includes('endnote') ? '尾注' : '批注');
      sections.push(`\n--- ${label} ---\n${t}`);
    }
  }

  const combined = sections.join('\n').trim() || '（Word 文档正文为空，可能仅包含图片或嵌入对象）';
  if (budget.truncated) {
    return `${combined}\n\n[注：文档内容过长，已截断至前 ${maxChars} 字]`;
  }
  return combined;
}

function colLettersToIndex(letters) {
  let idx = 0;
  for (const ch of String(letters || '').toUpperCase()) {
    const code = ch.charCodeAt(0);
    if (code >= 65 && code <= 90) {
      idx = idx * 26 + (code - 64);
    }
  }
  return Math.max(0, idx - 1);
}

function parseSharedStringsXml(xml) {
  const strings = [];
  const siRe = /<si(?:\s[^>]*)?>([\s\S]*?)<\/si>/gi;
  let m;
  while ((m = siRe.exec(String(xml || ''))) !== null) {
    const inner = m[1];
    const tParts = [];
    const tRe = /<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/gi;
    let tm;
    while ((tm = tRe.exec(inner)) !== null) {
      tParts.push(decodeXmlEntities(tm[1]));
    }
    strings.push(tParts.join(''));
  }
  return strings;
}

function parseWorkbookSheetMeta(workbookXml, relsXml) {
  const relMap = new Map();
  if (relsXml) {
    const relRe = /<Relationship\b([^>]+)\/?>/gi;
    let rm;
    while ((rm = relRe.exec(String(relsXml))) !== null) {
      const attrs = rm[1];
      const id = attrs.match(/\bId="([^"]+)"/i)?.[1];
      const target = attrs.match(/\bTarget="([^"]+)"/i)?.[1];
      if (id && target) {
        const cleanTarget = target.replace(/^\/+/, '').replace(/^xl\//i, '');
        relMap.set(id, `xl/${cleanTarget}`);
      }
    }
  }
  const sheets = [];
  if (workbookXml) {
    const sheetRe = /<sheet\b([^>]+)\/?>/gi;
    let sm;
    while ((sm = sheetRe.exec(String(workbookXml))) !== null) {
      const attrs = sm[1];
      const name = decodeXmlEntities(attrs.match(/\bname="([^"]+)"/i)?.[1] || '');
      const rid = attrs.match(/\br:id="([^"]+)"/i)?.[1];
      const entryPath = (rid && relMap.get(rid)) || '';
      if (entryPath) sheets.push({ name: name || path.basename(entryPath, '.xml'), entryPath });
    }
  }
  return sheets;
}

function parseWorksheetXml(xml, sharedStrings, budget) {
  const lines = [];
  const rowRe = /<row\b[^>]*>([\s\S]*?)<\/row>/gi;
  let rm;
  while ((rm = rowRe.exec(String(xml || ''))) !== null) {
    if (budget && budget.remaining <= 0) {
      budget.truncated = true;
      break;
    }
    const rowInner = rm[1];
    const cells = [];
    // Lazy attrs ([^>]*?) ensures self-closing empty cells (<c r="A1"/>) never swallow the next cell
    const cellRe = /<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/gi;
    let cm;
    let rowCharBudget = budget ? budget.remaining : Infinity;
    while ((cm = cellRe.exec(rowInner)) !== null) {
      const attrs = cm[1] || '';
      const body = cm[2] || '';
      const ref = attrs.match(/\br="([A-Z]+)\d+"/i)?.[1] || '';
      const colIdx = ref ? colLettersToIndex(ref) : cells.length;
      const cellType = (attrs.match(/\bt="([^"]+)"/i)?.[1] || '').toLowerCase();

      let val = '';
      if (body) {
        if (cellType === 's') {
          const idx = Number(body.match(/<v[^>]*>([\s\S]*?)<\/v>/i)?.[1]);
          val = Number.isInteger(idx) && idx >= 0 && idx < sharedStrings.length ? sharedStrings[idx] : '';
        } else if (cellType === 'inlinestr') {
          const tParts = [];
          for (const tm of body.matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/gi)) {
            tParts.push(decodeXmlEntities(tm[1]));
          }
          val = tParts.join('');
        } else if (cellType === 'b') {
          const raw = body.match(/<v[^>]*>([\s\S]*?)<\/v>/i)?.[1]?.trim();
          val = raw === '1' ? 'TRUE' : (raw === '0' ? 'FALSE' : '');
        } else {
          const raw = body.match(/<v[^>]*>([\s\S]*?)<\/v>/i)?.[1];
          val = raw !== undefined ? decodeXmlEntities(raw) : '';
        }
        val = val.replace(/\r?\n/g, ' ').trim();
      }
      if (colIdx < 200) {
        if (val.length > rowCharBudget) {
          val = val.slice(0, Math.max(0, rowCharBudget));
          rowCharBudget = 0;
          if (budget) budget.truncated = true;
          cells[colIdx] = val;
          break;
        }
        rowCharBudget -= val.length + 1;
        cells[colIdx] = val;
      }
    }
    const dense = [];
    for (let i = 0; i < cells.length; i += 1) {
      dense.push(cells[i] ?? '');
    }
    while (dense.length > 0 && dense[dense.length - 1] === '') dense.pop();
    if (dense.some((x) => x !== '')) {
      let line = dense.join('\t');
      if (budget) {
        if (line.length > budget.remaining) {
          line = line.slice(0, budget.remaining);
          budget.remaining = 0;
          budget.truncated = true;
          if (line) lines.push(line);
          break;
        }
        budget.remaining -= line.length + 1;
      }
      lines.push(line);
    }
  }
  return lines.join('\n');
}

export function extractXlsxText(buf, { maxChars = MAX_EXTRACTED_TEXT_CHARS } = {}) {
  const entries = extractZipEntries(
    buf,
    (name) => /^xl\/(?:sharedStrings\.xml|workbook\.xml|_rels\/workbook\.xml\.rels|worksheets\/sheet\d+\.xml)$/i.test(name),
  );

  const sharedStrings = entries.has('xl/sharedStrings.xml')
    ? parseSharedStringsXml(entries.get('xl/sharedStrings.xml').toString('utf8'))
    : [];

  let sheetList = parseWorkbookSheetMeta(
    entries.get('xl/workbook.xml')?.toString('utf8') || '',
    entries.get('xl/_rels/workbook.xml.rels')?.toString('utf8') || '',
  ).filter((s) => entries.has(s.entryPath));

  if (sheetList.length === 0) {
    const fallbackPaths = [...entries.keys()]
      .filter((k) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(k))
      .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
    sheetList = fallbackPaths.map((p, idx) => ({ name: `Sheet${idx + 1}`, entryPath: p }));
  }
  if (sheetList.length === 0) {
    throw new Error('无效的 .xlsx 文件（未找到工作表）');
  }

  const budget = { remaining: maxChars, truncated: false };
  const chunks = [];
  for (const s of sheetList) {
    if (budget.remaining <= 0) {
      budget.truncated = true;
      break;
    }
    const raw = entries.get(s.entryPath);
    if (!raw) continue;
    const header = `=== 工作表：${s.name} ===\n`;
    budget.remaining = Math.max(0, budget.remaining - header.length);
    const text = parseWorksheetXml(raw.toString('utf8'), sharedStrings, budget);
    chunks.push(`${header}${text || '（空表）'}`);
  }

  const combined = chunks.join('\n\n').trim() || '（Excel 表格内容为空）';
  if (budget.truncated) {
    return `${combined}\n\n[注：表格内容过长，已截断至前 ${maxChars} 字]`;
  }
  return combined;
}

export function decodePlainTextBuffer(buf) {
  if (!Buffer.isBuffer(buf) || buf.length === 0) return '';
  // UTF-16 LE / BE BOM
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    return new TextDecoder('utf-16le').decode(buf.subarray(2));
  }
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    // Swap bytes to decode UTF-16BE safely without extra deps
    const swapped = Buffer.allocUnsafe(buf.length - 2);
    for (let i = 2; i + 1 < buf.length; i += 2) {
      swapped[i - 2] = buf[i + 1];
      swapped[i - 1] = buf[i];
    }
    return new TextDecoder('utf-16le').decode(swapped);
  }
  // Reject binary payloads containing NUL bytes in prefix
  const sampleLen = Math.min(buf.length, 8192);
  for (let i = 0; i < sampleLen; i += 1) {
    if (buf[i] === 0x00) {
      throw new Error('文件内容包含二进制字节，无法按纯文本读取');
    }
  }
  // Try strict UTF-8 first, then fall back to GB18030 (common for Windows Chinese TXT/CSV)
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buf).replace(/^\uFEFF/, '');
  } catch {
    try {
      return new TextDecoder('gb18030').decode(buf).replace(/^\uFEFF/, '');
    } catch {
      return buf.toString('utf8').replace(/^\uFEFF/, '');
    }
  }
}

export function inferFileExt(filename, urlStr = '') {
  const fromName = path.extname(String(filename || '').trim()).toLowerCase();
  if (fromName && /^\.[a-z0-9]{1,12}$/i.test(fromName)) return fromName;
  try {
    const u = new URL(urlStr);
    const fromUrl = path.extname(decodeURIComponent(u.pathname)).toLowerCase();
    if (fromUrl && /^\.[a-z0-9]{1,12}$/i.test(fromUrl)) return fromUrl;
  } catch {}
  return '';
}

export async function fetchSafeFileBuffer(
  urlStr,
  { maxBytes = MAX_INCOMING_FILE_BYTES, timeoutMs = FILE_DOWNLOAD_TIMEOUT_MS, requireKookCdn = true } = {},
) {
  let currentUrl = String(urlStr || '').trim();
  if (!currentUrl) throw new Error('文件链接为空');

  const deadline = Date.now() + timeoutMs;
  let res = null;
  for (let hop = 0; hop <= 3; hop += 1) {
    const remainMs = deadline - Date.now();
    if (remainMs <= 0) throw new Error('下载文件超时');
    const parsed = await assertSafePublicUrl(currentUrl, { requireKookCdn });
    res = await fetch(parsed.toString(), {
      method: 'GET',
      redirect: 'manual',
      signal: AbortSignal.timeout(remainMs),
      headers: FILE_FETCH_HEADERS,
    });
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('location');
      if (!loc) throw new Error('文件重定向缺少目标地址');
      if (hop === 3) throw new Error('文件重定向次数过多');
      currentUrl = new URL(loc, parsed).toString();
      continue;
    }
    break;
  }

  if (!res || !res.ok) {
    throw new Error(`下载文件失败 HTTP ${res?.status ?? '?'}`);
  }

  const contentLen = Number(res.headers.get('content-length') || 0);
  if (Number.isFinite(contentLen) && contentLen > maxBytes) {
    throw new Error(`文件超过 ${Math.round(maxBytes / (1024 * 1024))}MB 大小上限`);
  }

  const chunks = [];
  let total = 0;
  for await (const chunk of res.body) {
    total += chunk.length;
    if (total > maxBytes) {
      throw new Error(`文件超过 ${Math.round(maxBytes / (1024 * 1024))}MB 大小上限`);
    }
    chunks.push(chunk);
  }
  const buffer = Buffer.concat(chunks, total);
  if (buffer.length === 0) {
    throw new Error('下载到的文件内容为空');
  }
  return {
    buffer,
    contentType: String(res.headers.get('content-type') || '').toLowerCase(),
  };
}

/**
 * Downloads and prepares an incoming KOOK file attachment for safe Gemini read_file consumption:
 * - .pdf: validated via %PDF- magic bytes and saved natively
 * - .docx / .xlsx: parsed safely in-memory (ZIP-bomb protected) and saved as clean UTF-8 .txt
 * - Safe text/code formats (.txt/.md/.json/.csv/.py/.js/.html/...): decoded (UTF-8 / GB18030) and saved as UTF-8
 * All saved artifacts land in mediaDir and are automatically pruned after 2 hours / 60 files.
 */
export async function downloadAndPrepareIncomingFile(
  fileInfo,
  mediaDir,
  { fetchFn = fetchSafeFileBuffer } = {},
) {
  const urlStr = String(fileInfo?.url || '').trim();
  const displayName = String(fileInfo?.name || '').trim() || path.basename(urlStr.split('?')[0]) || 'file';
  const ext = inferFileExt(displayName, urlStr);

  if (ext === '.doc') {
    throw new Error(`暂不支持旧版 Word (.doc) 二进制格式（${displayName}），请另存为 .docx 或 .pdf 后再发`);
  }
  if (ext === '.xls') {
    throw new Error(`暂不支持旧版 Excel (.xls) 二进制格式（${displayName}），请另存为 .xlsx 或 .csv 后再发`);
  }
  if (ext === '.ppt' || ext === '.pptx') {
    throw new Error(`暂不支持 PPT 格式（${displayName}），请导出为 PDF 后再发`);
  }

  const isPdf = ext === '.pdf';
  const isDocx = ext === '.docx';
  const isXlsx = ext === '.xlsx';
  const isDirectText = DIRECT_TEXT_EXT_RE.test(`f${ext}`);

  if (!isPdf && !isDocx && !isXlsx && !isDirectText) {
    throw new Error(`暂不支持该文件格式（${displayName}），目前支持 PDF、Word (.docx)、Excel (.xlsx) 及常见文本/代码文件`);
  }

  const { buffer } = await fetchFn(urlStr);
  fs.mkdirSync(mediaDir, { recursive: true });
  pruneOldMedia(mediaDir);
  const stamp = `${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;

  if (isPdf) {
    const header = buffer.subarray(0, 8).toString('ascii');
    if (!header.includes('%PDF-')) {
      throw new Error(`文件 ${displayName} 不是有效的 PDF 格式`);
    }
    const localPath = path.join(mediaDir, `file-${stamp}.pdf`);
    fs.writeFileSync(localPath, buffer);
    return {
      originalName: displayName,
      localPath,
      kind: 'pdf',
      sizeBytes: buffer.length,
    };
  }

  if (isDocx) {
    const text = extractDocxText(buffer);
    const localPath = path.join(mediaDir, `file-${stamp}-docx.txt`);
    const header = `[从 Word 文档「${displayName}」自动提取的正文内容]\n\n`;
    fs.writeFileSync(localPath, header + text, 'utf8');
    return {
      originalName: displayName,
      localPath,
      kind: 'docx_text',
      sizeBytes: buffer.length,
    };
  }

  if (isXlsx) {
    const text = extractXlsxText(buffer);
    const localPath = path.join(mediaDir, `file-${stamp}-xlsx.txt`);
    const header = `[从 Excel 表格「${displayName}」自动提取的表格内容]\n\n`;
    fs.writeFileSync(localPath, header + text, 'utf8');
    return {
      originalName: displayName,
      localPath,
      kind: 'xlsx_text',
      sizeBytes: buffer.length,
    };
  }

  // Plain text / code file
  let decoded = decodePlainTextBuffer(buffer);
  if (decoded.length > MAX_EXTRACTED_TEXT_CHARS) {
    decoded = `${decoded.slice(0, MAX_EXTRACTED_TEXT_CHARS)}\n\n[注：文件内容过长，已截断至前 ${MAX_EXTRACTED_TEXT_CHARS} 字]`;
  }
  const safeExt = ext === '.markdown' ? '.md' : ext;
  const localPath = path.join(mediaDir, `file-${stamp}${safeExt}`);
  fs.writeFileSync(localPath, decoded, 'utf8');
  return {
    originalName: displayName,
    localPath,
    kind: 'text',
    sizeBytes: buffer.length,
  };
}
