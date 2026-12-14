import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SRC_DIR = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(SRC_DIR, '..');

export const DEFAULT_DATA_DIR = path.resolve(
  process.env.KOOK_BRIDGE_DATA_DIR || path.join(REPO_ROOT, 'data'),
);
export const DEFAULT_MEDIA_DIR = path.resolve(
  process.env.KOOK_BRIDGE_MEDIA_DIR || path.join(DEFAULT_DATA_DIR, 'media'),
);
export const DEFAULT_BOT_WORKSPACE_DIR = path.resolve(
  process.env.KOOK_BRIDGE_WORKSPACE_DIR || path.join(DEFAULT_DATA_DIR, 'bot-workspace'),
);
export const DEFAULT_SANDBOX_DIR = path.resolve(
  process.env.KOOK_BRIDGE_SANDBOX_DIR || path.join(REPO_ROOT, 'sandbox'),
);
export const DEFAULT_STATE_DIR = path.join(DEFAULT_DATA_DIR, 'state');
export const DEFAULT_CONFIG_PATH = path.join(DEFAULT_DATA_DIR, 'config.json');
export const DEFAULT_WEB_TOKEN_PATH = path.join(DEFAULT_STATE_DIR, 'web-image-token');
export const DEFAULT_AGY_BINARY = process.env.AGY_BINARY || 'agy';
export const DEFAULT_CODEX_BINARY = process.env.CODEX_BINARY || 'codex';
