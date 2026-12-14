import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { AgyRunner } from './agy-runner.mjs';
import {
  checkCodexLoginStatus,
  generateGptImageViaCodex,
  normalizeImageEngine,
} from './codex-image.mjs';
import {
  MAX_INCOMING_FILES_PER_TURN,
  downloadAndPrepareIncomingFile,
} from './file-ingest.mjs';
import { KookClient } from './kook-client.mjs';
import {
  downloadSafeImage,
  extractKookMessageContent,
  extractKookQuoteInfo,
  pruneOldMedia,
  stripUrlQuery,
} from './media.mjs';
import {
  WORKSPACE_MAX_FILE_BYTES,
  WORKSPACE_MAX_FILES,
  pruneBotWorkspace,
  renderSvgToPngBuffer,
  resolveSafeWorkspacePath,
} from './svg-render.mjs';
import { DEFAULT_DATA_DIR, DEFAULT_SANDBOX_DIR } from './paths.mjs';
import {
  cleanReplyWhenImagesAttached,
  escapeKMarkdownLiteral,
  redactSensitiveOutbound,
  splitEscapedKMarkdownChunks,
  splitPlainChunks,
  stripMarkdownToPlainText,
} from './text-format.mjs';

export { DEFAULT_DATA_DIR };

const DEFAULT_CONFIG = Object.freeze({
  kookBotToken: '',
  channelId: '',
  ownerUserId: '',
  allowedUserIds: [],
  model: 'gemini-4-hydrogen-medium',
  imageEngine: 'gpt',
  silentMode: false,
  maxTurns: 30,
  idleResetMinutes: 55,
  turnTimeoutSeconds: 240,
  lockPort: 47831,
});

const EFFORT_LEVELS = new Set(['low', 'medium', 'high', 'xhigh']);

function extractEffortLabel(modelId) {
  const m = String(modelId || '').trim().match(/-(low|medium|high|xhigh)$/i);
  return m ? m[1].toLowerCase() : 'default';
}

function resolveEffortModel(currentModel, rawArg) {
  const arg = String(rawArg || '').trim().toLowerCase();
  if (!arg) return null;
  if (EFFORT_LEVELS.has(arg)) {
    const cur = String(currentModel || 'gemini-4-hydrogen-medium').trim();
    const base = cur.replace(/-(?:low|medium|high|xhigh)$/i, '') || 'gemini-4-hydrogen';
    return { level: arg, model: `${base}-${arg}` };
  }
  if (/^[a-z0-9][a-z0-9._-]{4,60}$/i.test(arg) && arg.includes('-')) {
    return { level: extractEffortLabel(arg), model: arg };
  }
  return null;
}

const HASH_IGNORE_RE = /^\\?[#＃]/;

function isIgnoredHumanChat(d, trimmedText) {
  if (HASH_IGNORE_RE.test(String(trimmedText || '').trim())) {
    return true;
  }
  const msgType = Number(d?.type);
  if (msgType === 1 || msgType === 9) {
    if (HASH_IGNORE_RE.test(String(d?.content ?? '').trim())) {
      return true;
    }
  }
  return false;
}

function atomicWriteJson(filePath, obj) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.tmp`;
  const data = JSON.stringify(obj, null, 2) + '\n';
  try {
    fs.writeFileSync(tmp, data, 'utf8');
    fs.renameSync(tmp, filePath);
  } catch {
    try { fs.writeFileSync(filePath, data, 'utf8'); } catch {}
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch {}
  }
}

export class KookBridgeService {
  constructor({ dataDir = DEFAULT_DATA_DIR, agyBinaryPath } = {}) {
    this.dataDir = path.resolve(dataDir);
    this.configPath = path.join(this.dataDir, 'config.json');
    this.mediaDir = path.join(this.dataDir, 'media');
    this.stateDir = path.join(this.dataDir, 'state');
    this.sandboxDir = path.resolve(process.env.KOOK_BRIDGE_SANDBOX_DIR || DEFAULT_SANDBOX_DIR);
    this.botWorkspaceDir = path.join(this.dataDir, 'bot-workspace');
    this.logFile = path.join(this.stateDir, 'bridge.log');
    this.sessionsFile = path.join(this.stateDir, 'sessions.json');
    this.ipcTokenFile = path.join(this.stateDir, 'ipc-token');
    this.webImageTokenFile = path.join(this.stateDir, 'web-image-token');

    this.cfg = this.loadConfig();
    this.lockServer = null;
    this.ipcToken = '';
    this.webImageToken = '';
    this.standby = false;
    this.started = false;
    this.watchingConfig = false;
    this.workspaceSweepTimer = null;
    this.kook = null;
    this.activeToken = '';
    this.queueChain = Promise.resolve();
    this.queueDepth = 0;
    this.totalReplies = 0;
    this.recentLogs = [];
    this.logWriteCount = 0;
    this.activeTurnId = '';
    this.activeTurnImageSlots = 0;
    this.activeTurnFileSlots = 0;
    this.pendingTurnWebImageUrls = [];
    this.pendingTurnFiles = [];
    this.userLastImageEngine = new Map();
    this.lastCodexStatus = null;
    this.lastCodexCheckAt = 0;
    this.downloadImage = downloadSafeImage;
    this.downloadFile = downloadAndPrepareIncomingFile;
    this.renderSvgToPng = renderSvgToPngBuffer;
    this.generateGptImage = generateGptImageViaCodex;
    this.checkCodexLogin = checkCodexLoginStatus;

    this.agyRunner = new AgyRunner({
      binaryPath: agyBinaryPath,
      sandboxDir: this.sandboxDir,
      botWorkspaceDir: this.botWorkspaceDir,
      sessionsFile: this.sessionsFile,
      log: (msg) => this.log(msg),
    });
  }

  log(message) {
    const line = `[${new Date().toISOString()}] ${String(message)}`;
    this.recentLogs.push(line);
    if (this.recentLogs.length > 40) this.recentLogs.shift();
    try {
      fs.mkdirSync(this.stateDir, { recursive: true });
      this.logWriteCount += 1;
      if (this.logWriteCount === 1 || this.logWriteCount % 50 === 0) {
        try {
          if (fs.existsSync(this.logFile) && fs.statSync(this.logFile).size > 5 * 1024 * 1024) {
            const backup = `${this.logFile}.1`;
            try { if (fs.existsSync(backup)) fs.unlinkSync(backup); } catch {}
            fs.renameSync(this.logFile, backup);
          }
        } catch {}
      }
      fs.appendFileSync(this.logFile, line + '\n', 'utf8');
    } catch {}
    try {
      process.stderr.write(`[kook-bridge] ${line}\n`);
    } catch {}
  }

  _isOwnerLive(authorId) {
    const ownerId = String(this.cfg?.ownerUserId || '').trim();
    return Boolean(ownerId && String(authorId || '').trim() === ownerId);
  }

  _isBoundChannelLive(targetId) {
    const ch = String(this.cfg?.channelId || '').trim();
    return Boolean(ch && String(targetId || '').trim() === ch);
  }

  _isUserAllowedLive(authorId) {
    const allowed = Array.isArray(this.cfg?.allowedUserIds)
      ? this.cfg.allowedUserIds.map((x) => String(x).trim()).filter(Boolean)
      : [];
    return allowed.length === 0 || allowed.includes(String(authorId || '').trim());
  }

  loadConfig() {
    try {
      if (!fs.existsSync(this.configPath)) {
        atomicWriteJson(this.configPath, DEFAULT_CONFIG);
        return { ...DEFAULT_CONFIG };
      }
      const raw = fs.readFileSync(this.configPath, 'utf8').replace(/^\uFEFF/, '');
      const parsed = JSON.parse(raw);
      return {
        ...DEFAULT_CONFIG,
        ...(parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}),
      };
    } catch {
      return { ...DEFAULT_CONFIG };
    }
  }

  updateConfig(patch = {}) {
    const current = this.loadConfig();
    const next = { ...current };
    if (patch.kookBotToken !== undefined) next.kookBotToken = String(patch.kookBotToken).trim();
    if (patch.channelId !== undefined) next.channelId = String(patch.channelId).trim();
    if (patch.ownerUserId !== undefined) next.ownerUserId = String(patch.ownerUserId).trim();
    if (patch.allowedUserIds !== undefined && Array.isArray(patch.allowedUserIds)) {
      next.allowedUserIds = patch.allowedUserIds.map((x) => String(x).trim()).filter(Boolean);
    }
    if (patch.model !== undefined && String(patch.model).trim()) {
      next.model = String(patch.model).trim();
    }
    if (patch.imageEngine !== undefined) {
      const normalized = normalizeImageEngine(patch.imageEngine);
      if (normalized) next.imageEngine = normalized;
    }
    if (patch.silentMode !== undefined) {
      next.silentMode = Boolean(patch.silentMode);
    }
    if (patch.maxTurns !== undefined && Number.isFinite(Number(patch.maxTurns))) {
      next.maxTurns = Math.max(1, Math.round(Number(patch.maxTurns)));
    }
    if (patch.idleResetMinutes !== undefined && Number.isFinite(Number(patch.idleResetMinutes))) {
      next.idleResetMinutes = Math.max(1, Math.round(Number(patch.idleResetMinutes)));
    }
    if (patch.turnTimeoutSeconds !== undefined && Number.isFinite(Number(patch.turnTimeoutSeconds))) {
      next.turnTimeoutSeconds = Math.max(20, Math.round(Number(patch.turnTimeoutSeconds)));
    }
    atomicWriteJson(this.configPath, next);
    this.cfg = next;
    if (patch.kookBotToken !== undefined || patch.channelId !== undefined) {
      this._syncKookConnection();
    }
    return this.getStatus();
  }

  _readJsonBody(req) {
    return new Promise((resolve) => {
      let raw = '';
      req.setEncoding('utf8');
      req.on('data', (chunk) => {
        if (raw.length < 600_000) raw += chunk;
      });
      req.on('end', () => {
        try {
          resolve(raw.trim() ? JSON.parse(raw) : {});
        } catch {
          resolve({});
        }
      });
      req.on('error', () => resolve({}));
    });
  }

  _acquireLock(port) {
    return new Promise((resolve) => {
      const token = crypto.randomBytes(16).toString('hex');
      const webImageToken = crypto.randomBytes(16).toString('hex');
      const server = http.createServer(async (req, res) => {
        const urlPath = String(req.url || '/').split('?')[0];

        // Restricted endpoint: render workspace or inline SVG offline -> PNG -> upload to KOOK
        if (req.method === 'POST' && urlPath === '/render-svg') {
          const providedWebTok = String(req.headers['x-web-image-token'] || '').trim();
          if (!providedWebTok || providedWebTok !== this.webImageToken) {
            res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: false, error: 'forbidden' }));
            return;
          }
          const body = await this._readJsonBody(req);
          const turnId = this.activeTurnId;
          if (!turnId) {
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: false, error: '当前没有活跃的回复轮次' }));
            return;
          }
          if (this.activeTurnImageSlots >= 3) {
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: false, error: '单轮最多发送 3 张图片' }));
            return;
          }
          if (!this.kook) {
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: false, error: 'KOOK 当前未连接' }));
            return;
          }
          this.activeTurnImageSlots += 1;
          try {
            pruneBotWorkspace(this.botWorkspaceDir);
            let svgContent = '';
            let baseName = 'svg-render';
            if (body.filePath) {
              const safePath = resolveSafeWorkspacePath(body.filePath, {
                workspaceRoot: this.botWorkspaceDir,
                mustExist: true,
                allowedExtRe: /\.svg$/i,
              });
              const st = fs.statSync(safePath);
              if (st.size > WORKSPACE_MAX_FILE_BYTES) {
                throw new Error('SVG 文件超过 512KB 上限');
              }
              svgContent = fs.readFileSync(safePath, 'utf8');
              baseName = path.basename(safePath, path.extname(safePath));
            } else if (body.svg) {
              svgContent = String(body.svg);
            } else {
              throw new Error('请提供工作区内的 .svg 文件路径或 svg 代码');
            }
            const { buffer, width, height } = await this.renderSvgToPng(svgContent, {
              width: body.width,
              height: body.height,
            });
            if (this.activeTurnId !== turnId) {
              res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
              res.end(JSON.stringify({ ok: false, error: '该轮回复已结束，迟到渲染结果已忽略' }));
              return;
            }
            const assetUrl = await this.kook.uploadAssetBuffer(buffer, `${baseName}.png`, 'image/png');
            if (this.activeTurnId !== turnId) {
              res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
              res.end(JSON.stringify({ ok: false, error: '该轮回复已结束，迟到渲染结果已忽略' }));
              return;
            }
            this.pendingTurnWebImageUrls.push(assetUrl);
            this.log(`SVG 已离线渲染为 PNG 并上传 KOOK 图床 (${width}x${height}, bytes=${buffer.length})`);
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: true, assetUrl, width, height }));
          } catch (err) {
            if (this.activeTurnId === turnId) {
              this.activeTurnImageSlots = Math.max(0, this.activeTurnImageSlots - 1);
            }
            const errMsg = redactSensitiveOutbound(String(err?.message || err), this.cfg.kookBotToken);
            this.log(`渲染或上传 SVG 失败: ${errMsg}`);
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: false, error: errMsg }));
          }
          return;
        }

        // Restricted endpoint: upload a safe workspace text/code/HTML/SVG file and queue KOOK file message
        if (req.method === 'POST' && urlPath === '/queue-workspace-file') {
          const providedWebTok = String(req.headers['x-web-image-token'] || '').trim();
          if (!providedWebTok || providedWebTok !== this.webImageToken) {
            res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: false, error: 'forbidden' }));
            return;
          }
          const body = await this._readJsonBody(req);
          const turnId = this.activeTurnId;
          if (!turnId) {
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: false, error: '当前没有活跃的回复轮次' }));
            return;
          }
          if (this.activeTurnFileSlots >= 3) {
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: false, error: '单轮最多发送 3 个工作区文件' }));
            return;
          }
          if (!this.kook) {
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: false, error: 'KOOK 当前未连接' }));
            return;
          }
          this.activeTurnFileSlots += 1;
          try {
            pruneBotWorkspace(this.botWorkspaceDir);
            const safePath = resolveSafeWorkspacePath(body.filePath, {
              workspaceRoot: this.botWorkspaceDir,
              mustExist: true,
            });
            const st = fs.statSync(safePath);
            if (st.size <= 0) throw new Error('文件内容为空');
            if (st.size > WORKSPACE_MAX_FILE_BYTES) throw new Error('文件超过 512KB 上限');
            const buf = fs.readFileSync(safePath);
            const filename = path.basename(safePath);
            const ext = path.extname(filename).toLowerCase();
            const mimeMap = {
              '.html': 'text/html; charset=utf-8',
              '.htm': 'text/html; charset=utf-8',
              '.svg': 'image/svg+xml',
              '.json': 'application/json; charset=utf-8',
              '.css': 'text/css; charset=utf-8',
              '.js': 'text/javascript; charset=utf-8',
              '.mjs': 'text/javascript; charset=utf-8',
              '.md': 'text/markdown; charset=utf-8',
            };
            const mime = mimeMap[ext] || 'text/plain; charset=utf-8';
            const fileUrl = await this.kook.uploadAssetBuffer(buf, filename, mime);
            if (this.activeTurnId !== turnId) {
              res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
              res.end(JSON.stringify({ ok: false, error: '该轮回复已结束，迟到文件已忽略' }));
              return;
            }
            this.pendingTurnFiles.push({ fileUrl, filename, size: buf.length });
            this.log(`工作区文件已上传 KOOK: ${filename} (${buf.length} bytes)`);
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: true, filename, size: buf.length }));
          } catch (err) {
            if (this.activeTurnId === turnId) {
              this.activeTurnFileSlots = Math.max(0, this.activeTurnFileSlots - 1);
            }
            const errMsg = redactSensitiveOutbound(String(err?.message || err), this.cfg.kookBotToken);
            this.log(`上传工作区文件失败: ${errMsg}`);
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: false, error: errMsg }));
          }
          return;
        }

        // Restricted endpoint: generate/edit image via isolated Codex CLI (GPT Image) -> upload to KOOK
        if (req.method === 'POST' && urlPath === '/generate-gpt-image') {
          const providedWebTok = String(req.headers['x-web-image-token'] || '').trim();
          if (!providedWebTok || providedWebTok !== this.webImageToken) {
            res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: false, error: 'forbidden' }));
            return;
          }
          const body = await this._readJsonBody(req);
          const turnId = this.activeTurnId;
          if (!turnId) {
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: false, error: '当前没有活跃的回复轮次' }));
            return;
          }
          if (this.activeTurnImageSlots >= 3) {
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: false, error: '单轮最多发送 3 张图片' }));
            return;
          }
          if (!this.kook) {
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: false, error: 'KOOK 当前未连接' }));
            return;
          }
          this.activeTurnImageSlots += 1;
          try {
            const out = await this.generateGptImage({
              prompt: body.prompt,
              referenceImagePaths: body.referenceImagePaths,
              aspectRatio: body.aspectRatio,
              transparent: Boolean(body.transparent),
              mediaDir: this.mediaDir,
              botWorkspaceDir: this.botWorkspaceDir,
              log: (m) => this.log(m),
            });
            if (this.activeTurnId !== turnId) {
              res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
              res.end(JSON.stringify({ ok: false, error: '该轮回复已结束，迟到生图已忽略' }));
              return;
            }
            const ext = out.ext || '.png';
            const mime = out.mime || 'image/png';
            const assetUrl = await this.kook.uploadAssetBuffer(out.buffer, `gpt-image${ext}`, mime);
            if (this.activeTurnId !== turnId) {
              res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
              res.end(JSON.stringify({ ok: false, error: '该轮回复已结束，迟到生图已忽略' }));
              return;
            }
            this.pendingTurnWebImageUrls.push(assetUrl);

            let savedRefPath = '';
            try {
              fs.mkdirSync(this.mediaDir, { recursive: true });
              pruneOldMedia(this.mediaDir);
              const fname = `gpt-${Date.now()}-${out.nonce || crypto.randomBytes(4).toString('hex')}${ext}`;
              savedRefPath = path.join(this.mediaDir, fname);
              fs.writeFileSync(savedRefPath, out.buffer);
            } catch {}

            const elapsedSec = Number(((out.elapsedMs || 0) / 1000).toFixed(1));
            this.log(`GPT Image 已上传 KOOK 图床 (${elapsedSec}s, bytes=${out.buffer.length})`);
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: true, assetUrl, savedRefPath, elapsedSec }));
          } catch (err) {
            if (this.activeTurnId === turnId) {
              this.activeTurnImageSlots = Math.max(0, this.activeTurnImageSlots - 1);
            }
            const errMsg = redactSensitiveOutbound(String(err?.message || err), this.cfg.kookBotToken);
            this.log(`GPT Image 生成或上传失败: ${errMsg}`);
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: false, error: errMsg }));
          }
          return;
        }

        // Restricted read-only bot self-info endpoint (non-secret runtime metadata)
        if (req.method === 'GET' && urlPath === '/bot-info') {
          const providedWebTok = String(req.headers['x-web-image-token'] || '').trim();
          if (!providedWebTok || providedWebTok !== this.webImageToken) {
            res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: false, error: 'forbidden' }));
            return;
          }
          const cliVersion = await this.agyRunner.getCliVersion();
          const codexStatus = await this.getCodexLoginStatus();
          const activeImgEngine = normalizeImageEngine(this.cfg.imageEngine) || 'gpt';
          const info = {
            ok: true,
            cliVersion,
            model: this.cfg.model,
            effort: extractEffortLabel(this.cfg.model),
            imageEngine: activeImgEngine,
            gptImageLoggedIn: Boolean(codexStatus.loggedIn),
            silentMode: Boolean(this.cfg.silentMode),
            workspaceDir: this.botWorkspaceDir,
            workspaceAutoCleanHours: 24,
            workspaceMaxFiles: WORKSPACE_MAX_FILES,
            capabilities: [
              'search_web（文字联网搜索）',
              'web_fetch（只读抓网页正文）',
              `kook_generate_gpt_image（OpenAI GPT Image AI 生图/改图/透明底，当前默认引擎：${activeImgEngine}）`,
              'image-generator（Google Nano Banana AI 生图/改图，可按需指定或用 /img nano 设为默认）',
              '专属沙箱工作区 bot-workspace（可读写 SVG/HTML/代码文本，24小时自动清理）',
              'kook_render_svg_to_image（离线把 SVG 渲染成高清 PNG 图片发到频道）',
              'kook_send_workspace_file（把工作区 HTML/SVG/代码文件发到频道供下载）',
              '接收用户上传的 PDF、Word (.docx)、Excel (.xlsx) 及常见文本/代码文件并读取分析（2小时自动清理）',
            ],
          };
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify(info));
          return;
        }

        const provided = String(req.headers['x-ipc-token'] || '').trim();
        if (!provided || provided !== this.ipcToken) {
          res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ error: 'forbidden' }));
          return;
        }
        if (req.method === 'GET' && urlPath === '/status') {
          await this.getCodexLoginStatus({ forceRefresh: true });
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify(this.getStatus()));
          return;
        }
        if (req.method === 'POST' && urlPath === '/configure') {
          const body = await this._readJsonBody(req);
          const updated = this.updateConfig(body);
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify(updated));
          return;
        }
        if (req.method === 'POST' && urlPath === '/shutdown') {
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: true }));
          setImmediate(() => {
            void this.stop().finally(() => process.exit(0));
          });
          return;
        }
        if (req.method === 'POST' && urlPath === '/restart') {
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: true, restarting: true }));
          const restartExitCode = Number(process.env.KOOK_RESTART_EXIT_CODE || 0);
          setImmediate(() => {
            void this.stop().finally(() => {
              if (Number.isInteger(restartExitCode) && restartExitCode > 0 && restartExitCode < 126) {
                process.exit(restartExitCode);
                return;
              }
              try {
                const child = spawn(process.execPath, process.argv.slice(1), {
                  cwd: process.cwd(),
                  detached: true,
                  stdio: 'ignore',
                  windowsHide: true,
                  env: { ...process.env },
                });
                child.unref();
              } catch {}
              process.exit(0);
            });
          });
          return;
        }
        res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: 'not_found' }));
      });

      server.once('error', (err) => {
        if (err?.code === 'EADDRINUSE') {
          resolve({ acquired: false, server: null, token: '' });
        } else {
          this.log(`单实例锁端口异常 (${port}): ${err?.message || err}`);
          resolve({ acquired: false, server: null, token: '' });
        }
      });
      server.once('listening', () => {
        this.ipcToken = token;
        this.webImageToken = webImageToken;
        this.agyRunner.setWebImageIpc({ port, token: webImageToken });
        try {
          fs.mkdirSync(this.stateDir, { recursive: true });
          fs.writeFileSync(this.ipcTokenFile, token, 'utf8');
          fs.writeFileSync(this.webImageTokenFile, webImageToken, 'utf8');
        } catch {}
        resolve({ acquired: true, server, token });
      });
      server.listen(port, '127.0.0.1');
    });
  }

  async _callPrimaryIpc(method, endpoint, body = null) {
    const port = Number(this.cfg.lockPort) || DEFAULT_CONFIG.lockPort;
    const tok = fs.existsSync(this.ipcTokenFile)
      ? fs.readFileSync(this.ipcTokenFile, 'utf8').trim()
      : '';
    if (!tok) return null;
    const headers = { 'x-ipc-token': tok };
    const init = {
      method,
      headers,
      signal: AbortSignal.timeout(2500),
    };
    if (body !== null) {
      headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    const res = await fetch(`http://127.0.0.1:${port}${endpoint}`, init);
    if (!res.ok) return null;
    return await res.json();
  }

  async getEffectiveStatus() {
    if (this.standby) {
      try {
        const remote = await this._callPrimaryIpc('GET', '/status');
        if (remote) return remote;
      } catch {}
    }
    return this.getStatus();
  }

  async applyEffectiveConfig(patch = {}) {
    if (this.standby) {
      try {
        const remote = await this._callPrimaryIpc('POST', '/configure', patch);
        if (remote) return remote;
      } catch {}
    }
    return this.updateConfig(patch);
  }

  async start() {
    if (this.started) return;
    this.started = true;
    fs.mkdirSync(this.mediaDir, { recursive: true });
    fs.mkdirSync(this.stateDir, { recursive: true });
    fs.mkdirSync(this.botWorkspaceDir, { recursive: true });
    this.cfg = this.loadConfig();

    const lockPort = Number(this.cfg.lockPort) || DEFAULT_CONFIG.lockPort;
    const lockRes = await this._acquireLock(lockPort);
    if (!lockRes.acquired) {
      this.standby = true;
      this.log(`检测到已有 KOOK 实例正在运行 (127.0.0.1:${lockPort})，当前 CLI 窗口自动进入待机模式（不重复连接）。`);
      return;
    }
    this.lockServer = lockRes.server;
    this.standby = false;
    this.log(`单实例锁获取成功 (127.0.0.1:${lockPort})，启动 KOOK 桥接守护...`);
    this.agyRunner.startSweepTimer(() => Number(this.cfg.idleResetMinutes) || 55);

    const prunedInit = pruneBotWorkspace(this.botWorkspaceDir);
    pruneOldMedia(this.mediaDir);
    if (prunedInit > 0) {
      this.log(`启动时已自动清理工作区过期文件: ${prunedInit} 个`);
    }
    this.workspaceSweepTimer = setInterval(() => {
      const n = pruneBotWorkspace(this.botWorkspaceDir);
      pruneOldMedia(this.mediaDir);
      if (n > 0) this.log(`定时自动清理工作区过期文件: ${n} 个`);
    }, 60 * 60_000);
    this.workspaceSweepTimer.unref?.();

    this._syncKookConnection();

    if (!this.watchingConfig) {
      this.watchingConfig = true;
      fs.watchFile(this.configPath, { interval: 3000 }, () => {
        const prevToken = this.cfg.kookBotToken;
        const prevChannel = this.cfg.channelId;
        this.cfg = this.loadConfig();
        if (this.cfg.kookBotToken !== prevToken || this.cfg.channelId !== prevChannel) {
          this.log('检测到 config.json 变更，自动热加载配置...');
          this._syncKookConnection();
        }
      });
    }
  }

  _syncKookConnection() {
    if (this.standby || !this.started) return;
    const token = String(this.cfg.kookBotToken || '').trim();
    if (!token) {
      if (this.kook) {
        this.kook.stop();
        this.kook = null;
        this.activeToken = '';
      }
      this.log(`等待配置 KOOK Bot Token：请填写 ${this.configPath} 中的 kookBotToken（保存后 3 秒内自动上线）。`);
      return;
    }

    if (this.kook && this.activeToken === token) {
      return;
    }

    if (this.kook) {
      this.kook.stop?.();
      this.kook = null;
    }
    this.activeToken = token;
    const client = new KookClient({
      token,
      log: (msg) => this.log(msg),
    });
    client.on('event', (d) => this._handleKookEvent(d));
    this.kook = client;
    void client.start();
  }

  async stop() {
    this.started = false;
    if (this.workspaceSweepTimer) {
      clearInterval(this.workspaceSweepTimer);
      this.workspaceSweepTimer = null;
    }
    if (this.watchingConfig) {
      this.watchingConfig = false;
      try { fs.unwatchFile(this.configPath); } catch {}
    }
    if (this.kook) {
      this.kook.stop?.();
      this.kook = null;
    }
    this.agyRunner.closeAll();
    if (this.lockServer) {
      await new Promise((resolve) => {
        try {
          this.lockServer.close(() => resolve());
          this.lockServer.closeAllConnections?.();
        } catch {
          resolve();
        }
      });
      this.lockServer = null;
    }
    this.log('KOOK 桥接已随 CLI 退出并清理完毕。');
  }

  async getCodexLoginStatus({ forceRefresh = false } = {}) {
    const now = Date.now();
    if (
      !forceRefresh
      && this.lastCodexStatus
      && this.lastCodexStatus.loggedIn
      && (now - this.lastCodexCheckAt) < 30_000
    ) {
      return this.lastCodexStatus;
    }
    try {
      const st = await this.checkCodexLogin();
      this.lastCodexStatus = st;
      this.lastCodexCheckAt = now;
      return st;
    } catch (err) {
      const fallback = { available: false, loggedIn: false, statusText: String(err?.message || err) };
      this.lastCodexStatus = fallback;
      this.lastCodexCheckAt = now;
      return fallback;
    }
  }

  getStatus() {
    let state = 'stopped';
    if (this.standby) {
      state = 'standby_duplicate_window';
    } else if (!this.started) {
      state = 'stopped';
    } else if (!String(this.cfg.kookBotToken || '').trim()) {
      state = 'waiting_for_token';
    } else if (this.kook?.connected) {
      state = this.cfg.channelId ? 'connected' : 'connected_waiting_for_bind';
    } else {
      state = 'connecting';
    }

    return {
      state,
      standby: this.standby,
      botUser: this.kook?.botUser
        ? `${this.kook.botUser.username}#${this.kook.botUser.identify_num} (id=${this.kook.botUser.id})`
        : null,
      channelId: this.cfg.channelId || '(未绑定：请在目标文字频道发送 /bind 或填写 config.json)',
      ownerUserId: this.cfg.ownerUserId || '(未设定)',
      allowedUserIds: this.cfg.allowedUserIds || [],
      model: this.cfg.model,
      imageEngine: normalizeImageEngine(this.cfg.imageEngine) || 'gpt',
      codexLogin: this.lastCodexStatus,
      silentMode: Boolean(this.cfg.silentMode),
      maxTurns: this.cfg.maxTurns,
      idleResetMinutes: this.cfg.idleResetMinutes,
      queueDepth: this.queueDepth,
      activeUserSessions: this.agyRunner.getActiveSessionCount(),
      totalReplies: this.totalReplies,
      circuitCooldownSec: this.agyRunner.getCircuitRemainingSec(),
      configPath: this.configPath,
      recentLogs: this.recentLogs.slice(-12),
    };
  }

  _enqueue(taskFn) {
    this.queueDepth += 1;
    this.queueChain = this.queueChain
      .then(async () => {
        try {
          await taskFn();
        } catch (err) {
          this.log(`队列任务异常: ${err?.message || err}`);
        } finally {
          this.queueDepth = Math.max(0, this.queueDepth - 1);
        }
      });
  }

  _handleKookEvent(d) {
    if (!d || typeof d !== 'object') return;
    // 1. Only guild text channel messages (type 1, 2, 4, 9, 10), never system or bot messages
    if (d.channel_type !== 'GROUP') return;
    if (![1, 2, 4, 9, 10].includes(Number(d.type))) return;
    const authorId = String(d.author_id || '').trim();
    if (!authorId || authorId === '1') return;
    if (this.kook?.botUser?.id && authorId === String(this.kook.botUser.id)) return;
    if (d.extra?.author?.bot === true) return;

    const cfg = this.cfg;
    const allowedUsers = Array.isArray(cfg.allowedUserIds)
      ? cfg.allowedUserIds.map((x) => String(x).trim()).filter(Boolean)
      : [];
    if (allowedUsers.length > 0 && !allowedUsers.includes(authorId)) {
      return;
    }

    const targetId = String(d.target_id || '').trim();
    const msgId = String(d.msg_id || '').trim();
    const { text, imageUrls, files = [] } = extractKookMessageContent(d);
    const trimmedText = text.trim();
    const hasAttachments = imageUrls.length > 0 || files.length > 0;
    const ownerId = String(cfg.ownerUserId || '').trim();
    const isOwner = ownerId ? authorId === ownerId : false;

    // 2. Owner-only /bind command (works in any guild text channel for initial bind or re-bind)
    if (trimmedText === '/bind' && !hasAttachments) {
      const allowInitialBind = !ownerId && !String(cfg.channelId || '').trim();
      if (isOwner || allowInitialBind) {
        this._enqueue(async () => {
          const patch = { channelId: targetId };
          if (!ownerId) patch.ownerUserId = authorId;
          this.updateConfig(patch);
          this.log(`已通过 /bind 锁定唯一文字频道: channelId=${targetId} (by owner=${authorId})`);
          const confirm = escapeKMarkdownLiteral(
            `已绑定当前文字频道（ID: ${targetId}）。\n本频道可以免@直接对话，发送 # 开头的消息不触发 AI，发送 /reset 可清空会话。`,
          );
          await this.kook?.createMessage({ targetId, content: confirm, quote: msgId });
        });
      }
      return;
    }

    // 3. Hard single-channel gate (line 1 drop for all other channels or unbound state)
    if (!String(cfg.channelId || '').trim() || targetId !== String(cfg.channelId).trim()) {
      return;
    }

    // 4. Ignore empty payload
    if (!trimmedText && !hasAttachments) {
      return;
    }

    // 4b. Ignore human-to-human chat messages prefixed with '#' or '＃' (0 AI calls, 0 image downloads)
    if (isIgnoredHumanChat(d, trimmedText)) {
      return;
    }

    // 5. Owner-only /unbind command inside bound channel (preempts slow chat queue immediately)
    if (trimmedText === '/unbind' && !hasAttachments) {
      if (isOwner) {
        this.updateConfig({ channelId: '' });
        this.log(`主人已通过 /unbind 解绑文字频道 (previous=${targetId}, by owner=${authorId})`);
        const confirm = escapeKMarkdownLiteral(
          '已解绑当前文字频道。请在新的目标文字频道发送 /bind 重新绑定。',
        );
        void Promise.resolve(this.kook?.createMessage({ targetId, content: confirm, quote: msgId })).catch((err) => {
          this.log(`回复 /unbind 确认失败: ${err?.message || err}`);
        });
      }
      return;
    }

    // 5b. Owner-only /usage (alias /quota) command inside bound channel (0 AI token cost)
    if ((trimmedText === '/usage' || trimmedText === '/quota') && !hasAttachments) {
      if (isOwner) {
        this._enqueue(async () => {
          if (!this._isOwnerLive(authorId) || !this._isBoundChannelLive(targetId)) return;
          let placeholderId = '';
          try {
            placeholderId = await this.kook?.createMessage({
              targetId,
              content: escapeKMarkdownLiteral('查询额度中…'),
              quote: msgId,
            }) || '';
          } catch {}
          try {
            this.log(`主人查询账号额度: owner=${authorId}`);
            const report = await this.agyRunner.getQuotaUsage();
            await this._deliverFinalReply({
              targetId,
              msgId,
              thinkingMsgId: placeholderId,
              escapedChunks: [escapeKMarkdownLiteral(report)],
            });
          } catch (err) {
            const errDetail = redactSensitiveOutbound(String(err?.message || err), this.cfg.kookBotToken);
            this.log(`查询账号额度失败: ${errDetail}`);
            await this._deliverFinalReply({
              targetId,
              msgId,
              thinkingMsgId: placeholderId,
              escapedChunks: [escapeKMarkdownLiteral(`查询额度失败：${errDetail.slice(0, 180)}`)],
            });
          }
        });
      }
      return;
    }

    // 5c. Owner-only /silent and /active commands (0 AI token cost, preempts slow chat queue immediately)
    if (trimmedText === '/silent' && !hasAttachments) {
      if (isOwner) {
        this.updateConfig({ silentMode: true });
        this.log(`管理员开启静默模式: owner=${authorId}`);
        void Promise.resolve(this.kook?.createMessage({
          targetId,
          content: escapeKMarkdownLiteral('已开启静默模式，暂停自动回复（发送 /active 恢复）。'),
          quote: msgId,
        })).catch((err) => {
          this.log(`回复 /silent 确认失败: ${err?.message || err}`);
        });
      }
      return;
    }

    if (trimmedText === '/active' && !hasAttachments) {
      if (isOwner) {
        this.updateConfig({ silentMode: false });
        this.log(`管理员关闭静默模式: owner=${authorId}`);
        void Promise.resolve(this.kook?.createMessage({
          targetId,
          content: escapeKMarkdownLiteral('已恢复正常对话模式。'),
          quote: msgId,
        })).catch((err) => {
          this.log(`回复 /active 确认失败: ${err?.message || err}`);
        });
      }
      return;
    }

    // 5d. Owner-only /sta command (0 AI token cost; renamed from /status to avoid colliding with other bots)
    if (trimmedText === '/sta' && !hasAttachments) {
      if (isOwner) {
        this._enqueue(async () => {
          if (!this._isOwnerLive(authorId) || !this._isBoundChannelLive(targetId)) return;
          const st = this.getStatus();
          const lines = [
            `当前运行状态：${st.silentMode ? '静默待机' : '正常对话'}`,
            `当前模型：${st.model}`,
            `当前生图引擎：${st.imageEngine}`,
            `活跃会话数：${st.activeUserSessions}`,
            `累计回复：${st.totalReplies} 条`,
          ];
          if (st.circuitCooldownSec > 0) {
            lines.push(`限流冷却剩余：${st.circuitCooldownSec} 秒`);
          }
          this.log(`管理员查看状态: owner=${authorId}`);
          await this.kook?.createMessage({
            targetId,
            content: escapeKMarkdownLiteral(lines.join('\n')),
            quote: msgId,
          });
        });
      }
      return;
    }

    // 5d2. Owner-only /img (aliases /image, /imgengine) command to hot-switch default image engine (0 AI token cost)
    if (
      !hasAttachments
      && !trimmedText.includes('\n')
      && /^\/(?:img|image|imgengine)(?:\s+.*)?$/i.test(trimmedText)
    ) {
      if (isOwner) {
        this._enqueue(async () => {
          if (!this._isOwnerLive(authorId) || !this._isBoundChannelLive(targetId)) return;
          const arg = trimmedText.replace(/^\/(?:img|image|imgengine)\s*/i, '').trim();
          if (!arg) {
            const cur = normalizeImageEngine(this.cfg.imageEngine) || 'gpt';
            const codexSt = await this.getCodexLoginStatus({ forceRefresh: true });
            const lines = [
              `当前默认生图引擎：${cur}`,
              `GPT Image 状态：${codexSt.loggedIn ? '已登录' : '未登录'}`,
              '可用引擎：/img gpt | nano',
            ];
            await this.kook?.createMessage({
              targetId,
              content: escapeKMarkdownLiteral(lines.join('\n')),
              quote: msgId,
            });
            return;
          }
          const resolved = normalizeImageEngine(arg);
          if (!resolved) {
            await this.kook?.createMessage({
              targetId,
              content: escapeKMarkdownLiteral('引擎无效，仅支持：gpt、nano'),
              quote: msgId,
            });
            return;
          }
          this.updateConfig({ imageEngine: resolved });
          this.log(`管理员热切换默认生图引擎: owner=${authorId}, imageEngine=${resolved}`);
          const lines = [`已切换默认生图引擎为：${resolved}`];
          if (resolved === 'gpt') {
            const codexSt = await this.getCodexLoginStatus({ forceRefresh: true });
            if (!codexSt.loggedIn) {
              lines.push('提示：当前 Codex 尚未登录，请先运行登录脚本');
            }
          }
          await this.kook?.createMessage({
            targetId,
            content: escapeKMarkdownLiteral(lines.join('\n')),
            quote: msgId,
          });
        });
      }
      return;
    }

    // 5e. Owner-only /effort (alias /model) command to hot-switch thinking level (0 AI token cost)
    if (
      !hasAttachments
      && !trimmedText.includes('\n')
      && /^\/(?:effort|model)(?:\s+.*)?$/i.test(trimmedText)
    ) {
      if (isOwner) {
        this._enqueue(async () => {
          if (!this._isOwnerLive(authorId) || !this._isBoundChannelLive(targetId)) return;
          const arg = trimmedText.replace(/^\/(?:effort|model)\s*/i, '').trim();
          if (!arg) {
            const cur = this.cfg.model;
            const reply = `当前思考强度：${extractEffortLabel(cur)}\n可用档位：/effort low | medium | high | xhigh`;
            await this.kook?.createMessage({ targetId, content: escapeKMarkdownLiteral(reply), quote: msgId });
            return;
          }
          const resolved = resolveEffortModel(this.cfg.model, arg);
          if (!resolved) {
            const reply = '档位无效，仅支持：low、medium、high、xhigh';
            await this.kook?.createMessage({ targetId, content: escapeKMarkdownLiteral(reply), quote: msgId });
            return;
          }
          this.updateConfig({ model: resolved.model });
          this.log(`管理员热切换模型档位: owner=${authorId}, model=${resolved.model}`);
          const reply = `已切换思考强度为：${resolved.level}`;
          await this.kook?.createMessage({ targetId, content: escapeKMarkdownLiteral(reply), quote: msgId });
        });
      }
      return;
    }

    // 5f. Owner-only /reset all command (clears every active user session and disk artifacts)
    if (!hasAttachments && !trimmedText.includes('\n') && /^\/reset\s+all$/i.test(trimmedText)) {
      if (isOwner) {
        this._enqueue(async () => {
          if (!this._isOwnerLive(authorId) || !this._isBoundChannelLive(targetId)) return;
          const count = await this.agyRunner.resetAllUsers();
          this.userLastImageEngine.clear();
          this.log(`管理员清空全部会话: owner=${authorId}, count=${count}`);
          const doneText = escapeKMarkdownLiteral(`已清空全部会话，共 ${count} 个。`);
          await this.kook?.createMessage({ targetId, content: doneText, quote: msgId });
        });
      }
      return;
    }

    // 6. Public /reset command (anyone in bound channel can clear their own session unless silentMode for non-owner)
    if (trimmedText === '/reset' && !hasAttachments) {
      if (!this.cfg.silentMode || isOwner) {
        this._enqueue(async () => {
          if (!this._isBoundChannelLive(targetId) || !this._isUserAllowedLive(authorId)) return;
          if (this.cfg.silentMode && !this._isOwnerLive(authorId)) return;
          await this.agyRunner.resetUser(authorId);
          this.userLastImageEngine.delete(authorId);
          this.log(`用户重置会话: user=${authorId}`);
          const doneText = escapeKMarkdownLiteral('已清空你的当前对话，下一条消息将开启新会话。');
          await this.kook?.createMessage({ targetId, content: doneText, quote: msgId });
        });
      }
      return;
    }

    // 6b. Silent mode gate: ignore all normal messages & non-owner unknown commands quietly
    if (this.cfg.silentMode) {
      return;
    }

    // 7. Foolproof unknown slash-command guard (0 AI token cost, won't block paths like /etc/hosts)
    if (
      !hasAttachments
      && !trimmedText.includes('\n')
      && /^\/[a-zA-Z0-9_-]{1,24}(?:\s.*)?$/.test(trimmedText)
    ) {
      this._enqueue(async () => {
        if (this.cfg.silentMode || !this._isBoundChannelLive(targetId) || !this._isUserAllowedLive(authorId)) return;
        this.log(`拦截未知斜杠指令: user=${authorId}, cmd=${trimmedText.slice(0, 40)}`);
        const hint = this._isOwnerLive(authorId)
          ? '未知指令（支持：/reset、/reset all、/sta、/usage、/effort、/img、/silent、/active、/bind、/unbind）。'
          : '未知指令（仅支持发送 /reset 清空你的当前对话）。';
        await this.kook?.createMessage({ targetId, content: escapeKMarkdownLiteral(hint), quote: msgId });
      });
      return;
    }

    // 8. Normal turn: zero debounce, strictly serialized in single FIFO queue
    const quoteInfo = extractKookQuoteInfo(d);
    this._enqueue(async () => {
      await this._processUserMessage({ targetId, msgId, authorId, text: trimmedText, imageUrls, files, quoteInfo });
    });
  }

  async _processUserMessage({ targetId, msgId, authorId, text, imageUrls = [], files = [], quoteInfo = null }) {
    if (!this.kook) return;
    // Re-check live channel/permission/silent state when queued task starts running
    if (this.cfg.silentMode || !this._isBoundChannelLive(targetId) || !this._isUserAllowedLive(authorId)) {
      return;
    }
    let thinkingMsgId = '';
    try {
      thinkingMsgId = await this.kook.createMessage({
        targetId,
        content: escapeKMarkdownLiteral('思考中…'),
        quote: msgId,
      });
    } catch (err) {
      this.log(`发送“思考中…”失败: ${err?.message || err}`);
    }

    // Resolve quoted message context (and fetch live edited content via /message/view if stale/incomplete)
    let resolvedQuote = quoteInfo
      ? { ...quoteInfo, imageUrls: [...(quoteInfo.imageUrls || [])], files: [...(quoteInfo.files || [])] }
      : null;
    if (resolvedQuote && resolvedQuote.quoteId) {
      const needsViewLookup = (!resolvedQuote.text && resolvedQuote.imageUrls.length === 0 && resolvedQuote.files.length === 0)
        || resolvedQuote.text === '思考中…'
        || resolvedQuote.text === '查询额度中…';
      if (needsViewLookup && typeof this.kook.getMessageView === 'function') {
        try {
          const viewed = await this.kook.getMessageView(resolvedQuote.quoteId);
          if (viewed && typeof viewed === 'object') {
            const parsedView = extractKookMessageContent(viewed);
            if (parsedView.text || parsedView.imageUrls.length > 0 || (parsedView.files && parsedView.files.length > 0)) {
              resolvedQuote.text = parsedView.text;
              resolvedQuote.imageUrls = parsedView.imageUrls;
              resolvedQuote.files = parsedView.files || [];
            }
            if (viewed.author) {
              resolvedQuote.authorId = String(viewed.author.id || resolvedQuote.authorId || '').trim();
              resolvedQuote.authorName = String(viewed.author.nickname || viewed.author.username || resolvedQuote.authorName || '群成员').trim();
            }
          }
        } catch (err) {
          this.log(`补查引用消息详情失败 (${resolvedQuote.quoteId}): ${err?.message || err}`);
        }
      }
    }

    // Combine quoted images (first) + current message images (deduplicated, max 4)
    const combinedImageUrls = [];
    for (const u of [...(resolvedQuote?.imageUrls || []), ...imageUrls]) {
      if (u && !combinedImageUrls.includes(u) && combinedImageUrls.length < 4) {
        combinedImageUrls.push(u);
      }
    }

    // Combine quoted files (first) + current message files (deduplicated, max 3)
    const combinedFiles = [];
    for (const f of [...(resolvedQuote?.files || []), ...files]) {
      if (f?.url && !combinedFiles.some((x) => x.url === f.url) && combinedFiles.length < MAX_INCOMING_FILES_PER_TURN) {
        combinedFiles.push(f);
      }
    }

    const downloadedPaths = [];
    const failedImageCount = { count: 0 };
    for (const url of combinedImageUrls) {
      try {
        const localPath = await this.downloadImage(url, this.mediaDir);
        downloadedPaths.push(localPath);
      } catch (err) {
        failedImageCount.count += 1;
        this.log(`下载 KOOK 图片失败 (${stripUrlQuery(url)}): ${err?.message || err}`);
      }
    }

    const downloadedFiles = [];
    const failedFileReasons = [];
    for (const f of combinedFiles) {
      try {
        const prepared = await this.downloadFile(f, this.mediaDir);
        downloadedFiles.push(prepared);
        this.log(`已接收并准备文件: name=${prepared.originalName}, kind=${prepared.kind}, bytes=${prepared.sizeBytes}`);
      } catch (err) {
        const reason = redactSensitiveOutbound(String(err?.message || err), this.cfg.kookBotToken);
        failedFileReasons.push(reason);
        this.log(`接收/解析 KOOK 文件失败 (${f.name || stripUrlQuery(f.url)}): ${reason}`);
      }
    }

    const quotedText = String(resolvedQuote?.text || '').trim();
    if (!text && !quotedText && downloadedPaths.length === 0 && downloadedFiles.length === 0) {
      const failText = failedFileReasons.length > 0
        ? failedFileReasons[0]
        : '图片下载失败或格式不支持，请换一张图片重试。';
      const failMsg = escapeKMarkdownLiteral(failText);
      await this._deliverFinalReply({ targetId, msgId, thinkingMsgId, escapedChunks: [failMsg] });
      return;
    }

    const promptParts = [];
    if (quotedText) {
      const isBotQuote = this.kook.botUser?.id && resolvedQuote.authorId === String(this.kook.botUser.id);
      const speaker = isBotQuote ? 'Gemini(你之前的回复)' : (resolvedQuote.authorName || '群成员');
      promptParts.push(`[引用了 ${speaker} 的消息：「${quotedText.slice(0, 1500)}」]`);
    } else if (resolvedQuote && resolvedQuote.imageUrls.length > 0) {
      const isBotQuote = this.kook.botUser?.id && resolvedQuote.authorId === String(this.kook.botUser.id);
      const speaker = isBotQuote ? 'Gemini(你之前发送的图片)' : (resolvedQuote.authorName || '群成员');
      promptParts.push(`[引用了 ${speaker} 发送的图片]`);
    } else if (resolvedQuote && resolvedQuote.files.length > 0) {
      const isBotQuote = this.kook.botUser?.id && resolvedQuote.authorId === String(this.kook.botUser.id);
      const speaker = isBotQuote ? 'Gemini(你之前发送的文件)' : (resolvedQuote.authorName || '群成员');
      const names = resolvedQuote.files.map((x) => x.name || '文件').join('、');
      promptParts.push(`[引用了 ${speaker} 发送的文件：${names}]`);
    }
    if (text) {
      promptParts.push(text);
    }
    let promptText = promptParts.join('\n\n').trim();
    if (failedImageCount.count > 0) {
      promptText = `${promptText}\n(注：有 ${failedImageCount.count} 张附图下载失败，已跳过)`.trim();
    }
    if (failedFileReasons.length > 0) {
      promptText = `${promptText}\n(注：以下附件未能读取：${failedFileReasons.join('；')})`.trim();
    }

    const activeImgEngine = normalizeImageEngine(this.cfg.imageEngine) || 'gpt';
    const prevNotifiedEngine = this.userLastImageEngine.get(authorId);
    if (activeImgEngine === 'nano') {
      promptText = `${promptText}\n\n[默认生图引擎：nano；除非用户明确要求用 GPT Image，否则 AI 画图/改图请用 image-generator]`.trim();
      this.userLastImageEngine.set(authorId, 'nano');
    } else {
      if (prevNotifiedEngine === 'nano') {
        promptText = `${promptText}\n\n[默认生图引擎已切回：gpt；除非用户明确要求用 Nano Banana，否则 AI 画图/改图请用 kook_generate_gpt_image]`.trim();
      }
      this.userLastImageEngine.set(authorId, 'gpt');
    }

    const turnId = crypto.randomBytes(8).toString('hex');
    try {
      this.activeTurnId = turnId;
      this.activeTurnImageSlots = 0;
      this.activeTurnFileSlots = 0;
      this.pendingTurnWebImageUrls = [];
      this.pendingTurnFiles = [];
      this.log(`开始处理消息: user=${authorId}, textLen=${promptText.length}, images=${downloadedPaths.length}, files=${downloadedFiles.length}`);
      const result = await this.agyRunner.runTurn({
        userId: authorId,
        text: promptText,
        imagePaths: downloadedPaths,
        fileItems: downloadedFiles,
        cfg: this.cfg,
      });

      const plain = stripMarkdownToPlainText(result.text);
      let safePlain = redactSensitiveOutbound(plain, this.cfg.kookBotToken);
      const generatedImages = Array.isArray(result.generatedImages) ? result.generatedImages : [];
      const uploadedImageUrls = [...this.pendingTurnWebImageUrls];
      const queuedFiles = [...this.pendingTurnFiles];
      // Close this turn's media window before sending so late async MCP completions cannot leak
      if (this.activeTurnId === turnId) {
        this.activeTurnId = '';
        this.activeTurnImageSlots = 0;
        this.activeTurnFileSlots = 0;
      }
      this.pendingTurnWebImageUrls = [];
      this.pendingTurnFiles = [];
      for (const imgPath of generatedImages) {
        try {
          const assetUrl = await this.kook.uploadAsset(imgPath);
          uploadedImageUrls.push(assetUrl);
        } catch (uploadErr) {
          this.log(`上传生成图片到 KOOK 失败 (${path.basename(imgPath)}): ${uploadErr?.message || uploadErr}`);
        }
      }

      if (uploadedImageUrls.length > 0 || queuedFiles.length > 0) {
        const cleanedReply = cleanReplyWhenImagesAttached(safePlain);
        if (cleanedReply) {
          const chunks = splitEscapedKMarkdownChunks(cleanedReply, 2800);
          await this._deliverFinalReply({ targetId, msgId, thinkingMsgId, escapedChunks: chunks });
        }
        for (const imageUrl of uploadedImageUrls) {
          await this.kook.createImageMessage({ targetId, imageUrl, quote: msgId });
        }
        for (const fileItem of queuedFiles) {
          await this.kook.createFileMessage({
            targetId,
            fileUrl: fileItem.fileUrl,
            filename: fileItem.filename,
            size: fileItem.size,
            quote: msgId,
          });
        }
        if (!cleanedReply && thinkingMsgId) {
          try {
            await this.kook.deleteMessage(thinkingMsgId);
          } catch {
            try {
              await this.kook.updateMessage({
                msgId: thinkingMsgId,
                content: escapeKMarkdownLiteral(uploadedImageUrls.length > 0 ? '已生成图片：' : '已发送文件：'),
              });
            } catch {}
          }
        }
        this.totalReplies += 1;
        this.log(`回复完成: user=${authorId}, turns=${result.turns}, imagesOut=${uploadedImageUrls.length}, filesOut=${queuedFiles.length}`);
      } else {
        if (generatedImages.length > 0) {
          safePlain = `${safePlain}\n(注：生成的图片上传 KOOK 失败，请稍后重试)`.trim();
        }
        const chunks = splitEscapedKMarkdownChunks(safePlain, 2800);
        await this._deliverFinalReply({ targetId, msgId, thinkingMsgId, escapedChunks: chunks });
        this.totalReplies += 1;
        this.log(`回复完成: user=${authorId}, turns=${result.turns}, chunks=${chunks.length}`);
      }
    } catch (err) {
      if (this.activeTurnId === turnId) {
        this.activeTurnId = '';
        this.activeTurnImageSlots = 0;
        this.activeTurnFileSlots = 0;
      }
      this.pendingTurnWebImageUrls = [];
      this.pendingTurnFiles = [];
      const errDetail = redactSensitiveOutbound(String(err?.message || err), this.cfg.kookBotToken);
      this.log(`处理消息失败 (user=${authorId}): ${errDetail}`);
      const isModeration = /code=40011|moderation regulations/i.test(errDetail);
      const friendly = escapeKMarkdownLiteral(
        isModeration
          ? '回复内容触发了 KOOK 平台审核被拦截，可换个问法重试。'
          : `暂时无法回复：${errDetail.slice(0, 180)}`,
      );
      await this._deliverFinalReply({ targetId, msgId, thinkingMsgId, escapedChunks: [friendly] });
    } finally {
      if (this.activeTurnId === turnId) {
        this.activeTurnId = '';
        this.activeTurnImageSlots = 0;
        this.activeTurnFileSlots = 0;
      }
    }
  }

  async _deliverFinalReply({ targetId, msgId, thinkingMsgId, escapedChunks }) {
    if (!this.kook || !Array.isArray(escapedChunks) || escapedChunks.length === 0) return;

    let startIndex = 0;
    if (thinkingMsgId) {
      try {
        await this.kook.updateMessage({ msgId: thinkingMsgId, content: escapedChunks[0] });
        startIndex = 1;
      } catch (err) {
        const msg = String(err?.message || err);
        if (/code=40011|moderation regulations/i.test(msg)) {
          throw err;
        }
        this.log(`编辑“思考中…”消息失败，降级为新发消息: ${msg}`);
      }
    }

    for (let i = startIndex; i < escapedChunks.length; i++) {
      await this.kook.createMessage({
        targetId,
        content: escapedChunks[i],
        quote: i === 0 ? msgId : '',
      });
    }
  }
}
