import { execFile, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  DEFAULT_BOT_WORKSPACE_DIR,
  DEFAULT_CODEX_BINARY,
  DEFAULT_MEDIA_DIR,
} from './paths.mjs';

export { DEFAULT_CODEX_BINARY };
export const DEFAULT_CODEX_IMAGE_MODEL = 'gpt-6.2-sol';
export const MAX_REF_IMAGE_BYTES = 15 * 1024 * 1024;
export const MAX_GEN_IMAGE_BYTES = 20 * 1024 * 1024;
export const MAX_REF_IMAGES = 3;

const ALLOWED_IMAGE_EXT_RE = /\.(png|jpe?g|webp|gif)$/i;
const PRODUCT_DIRS = ['antigravity-cli', 'antigravity', 'antigravity-ide'];
const UNC_OR_DEVICE_PATH_RE = /^(?:\\\\|\/\/)/;
let activeCodexGenCount = 0;

export function normalizeImageEngine(raw) {
  const s = String(raw || '').trim().toLowerCase();
  if (!s) return null;
  if (['gpt', 'gpt-image', 'gptimage', 'codex', 'openai'].includes(s)) return 'gpt';
  if (['nano', 'banana', 'nanobanana', 'nano-banana', 'google', 'gemini'].includes(s)) return 'nano';
  return null;
}

function isWithinDir(baseDir, candidatePath) {
  const base = path.resolve(baseDir);
  const target = path.resolve(candidatePath);
  const rel = path.relative(base.toLowerCase(), target.toLowerCase());
  return Boolean(rel) && !rel.startsWith('..') && !path.isAbsolute(rel);
}

export function detectImageBufferFormat(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return null;
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return { ext: '.png', mime: 'image/png' };
  }
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { ext: '.jpg', mime: 'image/jpeg' };
  }
  if (
    buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46
    && buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50
  ) {
    return { ext: '.webp', mime: 'image/webp' };
  }
  if (buf.subarray(0, 6).toString('ascii') === 'GIF89a' || buf.subarray(0, 6).toString('ascii') === 'GIF87a') {
    return { ext: '.gif', mime: 'image/gif' };
  }
  return null;
}

export function resolveAllowedRefImagePaths(
  rawPaths,
  {
    mediaDir = DEFAULT_MEDIA_DIR,
    botWorkspaceDir = DEFAULT_BOT_WORKSPACE_DIR,
    homeDir = os.homedir(),
  } = {},
) {
  if (!rawPaths) return [];
  const list = Array.isArray(rawPaths) ? rawPaths : [rawPaths];
  const allowedRoots = [
    path.resolve(mediaDir),
    path.resolve(botWorkspaceDir),
    ...PRODUCT_DIRS.map((d) => path.resolve(homeDir, '.gemini', d, 'brain')),
  ];

  const resolved = [];
  for (const item of list) {
    const cleaned = String(item || '').trim().replace(/^["']|["']$/g, '');
    if (!cleaned) continue;
    if (cleaned.includes('\0') || UNC_OR_DEVICE_PATH_RE.test(cleaned)) {
      throw new Error('参考图路径非法（拒绝网络共享或设备路径）');
    }
    if (resolved.length >= MAX_REF_IMAGES) break;
    const abs = path.resolve(cleaned);
    if (UNC_OR_DEVICE_PATH_RE.test(abs)) {
      throw new Error('参考图路径非法（拒绝网络共享或设备路径）');
    }
    if (!ALLOWED_IMAGE_EXT_RE.test(abs)) {
      throw new Error(`参考图格式不支持: ${path.basename(abs)}`);
    }
    // Enforce lexical root check strictly BEFORE any filesystem I/O (existsSync / realpathSync)
    const preAllowed = allowedRoots.some((root) => isWithinDir(root, abs));
    if (!preAllowed) {
      throw new Error('参考图路径不在允许的媒体或会话图片目录内');
    }
    if (!fs.existsSync(abs)) {
      throw new Error(`参考图不存在: ${path.basename(abs)}`);
    }
    const real = fs.realpathSync(abs);
    if (!ALLOWED_IMAGE_EXT_RE.test(real)) {
      throw new Error(`参考图格式不支持: ${path.basename(real)}`);
    }
    const allowed = allowedRoots.some((root) => {
      try {
        const realRoot = fs.existsSync(root) ? fs.realpathSync(root) : root;
        return isWithinDir(realRoot, real);
      } catch {
        return isWithinDir(root, real);
      }
    });
    if (!allowed) {
      throw new Error('参考图路径不在允许的媒体或会话图片目录内');
    }
    const st = fs.statSync(real);
    if (!st.isFile() || st.size <= 0) {
      throw new Error('参考图文件无效或为空');
    }
    if (st.size > MAX_REF_IMAGE_BYTES) {
      throw new Error('参考图超过 15MB 上限');
    }
    if (!resolved.includes(real)) {
      resolved.push(real);
    }
  }
  return resolved;
}

export function buildCodexImagePrompt({
  prompt,
  referenceCount = 0,
  aspectRatio = '',
  transparent = false,
} = {}) {
  const cleanPrompt = String(prompt || '').trim();
  const lines = [
    'Use your built-in image_generation tool directly to create exactly one image fulfilling the user request below.',
    'Preserve the user request faithfully without adding unrequested subjects, styles, or text.',
    'Do not run shell commands, do not write code or SVG/HTML files, and do not ask follow-up questions.',
  ];
  if (referenceCount > 0) {
    lines.push(`Use the ${referenceCount} attached input image(s) as the reference/edit source as described in the request.`);
  }
  const cleanRatio = String(aspectRatio || '').trim();
  if (cleanRatio) {
    lines.push(`Target aspect ratio / framing: ${cleanRatio}.`);
  }
  if (transparent) {
    lines.push('Output MUST have a genuinely transparent background with preserved PNG alpha channel (no fake checkerboard or solid white box).');
  }
  lines.push('', 'User image request:', cleanPrompt, '', 'After the image is generated, reply briefly with only the saved file path.');
  return lines.join('\n');
}

function listFilesRecursive(dir) {
  if (!dir || !fs.existsSync(dir)) return [];
  const results = [];
  const stack = [dir];
  while (stack.length > 0) {
    const cur = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(cur, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      const full = path.join(cur, ent.name);
      if (ent.isDirectory()) {
        stack.push(full);
      } else if (ent.isFile() && ALLOWED_IMAGE_EXT_RE.test(ent.name)) {
        try {
          const st = fs.statSync(full);
          results.push({ filePath: full, mtimeMs: st.mtimeMs, size: st.size });
        } catch {}
      }
    }
  }
  return results;
}

export function findGeneratedImagePath({
  codexHome,
  threadId = '',
  beforePaths = new Set(),
  agentMessages = [],
  allowGlobalDiff = true,
} = {}) {
  const genRoot = path.resolve(codexHome, 'generated_images');

  // 1. Exact thread directory inside generated_images
  if (threadId && /^[a-z0-9_-]{8,80}$/i.test(threadId)) {
    const threadDir = path.join(genRoot, threadId);
    const inThread = listFilesRecursive(threadDir)
      .filter((f) => f.size > 0)
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
    if (inThread.length > 0) {
      return { imagePath: inThread[0].filePath, cleanupDir: threadDir };
    }
  }

  // 2. Any newly created file under generated_images compared to pre-call snapshot (only when uncontended)
  if (allowGlobalDiff) {
    const newlyCreated = listFilesRecursive(genRoot)
      .filter((f) => f.size > 0 && !beforePaths.has(f.filePath))
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
    if (newlyCreated.length > 0) {
      const picked = newlyCreated[0].filePath;
      const parent = path.dirname(picked);
      const cleanupDir = isWithinDir(genRoot, parent) ? parent : '';
      return { imagePath: picked, cleanupDir };
    }
  }

  // 3. Fallback: parse explicit path inside generated_images mentioned in agent_message
  const combined = agentMessages.join('\n');
  const matches = combined.match(/[A-Za-z]:\\[^\s`"'<>|]+?\.(?:png|jpe?g|webp)/gi) || [];
  for (let i = matches.length - 1; i >= 0; i -= 1) {
    const candidate = matches[i].replace(/[.,;:!?)]+$/, '');
    try {
      if (!fs.existsSync(candidate)) continue;
      const real = fs.realpathSync(candidate);
      if (!isWithinDir(genRoot, real)) continue;
      const st = fs.statSync(real);
      if (st.isFile() && st.size > 0) {
        const parent = path.dirname(real);
        return { imagePath: real, cleanupDir: isWithinDir(genRoot, parent) ? parent : '' };
      }
    } catch {}
  }

  return null;
}

function hasExplicitPath(binPath) {
  return path.isAbsolute(binPath) || /[\\/]/.test(binPath);
}

export function checkCodexLoginStatus({
  binaryPath = DEFAULT_CODEX_BINARY,
  timeoutMs = 8000,
} = {}) {
  if (!binaryPath || (hasExplicitPath(binaryPath) && !fs.existsSync(binaryPath))) {
    return Promise.resolve({
      available: false,
      loggedIn: false,
      statusText: 'Codex CLI 未部署',
    });
  }
  return new Promise((resolve) => {
    execFile(
      binaryPath,
      ['login', 'status'],
      {
        cwd: os.tmpdir(),
        timeout: timeoutMs,
        windowsHide: true,
        maxBuffer: 256 * 1024,
      },
      (err, stdout, stderr) => {
        const combined = `${String(stdout || '')}\n${String(stderr || '')}`.trim();
        const firstLine = combined.split(/\r?\n/).map((l) => l.trim()).find(Boolean) || '';
        const loggedIn = !err && /\blogged in\b/i.test(combined);
        resolve({
          available: true,
          loggedIn,
          statusText: loggedIn
            ? firstLine || 'Logged in'
            : (firstLine || (err?.killed ? '检测超时' : '未登录')),
        });
      },
    );
  });
}

export async function generateGptImageViaCodex({
  prompt,
  referenceImagePaths = [],
  aspectRatio = '',
  transparent = false,
  binaryPath = DEFAULT_CODEX_BINARY,
  model = DEFAULT_CODEX_IMAGE_MODEL,
  timeoutMs = 180_000,
  mediaDir = DEFAULT_MEDIA_DIR,
  botWorkspaceDir = DEFAULT_BOT_WORKSPACE_DIR,
  homeDir = os.homedir(),
  log = () => {},
} = {}) {
  const cleanPrompt = String(prompt || '').trim();
  if (!cleanPrompt) {
    throw new Error('画图提示词不能为空');
  }
  if (cleanPrompt.length > 4000) {
    throw new Error('画图提示词过长（上限 4000 字）');
  }
  if (!binaryPath || (hasExplicitPath(binaryPath) && !fs.existsSync(binaryPath))) {
    throw new Error('未找到 Codex CLI，无法调用 GPT Image');
  }

  const validRefs = resolveAllowedRefImagePaths(referenceImagePaths, {
    mediaDir,
    botWorkspaceDir,
    homeDir,
  });

  const codexHome = process.env.CODEX_HOME ? path.resolve(process.env.CODEX_HOME) : path.join(homeDir, '.codex');
  const genRoot = path.join(codexHome, 'generated_images');
  const beforePaths = new Set(listFilesRecursive(genRoot).map((f) => f.filePath));
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kook-codex-img-'));
  const fullPrompt = buildCodexImagePrompt({
    prompt: cleanPrompt,
    referenceCount: validRefs.length,
    aspectRatio,
    transparent: Boolean(transparent),
  });

  const args = [
    'exec',
    '--ephemeral',
    '--sandbox', 'read-only',
    '--skip-git-repo-check',
    '--ignore-user-config',
    '--json',
    '-C', workDir,
    '-m', model,
    '-c', 'model_reasoning_effort="medium"',
  ];
  for (const refPath of validRefs) {
    args.push('-i', refPath);
  }
  args.push('-');

  const t0 = Date.now();
  log(`调用 Codex GPT Image 生图 (refs=${validRefs.length}, transparent=${Boolean(transparent)})`);

  let cleanupGenDir = '';
  let cleanupGenFile = '';
  activeCodexGenCount += 1;

  try {
    const runResult = await new Promise((resolve, reject) => {
      const child = spawn(binaryPath, args, {
        cwd: workDir,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });

      let threadId = '';
      const agentMessages = [];
      const errorMessages = [];
      const stderrLines = [];
      let stdoutBuf = '';
      let settled = false;

      const finish = (err, data) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (err) reject(err);
        else resolve(data);
      };

      // Fail fast on async stdin EPIPE instead of silently hanging until timeoutMs
      child.stdin?.on('error', (err) => {
        try { child.kill(); } catch {}
        finish(new Error(`向 Codex 进程写入失败：${err?.message || err}`));
      });

      const timer = setTimeout(() => {
        try { child.kill(); } catch {}
        finish(new Error(`GPT Image 生图超时（超过 ${Math.round(timeoutMs / 1000)} 秒）`));
      }, timeoutMs);

      child.on('error', (err) => {
        finish(new Error(`启动 Codex 进程失败：${err?.message || err}`));
      });

      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk) => {
        stdoutBuf += chunk;
        let idx;
        while ((idx = stdoutBuf.indexOf('\n')) >= 0) {
          const line = stdoutBuf.slice(0, idx).trim();
          stdoutBuf = stdoutBuf.slice(idx + 1);
          if (!line || !line.startsWith('{')) continue;
          try {
            const ev = JSON.parse(line);
            if (ev.type === 'thread.started' && ev.thread_id) {
              threadId = String(ev.thread_id);
            } else if (ev.type === 'item.completed' && ev.item) {
              if (ev.item.type === 'agent_message' && typeof ev.item.text === 'string') {
                agentMessages.push(ev.item.text);
              } else if (ev.item.type === 'error' && typeof ev.item.message === 'string') {
                errorMessages.push(ev.item.message);
              }
            } else if (ev.type === 'error' && typeof ev.message === 'string') {
              errorMessages.push(ev.message);
            }
          } catch {}
        }
      });

      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (chunk) => {
        for (const l of String(chunk).split(/\r?\n/)) {
          const t = l.trim();
          if (!t) continue;
          stderrLines.push(t);
          if (stderrLines.length > 25) stderrLines.shift();
        }
      });

      child.on('close', (code) => {
        finish(null, { code, threadId, agentMessages, errorMessages, stderrLines });
      });

      try {
        child.stdin.end(fullPrompt, 'utf8');
      } catch (writeErr) {
        try { child.kill(); } catch {}
        finish(new Error(`向 Codex 发送提示词失败：${writeErr?.message || writeErr}`));
      }
    });

    const found = findGeneratedImagePath({
      codexHome,
      threadId: runResult.threadId,
      beforePaths,
      agentMessages: runResult.agentMessages,
      allowGlobalDiff: activeCodexGenCount <= 1,
    });

    if (!found) {
      const diag = [
        ...runResult.errorMessages.filter((m) => !/Falling back from WebSockets|Reconnecting\.\.\./i.test(m)),
        ...runResult.stderrLines.filter((m) => !/responses_websocket|WARNING: This thread/i.test(m)),
        ...runResult.agentMessages.slice(-2),
      ].join(' | ').trim();

      if (/not logged in|401|unauthorized|sign in|login required|refresh_token/i.test(diag)) {
        throw new Error('Codex 尚未登录或登录态已过期，请管理员运行 codex login 重新登录');
      }
      if (/429|rate[\s_-]?limit|quota|usage limit|too many requests/i.test(diag)) {
        throw new Error('GPT Image 当前触发限流或额度不足，请稍后再试或使用 /img nano 切换');
      }
      throw new Error(diag ? `GPT Image 未输出图片：${diag.slice(0, 180)}` : `GPT Image 未输出图片 (exit=${runResult.code})`);
    }

    cleanupGenFile = found.imagePath;
    cleanupGenDir = found.cleanupDir || '';

    const st = fs.statSync(found.imagePath);
    if (st.size <= 0 || st.size > MAX_GEN_IMAGE_BYTES) {
      throw new Error('GPT Image 生成的图片文件大小异常');
    }
    const buffer = fs.readFileSync(found.imagePath);
    const fmt = detectImageBufferFormat(buffer);
    if (!fmt) {
      throw new Error('GPT Image 返回了无法识别的图片格式');
    }

    const elapsedMs = Date.now() - t0;
    log(`Codex GPT Image 出图成功 (${(elapsedMs / 1000).toFixed(1)}s, bytes=${buffer.length}, ${fmt.mime})`);
    return {
      buffer,
      ext: fmt.ext,
      mime: fmt.mime,
      elapsedMs,
      threadId: runResult.threadId,
      nonce: crypto.randomBytes(4).toString('hex'),
    };
  } finally {
    activeCodexGenCount = Math.max(0, activeCodexGenCount - 1);
    try { fs.rmSync(workDir, { recursive: true, force: true }); } catch {}
    if (cleanupGenDir) {
      try { fs.rmSync(cleanupGenDir, { recursive: true, force: true }); } catch {}
    } else if (cleanupGenFile) {
      try { fs.unlinkSync(cleanupGenFile); } catch {}
    }
  }
}
