#!/usr/bin/env node
/**
 * Zero-dependency MCP stdio server + KOOK bridge lifecycle daemon.
 *
 * - Automatically spawned by `agy` CLI when mounted as a workspace plugin.
 * - Automatically shuts down KOOK WebSocket and all worker processes when `agy` CLI closes stdin.
 * - Supports both newline-delimited JSON-RPC (MCP stdio spec) and Content-Length framing.
 * - Skips starting KOOK when KOOK_BOT_WORKER=1 to guarantee zero recursive connections.
 */

import { KookBridgeService } from './bridge-service.mjs';

const IS_WORKER = process.env.KOOK_BOT_WORKER === '1';
const bridge = IS_WORKER ? null : new KookBridgeService();

let framingMode = null; // 'ndjson' | 'content-length'
let inputBuffer = Buffer.alloc(0);
let shuttingDown = false;

const TOOLS = [
  {
    name: 'kook_status',
    description: '查看当前 KOOK 机器人的连接状态、绑定频道 ID、排队数、活跃会话数与最近日志。',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'kook_configure',
    description: '更新 KOOK 机器人配置（如 kookBotToken、channelId、allowedUserIds 或 model）并自动热加载。',
    inputSchema: {
      type: 'object',
      properties: {
        kookBotToken: { type: 'string', description: 'KOOK 开发者后台获取的 Bot Token' },
        channelId: { type: 'string', description: '允许对话的唯一 KOOK 文字子频道 ID' },
        ownerUserId: { type: 'string', description: '主人 KOOK 用户 ID（仅主人可使用 /bind 与 /unbind）' },
        allowedUserIds: {
          type: 'array',
          items: { type: 'string' },
          description: '可选：限制仅允许哪些 KOOK 用户 ID 使用（留空数组表示频道内所有成员可用）',
        },
        model: { type: 'string', description: '使用的 Gemini 模型 ID（默认 gemini-4-hydrogen-medium）' },
      },
      additionalProperties: false,
    },
  },
];

function sendJsonRpc(msg) {
  const json = JSON.stringify(msg);
  if (framingMode === 'content-length') {
    const len = Buffer.byteLength(json, 'utf8');
    process.stdout.write(`Content-Length: ${len}\r\n\r\n${json}`);
  } else {
    process.stdout.write(json + '\n');
  }
}

async function handleRequest(req) {
  const id = req?.id;
  const method = String(req?.method || '');
  const params = req?.params && typeof req.params === 'object' ? req.params : {};

  // Notifications have no id and expect no reply
  if (id === undefined || id === null) {
    return;
  }

  try {
    if (method === 'initialize') {
      sendJsonRpc({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: String(params.protocolVersion || '2024-11-05'),
          capabilities: {
            tools: {},
          },
          serverInfo: {
            name: 'kook-bridge',
            version: '1.0.0',
          },
        },
      });
      return;
    }

    if (method === 'ping') {
      sendJsonRpc({ jsonrpc: '2.0', id, result: {} });
      return;
    }

    if (method === 'tools/list') {
      sendJsonRpc({
        jsonrpc: '2.0',
        id,
        result: { tools: TOOLS },
      });
      return;
    }

    if (method === 'tools/call') {
      const toolName = String(params.name || '');
      const args = params.arguments && typeof params.arguments === 'object' ? params.arguments : {};

      if (IS_WORKER || !bridge) {
        sendJsonRpc({
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: JSON.stringify({ state: 'worker_disabled' }, null, 2) }],
          },
        });
        return;
      }

      if (toolName === 'kook_status') {
        const status = await bridge.getEffectiveStatus();
        sendJsonRpc({
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: JSON.stringify(status, null, 2) }],
          },
        });
        return;
      }

      if (toolName === 'kook_configure') {
        const updated = await bridge.applyEffectiveConfig(args);
        sendJsonRpc({
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: JSON.stringify(updated, null, 2) }],
          },
        });
        return;
      }

      sendJsonRpc({
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `Unknown tool: ${toolName}` },
      });
      return;
    }

    sendJsonRpc({
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    });
  } catch (err) {
    sendJsonRpc({
      jsonrpc: '2.0',
      id,
      error: { code: -32603, message: err?.message || String(err) },
    });
  }
}

function drainInputBuffer() {
  while (inputBuffer.length > 0) {
    // Trim leading CR/LF whitespace between frames
    let start = 0;
    while (start < inputBuffer.length && (inputBuffer[start] === 0x0d || inputBuffer[start] === 0x0a)) {
      start += 1;
    }
    if (start > 0) inputBuffer = inputBuffer.subarray(start);
    if (inputBuffer.length === 0) return;

    // Detect Content-Length header framing vs newline-delimited JSON
    const headAscii = inputBuffer.subarray(0, Math.min(32, inputBuffer.length)).toString('ascii');
    if (/^Content-Length:/i.test(headAscii)) {
      if (!framingMode) framingMode = 'content-length';
      const sepIdx = inputBuffer.indexOf('\r\n\r\n');
      if (sepIdx < 0) return;
      const headerStr = inputBuffer.subarray(0, sepIdx).toString('ascii');
      const m = headerStr.match(/Content-Length:\s*(\d+)/i);
      if (!m) {
        inputBuffer = inputBuffer.subarray(sepIdx + 4);
        continue;
      }
      const contentLen = Number(m[1]);
      const bodyStart = sepIdx + 4;
      if (inputBuffer.length < bodyStart + contentLen) return;
      const bodyStr = inputBuffer.subarray(bodyStart, bodyStart + contentLen).toString('utf8');
      inputBuffer = inputBuffer.subarray(bodyStart + contentLen);
      try {
        void handleRequest(JSON.parse(bodyStr));
      } catch {}
    } else {
      if (!framingMode) framingMode = 'ndjson';
      const nlIdx = inputBuffer.indexOf(0x0a);
      if (nlIdx < 0) return;
      const lineStr = inputBuffer.subarray(0, nlIdx).toString('utf8').trim();
      inputBuffer = inputBuffer.subarray(nlIdx + 1);
      if (!lineStr) continue;
      try {
        void handleRequest(JSON.parse(lineStr));
      } catch {}
    }
  }
}

async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  try {
    if (bridge) await bridge.stop();
  } catch {}
  process.exit(0);
}

process.stdin.on('data', (chunk) => {
  inputBuffer = Buffer.concat([inputBuffer, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)]);
  drainInputBuffer();
});

process.stdin.on('end', () => void shutdown());
process.stdin.on('close', () => void shutdown());
process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());

if (bridge) {
  void bridge.start();
}
