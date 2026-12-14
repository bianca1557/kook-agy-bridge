import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HOOK_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_DATA_DIR = path.resolve(
  process.env.KOOK_BRIDGE_DATA_DIR || path.resolve(HOOK_DIR, '..', '..', 'data'),
);

export const MEDIA_ROOT = path.resolve(
  process.env.KOOK_BRIDGE_MEDIA_DIR || path.join(DEFAULT_DATA_DIR, 'media'),
);
export const BOT_WORKSPACE_ROOT = path.resolve(
  process.env.KOOK_BRIDGE_WORKSPACE_DIR || path.join(DEFAULT_DATA_DIR, 'bot-workspace'),
);

const ALLOWED_IMAGE_EXT_RE = /\.(png|jpe?g|webp|gif)$/i;
const ALLOWED_MEDIA_READ_EXT_RE = /\.(png|jpe?g|webp|gif|pdf|txt|md|markdown|json|jsonl|csv|tsv|xml|ya?ml|toml|ini|cfg|conf|log|html?|css|svg|m?js|cjs|tsx?|jsx|py|java|c|cpp|h|hpp|cs|go|rs|rb|php|sql)$/i;
const ALLOWED_WORKSPACE_WRITE_EXT_RE = /\.(?:svg|html?|css|m?js|ts|py|json|txt|md|xml|csv|ya?ml)$/i;
const ALLOWED_WORKSPACE_READ_EXT_RE = /\.(?:svg|html?|css|m?js|ts|py|json|txt|md|xml|csv|ya?ml|png|jpe?g|webp|gif)$/i;
const MAX_WORKSPACE_WRITE_BYTES = 512 * 1024;
const PRODUCT_DIRS = ['antigravity-cli', 'antigravity', 'antigravity-ide'];

const ALLOWED_MCP_SERVERS = new Set([
  'web-image',
  'kook-web-image_web-image',
  'kook-web-image',
]);

const ALLOWED_MCP_TOOLS = new Set([
  'web_fetch',
  'kook_render_svg_to_image',
  'kook_send_workspace_file',
  'kook_list_workspace_files',
  'kook_bot_info',
  'kook_generate_gpt_image',
]);

const DIRECT_WEB_IMAGE_TOOL_RE = /^(?:mcp__?(?:kook-web-image_)?web-image__?|(?:kook-web-image_)?web-image[:/])?(web_fetch|kook_render_svg_to_image|kook_send_workspace_file|kook_list_workspace_files|kook_bot_info|kook_generate_gpt_image)$/;
const ALLOWED_MCP_SCHEMA_REL_RE = /^(?:kook-web-image_)?web-image\/[^/\\]+\.(?:json|md)$/i;
const WEB_IMAGE_PERMISSION_OVERRIDES = ['mcp(web-image/*)', 'mcp(kook-web-image_web-image/*)'];

const ALLOWED_EXACT_TOOLS = new Set([
  'search_web',
  'update_focus',
  'update_steps',
  'send_message',
]);

const READ_TOOLS = new Set([
  'read_file',
  'view_file',
]);

const WRITE_TOOLS = new Set([
  'write_file',
  'edit_file',
]);

function parseArgsObject(raw) {
  if (!raw) return null;
  if (typeof raw === 'object' && !Array.isArray(raw)) return raw;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
      } catch {}
    }
  }
  return null;
}

function normalizeFilePath(raw) {
  let s = String(raw ?? '').trim();
  if (!s || s.includes('\0')) return '';
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    s = s.slice(1, -1).trim();
  }
  if (!s || s.includes('\0')) return '';
  if (/^(?:\\\\|\/\/)/.test(s)) return '';
  if (/^file:\/\//i.test(s)) {
    try {
      s = fileURLToPath(s);
    } catch {
      return '';
    }
    if (/^(?:\\\\|\/\/)/.test(s)) return '';
  }
  return s;
}

function isWithinDir(baseDir, candidatePath) {
  const base = path.resolve(baseDir);
  const target = path.resolve(candidatePath);
  const rel = path.relative(base.toLowerCase(), target.toLowerCase());
  return Boolean(rel) && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function getAllowedImageRoots(payload) {
  const home = os.homedir();
  const roots = [
    MEDIA_ROOT,
    ...PRODUCT_DIRS.map((d) => path.resolve(home, '.gemini', d, 'brain')),
  ];
  const artifactDir = normalizeFilePath(payload?.artifactDirectoryPath || payload?.artifact_directory_path || '');
  if (artifactDir) {
    roots.push(path.resolve(artifactDir));
  }
  return roots;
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

function isAllowedWorkspaceFile(rawPath, { forWrite = false } = {}) {
  const normalized = normalizeFilePath(rawPath);
  if (!normalized) return false;
  let abs;
  try {
    abs = path.resolve(normalized);
  } catch {
    return false;
  }
  const extRe = forWrite ? ALLOWED_WORKSPACE_WRITE_EXT_RE : ALLOWED_WORKSPACE_READ_EXT_RE;
  if (!extRe.test(abs)) return false;
  if (!isWithinDir(BOT_WORKSPACE_ROOT, abs)) return false;

  try {
    fs.mkdirSync(BOT_WORKSPACE_ROOT, { recursive: true });
    const realRoot = fs.realpathSync(BOT_WORKSPACE_ROOT);
    const existing = findDeepestExisting(abs);
    if (!existing) return false;
    const realExisting = fs.realpathSync(existing);
    const sameAsRoot = realExisting.toLowerCase() === realRoot.toLowerCase();
    if (!sameAsRoot && !isWithinDir(realRoot, realExisting)) return false;
    if (!forWrite) {
      if (!fs.existsSync(abs)) return false;
      const realFile = fs.realpathSync(abs);
      if (!isWithinDir(realRoot, realFile)) return false;
      return fs.statSync(realFile).isFile();
    }
    return true;
  } catch {
    return false;
  }
}

function estimateWritePayloadBytes(args) {
  let total = 0;
  if (typeof args.Content === 'string') total += Buffer.byteLength(args.Content, 'utf8');
  if (typeof args.content === 'string') total += Buffer.byteLength(args.content, 'utf8');
  if (typeof args.Replacement === 'string') total += Buffer.byteLength(args.Replacement, 'utf8');
  if (Array.isArray(args.Edits)) {
    for (const e of args.Edits) {
      if (typeof e?.Replacement === 'string') total += Buffer.byteLength(e.Replacement, 'utf8');
    }
  }
  return total;
}

function isAllowedMcpSchemaFile(rawPath) {
  const normalized = normalizeFilePath(rawPath);
  if (!normalized) return false;
  let abs;
  try {
    abs = path.resolve(normalized);
  } catch {
    return false;
  }
  const home = os.homedir();
  const mcpRoots = PRODUCT_DIRS.map((d) => path.resolve(home, '.gemini', d, 'mcp'));
  const matchesSchema = (candidate) => mcpRoots.some((root) => {
    const rel = path.relative(root.toLowerCase(), candidate.toLowerCase());
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return false;
    return ALLOWED_MCP_SCHEMA_REL_RE.test(rel.replace(/\\/g, '/'));
  });
  if (!matchesSchema(abs)) return false;
  try {
    if (fs.existsSync(abs)) {
      const real = fs.realpathSync(abs);
      if (!matchesSchema(real)) return false;
      return fs.statSync(real).isFile();
    }
  } catch {
    return false;
  }
  return true;
}

function isAllowedMediaReadFile(rawPath) {
  const normalized = normalizeFilePath(rawPath);
  if (!normalized) return false;
  let abs;
  try {
    abs = path.resolve(normalized);
  } catch {
    return false;
  }
  if (!ALLOWED_MEDIA_READ_EXT_RE.test(abs)) return false;
  if (!isWithinDir(MEDIA_ROOT, abs)) return false;
  try {
    if (!fs.existsSync(abs)) return false;
    const real = fs.realpathSync(abs);
    if (!ALLOWED_MEDIA_READ_EXT_RE.test(real)) return false;
    const realRoot = fs.existsSync(MEDIA_ROOT) ? fs.realpathSync(MEDIA_ROOT) : MEDIA_ROOT;
    if (!isWithinDir(realRoot, real)) return false;
    return fs.statSync(real).isFile();
  } catch {
    return false;
  }
}

function isAllowedImageFile(rawPath, payload = null) {
  const normalized = normalizeFilePath(rawPath);
  if (!normalized) return false;

  let abs;
  try {
    abs = path.resolve(normalized);
  } catch {
    return false;
  }
  if (!ALLOWED_IMAGE_EXT_RE.test(abs)) return false;

  const roots = getAllowedImageRoots(payload);
  const matchesRoot = (candidate) => roots.some((root) => isWithinDir(root, candidate));
  if (!matchesRoot(abs)) return false;

  try {
    if (!fs.existsSync(abs)) return false;
    const real = fs.realpathSync(abs);
    if (!ALLOWED_IMAGE_EXT_RE.test(real)) return false;
    if (!matchesRoot(real)) return false;
    return fs.statSync(real).isFile();
  } catch {
    return false;
  }
}

function extractImagePathList(args) {
  const candidates = [
    args.ImagePaths,
    args.imagePaths,
    args.image_paths,
    args.ReferenceImages,
    args.referenceImages,
    args.reference_images,
    args.InputImages,
    args.inputImages,
    args.input_images,
  ];
  const paths = [];
  for (const raw of candidates) {
    if (raw === undefined || raw === null) continue;
    let val = raw;
    if (typeof val === 'string') {
      const trimmed = val.trim();
      if (!trimmed) continue;
      if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
        try {
          val = JSON.parse(trimmed);
        } catch {
          paths.push(trimmed);
          continue;
        }
      } else {
        paths.push(trimmed);
        continue;
      }
    }
    if (Array.isArray(val)) {
      for (const item of val) {
        if (typeof item === 'string' && item.trim()) {
          paths.push(item.trim());
        } else if (item !== undefined && item !== null) {
          paths.push(String(item));
        }
      }
    }
  }
  return paths;
}

export function decide(payload) {
  const toolCall = payload?.toolCall && typeof payload.toolCall === 'object' ? payload.toolCall : {};
  const toolName = String(toolCall.name || payload?.tool_name || payload?.name || '').trim();
  const args = parseArgsObject(toolCall.args)
    || parseArgsObject(toolCall.arguments)
    || parseArgsObject(toolCall.parameters)
    || parseArgsObject(toolCall.input)
    || parseArgsObject(payload?.tool_input)
    || parseArgsObject(payload?.arguments)
    || parseArgsObject(payload?.args)
    || {};

  if (!toolName) {
    return {
      decision: 'deny',
      reason: '安全沙箱：工具名为空，按 fail-closed 策略拒绝。',
    };
  }

  if (ALLOWED_EXACT_TOOLS.has(toolName)) {
    return { decision: 'allow' };
  }

  if (toolName === 'call_mcp_tool') {
    const serverName = String(args.ServerName ?? args.serverName ?? args.server_name ?? '').trim();
    const innerTool = String(args.ToolName ?? args.toolName ?? args.tool_name ?? '').trim();
    if (ALLOWED_MCP_SERVERS.has(serverName) && ALLOWED_MCP_TOOLS.has(innerTool)) {
      return { decision: 'allow', permissionOverrides: WEB_IMAGE_PERMISSION_OVERRIDES };
    }
    return {
      decision: 'deny',
      reason: `安全沙箱：仅允许调用受控搜图 MCP (web-image)，禁止调用 "${serverName || 'unknown'}/${innerTool || 'unknown'}"。`,
    };
  }

  if (DIRECT_WEB_IMAGE_TOOL_RE.test(toolName)) {
    return { decision: 'allow', permissionOverrides: WEB_IMAGE_PERMISSION_OVERRIDES };
  }

  if (toolName === 'invoke_subagent') {
    const typeName = String(args.TypeName ?? args.typeName ?? args.type_name ?? '').trim();
    if (typeName === 'image-generator') {
      return { decision: 'allow' };
    }
    return {
      decision: 'deny',
      reason: `安全沙箱：仅允许调用 image-generator 生图子智能体，禁止调度 "${typeName || 'unknown'}"。`,
    };
  }

  if (toolName === 'generate_image') {
    const refPaths = extractImagePathList(args);
    for (const p of refPaths) {
      if (!isAllowedImageFile(p, payload)) {
        return {
          decision: 'deny',
          reason: '安全沙箱：generate_image 参考图路径不在允许的媒体或会话产物图片目录内。',
        };
      }
    }
    return { decision: 'allow' };
  }

  if (WRITE_TOOLS.has(toolName)) {
    const targetPath = args.Path ?? args.AbsolutePath ?? args.path ?? args.file_path ?? args.filePath ?? args.TargetFile ?? '';
    if (!isAllowedWorkspaceFile(targetPath, { forWrite: true })) {
      return {
        decision: 'deny',
        reason: `安全沙箱：仅允许在专属工作区 (${BOT_WORKSPACE_ROOT}) 内写入安全文本/代码/SVG/HTML 文件，禁止写入其他目录或可执行文件。`,
      };
    }
    if (estimateWritePayloadBytes(args) > MAX_WORKSPACE_WRITE_BYTES) {
      return {
        decision: 'deny',
        reason: '安全沙箱：单次写入内容超过 512KB 上限，已拒绝。',
      };
    }
    return { decision: 'allow' };
  }

  if (READ_TOOLS.has(toolName)) {
    const targetPath = args.Path ?? args.AbsolutePath ?? args.path ?? args.file_path ?? args.filePath ?? args.TargetFile ?? '';
    if (
      isAllowedImageFile(targetPath, payload)
      || isAllowedMediaReadFile(targetPath)
      || isAllowedMcpSchemaFile(targetPath)
      || isAllowedWorkspaceFile(targetPath, { forWrite: false })
    ) {
      return { decision: 'allow' };
    }
    return {
      decision: 'deny',
      reason: '安全沙箱：仅允许读取专属工作区、media 附件/会话图片或受控 MCP schema，禁止读取其他本机文件。',
    };
  }

  return {
    decision: 'deny',
    reason: `安全沙箱：KOOK 聊天会话禁止调用 "${toolName}"。`,
  };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  let raw = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    raw += chunk;
  });
  process.stdin.on('end', () => {
    try {
      const payload = raw.trim() ? JSON.parse(raw) : {};
      process.stdout.write(JSON.stringify(decide(payload)));
    } catch (err) {
      process.stdout.write(JSON.stringify({
        decision: 'deny',
        reason: `安全沙箱解析失败（fail-closed）：${err?.message || err}`,
      }));
    }
  });
}
