#!/usr/bin/env node
/**
 * Standalone lifecycle daemon for the KOOK bridge.
 *
 * - Connects to KOOK immediately on startup (Lite mode, zero foreground CLI RAM overhead).
 * - Exits cleanly if another instance already owns the single-instance lock port.
 * - Optionally watches `--watch-pid <pid>` every 2s so closing a parent host process
 *   automatically closes the KOOK WebSocket and all worker processes.
 */

import { KookBridgeService } from './bridge-service.mjs';

function parseWatchPid(argv) {
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--watch-pid' && argv[i + 1]) {
      const n = Number(argv[i + 1]);
      if (Number.isInteger(n) && n > 0) return n;
    }
  }
  return 0;
}

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM means process exists but owned by another context; ESRCH means gone
    return err?.code === 'EPERM';
  }
}

const watchPid = parseWatchPid(process.argv.slice(2));
const bridge = new KookBridgeService();
let shuttingDown = false;
let watchdog = null;

async function shutdown(reason = '') {
  if (shuttingDown) return;
  shuttingDown = true;
  if (watchdog) {
    clearInterval(watchdog);
    watchdog = null;
  }
  if (reason) bridge.log(reason);
  try {
    await bridge.stop();
  } catch {}
  process.exit(0);
}

process.on('SIGINT', () => void shutdown('收到 SIGINT，正在关闭 KOOK 桥接...'));
process.on('SIGTERM', () => void shutdown('收到 SIGTERM，正在关闭 KOOK 桥接...'));
process.on('unhandledRejection', (reason) => {
  bridge.log(`捕获未处理的 Promise 异常（已拦截防崩）: ${reason?.message || reason}`);
});
process.on('uncaughtException', (err) => {
  const code = String(err?.code || '');
  bridge.log(`捕获未捕获异常 (code=${code || 'none'}): ${err?.message || err}`);
  // Recover cleanly from transient broken-pipe/stream errors without killing the bot
  if (['EPIPE', 'ERR_STREAM_WRITE_AFTER_END', 'ECONNRESET', 'ERR_STREAM_DESTROYED'].includes(code)) {
    return;
  }
  void shutdown(`发生致命异常，正在安全退出: ${err?.message || err}`);
});

await bridge.start();
if (bridge.standby) {
  // Another instance already owns the KOOK connection; exit without lingering
  if (watchPid === 0) {
    process.stderr.write('[kook-bridge] 提示：检测到旧的机器人窗口仍在运行，请先关闭旧窗口再重新启动。\n');
    await new Promise((r) => setTimeout(r, 3000));
  }
  process.exit(0);
}

if (watchPid > 0) {
  watchdog = setInterval(() => {
    if (!isPidAlive(watchPid)) {
      void shutdown(`检测到 CLI 宿主进程 (PID=${watchPid}) 已退出，自动断开 KOOK...`);
    }
  }, 2000);
}
