import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { DEFAULT_BOT_WORKSPACE_DIR } from './paths.mjs';

export const BOT_WORKSPACE_ROOT = DEFAULT_BOT_WORKSPACE_DIR;
export const WORKSPACE_MAX_AGE_MS = 24 * 60 * 60 * 1000;
export const WORKSPACE_MAX_FILES = 40;
export const WORKSPACE_MAX_FILE_BYTES = 512 * 1024;
export const ALLOWED_WORKSPACE_TEXT_EXT_RE = /\.(?:svg|html?|css|m?js|ts|py|json|txt|md|xml|csv|ya?ml)$/i;

const BROWSER_CANDIDATES = [
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
];

function normalizeInputPath(raw) {
  let s = String(raw ?? '').trim();
  if (!s || s.includes('\0')) return '';
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    s = s.slice(1, -1).trim();
  }
  if (!s || s.includes('\0')) return '';
  if (/^file:\/\//i.test(s)) {
    try {
      s = fileURLToPath(s);
    } catch {
      return '';
    }
  }
  return s;
}

function isWithinOrEqualDir(baseDir, candidatePath, allowEqual = false) {
  const base = path.resolve(baseDir).toLowerCase();
  const target = path.resolve(candidatePath).toLowerCase();
  if (allowEqual && base === target) return true;
  const rel = path.relative(base, target);
  return Boolean(rel) && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function findDeepestExisting(targetPath) {
  let cur = path.resolve(targetPath);
  while (true) {
    if (fs.existsSync(cur)) return cur;
    const parent = path.dirname(cur);
    if (parent === cur) return '';
    cur = parent;
  }
}

export function resolveSafeWorkspacePath(
  rawPath,
  {
    workspaceRoot = BOT_WORKSPACE_ROOT,
    mustExist = true,
    allowedExtRe = ALLOWED_WORKSPACE_TEXT_EXT_RE,
  } = {},
) {
  const root = path.resolve(workspaceRoot);
  fs.mkdirSync(root, { recursive: true });
  const normalized = normalizeInputPath(rawPath);
  if (!normalized) {
    throw new Error('文件路径不能为空');
  }
  // Support either absolute path inside workspaceRoot or relative filename inside workspaceRoot
  const abs = path.isAbsolute(normalized)
    ? path.resolve(normalized)
    : path.resolve(root, normalized);

  if (!isWithinOrEqualDir(root, abs, false)) {
    throw new Error('文件路径超出专属工作区范围');
  }
  if (allowedExtRe && !allowedExtRe.test(abs)) {
    throw new Error('不支持该文件扩展名（仅允许文本/代码/SVG/HTML 等安全格式）');
  }

  const realRoot = fs.realpathSync(root);
  const existing = findDeepestExisting(abs);
  if (!existing) {
    throw new Error('无法校验目标路径');
  }
  const realExisting = fs.realpathSync(existing);
  if (!isWithinOrEqualDir(realRoot, realExisting, true)) {
    throw new Error('拒绝符号链接逃逸工作区');
  }

  if (mustExist) {
    if (!fs.existsSync(abs)) {
      throw new Error(`工作区文件不存在：${path.basename(abs)}`);
    }
    const realFile = fs.realpathSync(abs);
    if (!isWithinOrEqualDir(realRoot, realFile, false)) {
      throw new Error('拒绝符号链接逃逸工作区');
    }
    if (!fs.statSync(realFile).isFile()) {
      throw new Error('目标不是普通文件');
    }
    return realFile;
  }

  return abs;
}

function collectFilesRecursive(dir, out = []) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const ent of entries) {
    const full = path.join(dir, ent.name);
    if (ent.isSymbolicLink()) {
      try { fs.unlinkSync(full); } catch {}
      continue;
    }
    if (ent.isDirectory()) {
      collectFilesRecursive(full, out);
    } else if (ent.isFile()) {
      try {
        const st = fs.statSync(full);
        out.push({ full, size: st.size, mtimeMs: st.mtimeMs });
      } catch {}
    }
  }
  return out;
}

function removeEmptySubdirs(dir, rootDir) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const ent of entries) {
    if (ent.isDirectory()) {
      removeEmptySubdirs(path.join(dir, ent.name), rootDir);
    }
  }
  if (path.resolve(dir).toLowerCase() !== path.resolve(rootDir).toLowerCase()) {
    try {
      if (fs.readdirSync(dir).length === 0) {
        fs.rmdirSync(dir);
      }
    } catch {}
  }
}

export function pruneBotWorkspace(
  workspaceRoot = BOT_WORKSPACE_ROOT,
  { maxAgeMs = WORKSPACE_MAX_AGE_MS, maxFiles = WORKSPACE_MAX_FILES } = {},
) {
  const root = path.resolve(workspaceRoot);
  try {
    fs.mkdirSync(root, { recursive: true });
    const now = Date.now();
    const files = collectFilesRecursive(root).sort((a, b) => a.mtimeMs - b.mtimeMs);
    let deleted = 0;
    for (let i = 0; i < files.length; i += 1) {
      const tooOld = now - files[i].mtimeMs > maxAgeMs;
      const tooMany = files.length - i > maxFiles;
      if (tooOld || tooMany) {
        try {
          fs.unlinkSync(files[i].full);
          deleted += 1;
        } catch {}
      }
    }
    removeEmptySubdirs(root, root);
    return deleted;
  } catch {
    return 0;
  }
}

export function listWorkspaceFiles(workspaceRoot = BOT_WORKSPACE_ROOT) {
  const root = path.resolve(workspaceRoot);
  pruneBotWorkspace(root);
  const files = collectFilesRecursive(root).sort((a, b) => b.mtimeMs - a.mtimeMs);
  return files.map((f) => ({
    name: path.basename(f.full),
    relativePath: path.relative(root, f.full).replace(/\\/g, '/'),
    fullPath: f.full,
    bytes: f.size,
    modifiedAt: new Date(f.mtimeMs).toISOString(),
  }));
}

export function sanitizeSvgMarkup(svgText) {
  let raw = String(svgText ?? '').trim();
  if (!raw) throw new Error('SVG 内容为空');
  if (Buffer.byteLength(raw, 'utf8') > WORKSPACE_MAX_FILE_BYTES) {
    throw new Error('SVG 体积超过 512KB 上限');
  }

  const startIdx = raw.search(/<svg\b/i);
  const endIdx = raw.toLowerCase().lastIndexOf('</svg>');
  if (startIdx < 0 || endIdx < startIdx) {
    throw new Error('未检测到有效的 <svg>...</svg> 根标签');
  }
  raw = raw.slice(startIdx, endIdx + 6);

  // Strip dangerous scripts, foreignObject, inline event handlers, javascript: URIs, and external URLs
  raw = raw
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/<script\b[^>]*\/?>/gi, '')
    .replace(/<foreignObject\b[^>]*>[\s\S]*?<\/foreignObject>/gi, '')
    .replace(/<iframe\b[^>]*>[\s\S]*?<\/iframe>/gi, '')
    .replace(/\s+on[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    .replace(/\b(?:xlink:)?href\s*=\s*(?:"\s*(?:https?:|javascript:|file:|\/\/)[^"]*"|'\s*(?:https?:|javascript:|file:|\/\/)[^']*')/gi, '')
    .replace(/url\(\s*['"]?\s*(?:https?:|javascript:|file:|\/\/)[^)]*\)/gi, 'none');

  if (!/<svg\b[^>]*\bxmlns\s*=/i.test(raw)) {
    raw = raw.replace(/<svg\b/i, '<svg xmlns="http://www.w3.org/2000/svg"');
  }
  return raw;
}

export function parseSvgDimensions(svgText, reqWidth, reqHeight) {
  const clamp = (n, min = 320, max = 1600) => Math.max(min, Math.min(max, Math.round(n)));
  const wNum = Number(reqWidth);
  const hNum = Number(reqHeight);
  if (Number.isFinite(wNum) && wNum > 0 && Number.isFinite(hNum) && hNum > 0) {
    return { width: clamp(wNum), height: clamp(hNum) };
  }

  const openTagMatch = String(svgText || '').match(/<svg\b[^>]*>/i);
  const openTag = openTagMatch ? openTagMatch[0] : '';
  let naturalW = 0;
  let naturalH = 0;

  const vbMatch = openTag.match(/\bviewBox\s*=\s*["']\s*[+-]?[\d.]+\s+[+-]?[\d.]+\s+([\d.]+)\s+([\d.]+)\s*["']/i);
  if (vbMatch) {
    naturalW = Number(vbMatch[1]);
    naturalH = Number(vbMatch[2]);
  }
  if (!(naturalW > 0 && naturalH > 0)) {
    const wm = openTag.match(/\bwidth\s*=\s*["']\s*([\d.]+)(?:px)?\s*["']/i);
    const hm = openTag.match(/\bheight\s*=\s*["']\s*([\d.]+)(?:px)?\s*["']/i);
    if (wm && hm) {
      naturalW = Number(wm[1]);
      naturalH = Number(hm[1]);
    }
  }

  if (naturalW > 0 && naturalH > 0) {
    const ratio = naturalW / naturalH;
    let targetW = naturalW;
    let targetH = naturalH;
    if (targetW < 800 && targetH < 800) {
      const scale = Math.min(1200 / targetW, 1200 / targetH, 2.5);
      targetW *= scale;
      targetH *= scale;
    }
    if (targetW > 1400 || targetH > 1400) {
      const scale = Math.min(1400 / targetW, 1400 / targetH);
      targetW *= scale;
      targetH *= scale;
    }
    if (ratio > 0) {
      return { width: clamp(targetW), height: clamp(targetH) };
    }
  }

  return { width: 1024, height: 768 };
}

function findHeadlessBrowser() {
  for (const p of BROWSER_CANDIDATES) {
    if (fs.existsSync(p)) return p;
  }
  return '';
}

export async function renderSvgToPngBuffer(svgText, { width, height, timeoutMs = 20_000 } = {}) {
  const browserPath = findHeadlessBrowser();
  if (!browserPath) {
    throw new Error('本机未找到 Edge/Chrome 渲染引擎，无法将 SVG 转为 PNG');
  }
  const cleanSvg = sanitizeSvgMarkup(svgText);
  const dims = parseSvgDimensions(cleanSvg, width, height);

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kook-svg-render-'));
  const htmlPath = path.join(tempDir, 'render.html');
  const pngPath = path.join(tempDir, 'render.png');
  const profDir = path.join(tempDir, 'prof');

  const html = [
    '<!doctype html>',
    '<html><head><meta charset="utf-8">',
    '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'; img-src data:; font-src \'self\' data:;">',
    '<style>',
    'html,body{margin:0;padding:0;width:100vw;height:100vh;background:#ffffff;display:flex;align-items:center;justify-content:center;overflow:hidden;}',
    'svg{width:100%;height:100%;max-width:100vw;max-height:100vh;display:block;}',
    '</style></head><body>',
    cleanSvg,
    '</body></html>',
  ].join('');

  try {
    fs.writeFileSync(htmlPath, html, 'utf8');
    await new Promise((resolve, reject) => {
      execFile(
        browserPath,
        [
          '--headless=new',
          '--disable-gpu',
          '--no-first-run',
          '--no-default-browser-check',
          '--disable-extensions',
          '--disable-background-networking',
          '--disable-sync',
          '--hide-scrollbars',
          `--window-size=${dims.width},${dims.height}`,
          '--force-device-scale-factor=1',
          '--host-resolver-rules=MAP * ~NOTFOUND',
          `--user-data-dir=${profDir}`,
          `--screenshot=${pngPath}`,
          pathToFileURL(htmlPath).href,
        ],
        { timeout: timeoutMs, windowsHide: true, maxBuffer: 512 * 1024 },
        (err, _stdout, stderr) => {
          if (err && !fs.existsSync(pngPath)) {
            reject(new Error(`SVG 离线渲染失败: ${String(stderr || err.message || err).trim().slice(0, 160)}`));
            return;
          }
          resolve();
        },
      );
    });

    if (!fs.existsSync(pngPath)) {
      throw new Error('SVG 渲染未输出图片文件');
    }
    const buffer = fs.readFileSync(pngPath);
    if (buffer.length < 16 || buffer[0] !== 0x89 || buffer[1] !== 0x50 || buffer[2] !== 0x4e || buffer[3] !== 0x47) {
      throw new Error('SVG 渲染结果不是有效的 PNG 图片');
    }
    return { buffer, width: dims.width, height: dims.height };
  } finally {
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {}
  }
}
