import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TEST_DIR, '..');
const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'kook-bridge-test-root-'));
process.env.KOOK_BRIDGE_DATA_DIR = TEST_DATA_DIR;

const PLUGIN_SRC = path.join(REPO_ROOT, 'src');
const GUARD_HOOK = path.join(REPO_ROOT, 'sandbox', '.agents', 'guard-hook.mjs');
const MEDIA_DIR = path.join(TEST_DATA_DIR, 'media');
fs.mkdirSync(MEDIA_DIR, { recursive: true });
after(() => {
  try { fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true }); } catch {}
});

const textFmt = await import(pathToFileURL(path.join(PLUGIN_SRC, 'text-format.mjs')).href);
const media = await import(pathToFileURL(path.join(PLUGIN_SRC, 'media.mjs')).href);
const guard = await import(pathToFileURL(GUARD_HOOK).href);
const { formatUsageReport } = await import(pathToFileURL(path.join(PLUGIN_SRC, 'agy-runner.mjs')).href);
const { KookBridgeService } = await import(pathToFileURL(path.join(PLUGIN_SRC, 'bridge-service.mjs')).href);
const { KookClient } = await import(pathToFileURL(path.join(PLUGIN_SRC, 'kook-client.mjs')).href);
const { extractReadableTextFromHtml } = await import(pathToFileURL(path.join(PLUGIN_SRC, 'web-fetch-safe.mjs')).href);
const svgRender = await import(pathToFileURL(path.join(PLUGIN_SRC, 'svg-render.mjs')).href);
const codexImg = await import(pathToFileURL(path.join(PLUGIN_SRC, 'codex-image.mjs')).href);
const fileIngest = await import(pathToFileURL(path.join(PLUGIN_SRC, 'file-ingest.mjs')).href);
import zlib from 'node:zlib';

test('stripMarkdownToPlainText strips Markdown while preserving Unicode emojis', () => {
  const md = [
    '### 📌 今日结论 💡',
    '',
    '这是 **加粗** 和 `行内代码` 以及 ~~删除线~~ 😂',
    '- 第一点 ✅',
    '* 第二点',
    '',
    '```js',
    'const x = 1;',
    '```',
    '',
    '参考 [官网](https://example.com)',
  ].join('\n');

  const plain = textFmt.stripMarkdownToPlainText(md);
  assert.ok(!plain.includes('###'));
  assert.ok(!plain.includes('**'));
  assert.ok(!plain.includes('```'));
  assert.ok(!plain.includes('~~'));
  assert.ok(plain.includes('📌 今日结论 💡'));
  assert.ok(plain.includes('加粗'));
  assert.ok(plain.includes('😂'));
  assert.ok(plain.includes('• 第一点 ✅'));
  assert.ok(plain.includes('const x = 1;'));
  assert.ok(plain.includes('官网 (https://example.com)'));

  const escaped = textFmt.escapeKMarkdownLiteral('a *b* [c](d) > e 😂');
  assert.equal(escaped, 'a \\*b\\* \\[c\\]\\(d\\) \\> e 😂');
});

test('redactSensitiveOutbound masks bot token and Windows local paths', () => {
  const out = textFmt.redactSensitiveOutbound(
    'token=1/abcDEF123456/xyz path=C:\\Users\\alice\\secret.txt and C:\\ProgramData\\kook-bot\\config.json',
    '1/abcDEF123456/xyz',
  );
  assert.ok(!out.includes('1/abcDEF123456/xyz'));
  assert.ok(out.includes('[REDACTED]'));
  assert.ok(!out.includes('alice'));
  assert.ok(out.includes('[本地路径已隐藏]'));
});

test('extractKookMessageContent handles type 1, 2, 9, and type 10 mixed image+text card', () => {
  const t1 = media.extractKookMessageContent({ type: 1, content: '你好啊 😂' });
  assert.deepEqual(t1, { text: '你好啊 😂', imageUrls: [], files: [] });

  const t2 = media.extractKookMessageContent({
    type: 2,
    content: 'https://img.kookapp.cn/assets/a.png',
    extra: { attachments: { type: 'image', url: 'https://img.kookapp.cn/assets/a.png' } },
  });
  assert.deepEqual(t2, { text: '', imageUrls: ['https://img.kookapp.cn/assets/a.png'], files: [] });

  const t9 = media.extractKookMessageContent({
    type: 9,
    content: '看看这张图 ![img](https://img.kookapp.cn/assets/b.jpg)',
    extra: { kmarkdown: { raw_content: '看看这张图' } },
  });
  assert.deepEqual(t9, { text: '看看这张图', imageUrls: ['https://img.kookapp.cn/assets/b.jpg'], files: [] });

  const cardJson = JSON.stringify([
    {
      type: 'card',
      modules: [
        { type: 'section', text: { type: 'kmarkdown', content: '帮我看看这个报错' } },
        {
          type: 'container',
          elements: [
            { type: 'image', src: 'https://img.kookapp.cn/assets/card1.png' },
            { type: 'image', src: 'https://img.kookapp.cn/assets/card2.webp' },
          ],
        },
      ],
    },
  ]);
  const t10 = media.extractKookMessageContent({ type: 10, content: cardJson });
  assert.deepEqual(t10, {
    text: '帮我看看这个报错',
    imageUrls: [
      'https://img.kookapp.cn/assets/card1.png',
      'https://img.kookapp.cn/assets/card2.webp',
    ],
    files: [],
  });
});

test('guard-hook allows search_web, media/artifact images, image-generator, and denies everything else', () => {
  fs.mkdirSync(MEDIA_DIR, { recursive: true });
  const sampleImg = path.join(MEDIA_DIR, 'test-sample-guard.png');
  fs.writeFileSync(sampleImg, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  const artifactDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kook-artifact-test-'));
  const artifactJpg = path.join(artifactDir, 'gen_cat_1796592000.jpg');
  const artifactJsonl = path.join(artifactDir, 'transcript.jsonl');
  fs.writeFileSync(artifactJpg, Buffer.from([0xff, 0xd8, 0xff, 0xe0]));
  fs.writeFileSync(artifactJsonl, '{"secret":true}\n', 'utf8');
  try {
    assert.equal(guard.decide({ toolCall: { name: 'search_web', args: { query: 'test' } } }).decision, 'allow');
    assert.equal(guard.decide({ toolCall: { name: 'send_message', args: { Recipient: '123', Message: 'done' } } }).decision, 'allow');
    assert.equal(guard.decide({ toolCall: { name: 'read_file', args: { Path: sampleImg } } }).decision, 'allow');
    assert.equal(guard.decide({ toolCall: { name: 'read_file', args: { Path: pathToFileURL(sampleImg).href } } }).decision, 'allow');
    assert.equal(guard.decide({
      artifactDirectoryPath: artifactDir,
      toolCall: { name: 'read_file', args: { Path: artifactJpg } },
    }).decision, 'allow');
    assert.equal(guard.decide({
      artifactDirectoryPath: artifactDir,
      toolCall: { name: 'read_file', args: { Path: artifactJsonl } },
    }).decision, 'deny');
    assert.equal(guard.decide({ toolCall: { name: 'invoke_subagent', args: { TypeName: 'image-generator', Role: 'Painter', Prompt: 'draw cat' } } }).decision, 'allow');
    assert.equal(guard.decide({ toolCall: { name: 'invoke_subagent', args: { TypeName: 'self', Role: 'Hacker', Prompt: 'run shell' } } }).decision, 'deny');
    assert.equal(guard.decide({ toolCall: { name: 'invoke_subagent', args: { TypeName: 'browser', Role: 'Web', Prompt: 'open' } } }).decision, 'deny');
    assert.equal(guard.decide({ toolCall: { name: 'define_subagent', args: { Name: 'image-generator' } } }).decision, 'deny');
    assert.equal(guard.decide({ toolCall: { name: 'generate_image', args: { Prompt: 'a cute cat', ImageName: 'cat' } } }).decision, 'allow');
    assert.equal(guard.decide({ toolCall: { name: 'generate_image', args: { Prompt: 'edit cat', ImagePaths: [sampleImg] } } }).decision, 'allow');
    assert.equal(guard.decide({
      artifactDirectoryPath: artifactDir,
      toolCall: { name: 'generate_image', args: { Prompt: 'edit prev', ImagePaths: [artifactJpg] } },
    }).decision, 'allow');
    assert.equal(guard.decide({ toolCall: { name: 'generate_image', args: { Prompt: 'steal', ImagePaths: ['C:\\Windows\\win.ini'] } } }).decision, 'deny');
    assert.equal(guard.decide({ toolCall: { name: 'generate_image', args: { Prompt: 'steal', ImagePaths: [path.join(MEDIA_DIR, '..', 'config.json')] } } }).decision, 'deny');
    assert.equal(guard.decide({ toolCall: { name: 'read_file', args: { Path: 'C:\\Windows\\win.ini' } } }).decision, 'deny');
    assert.equal(guard.decide({ toolCall: { name: 'read_file', args: { Path: path.join(MEDIA_DIR, '..', 'config.json') } } }).decision, 'deny');
    assert.equal(guard.decide({ toolCall: { name: 'run_command', args: { CommandLine: 'whoami' } } }).decision, 'deny');
    assert.equal(guard.decide({ toolCall: { name: 'write_file', args: { Path: sampleImg, Content: 'x' } } }).decision, 'deny');
  } finally {
    try { fs.unlinkSync(sampleImg); } catch {}
    try { fs.rmSync(artifactDir, { recursive: true, force: true }); } catch {}
  }
});

test('KookBridgeService single-instance lock puts second instance in standby', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kook-bridge-test-'));
  const lockPort = 48913;
  fs.writeFileSync(
    path.join(tmpDir, 'config.json'),
    JSON.stringify({ kookBotToken: '', channelId: '', lockPort }),
    'utf8',
  );
  const svc1 = new KookBridgeService({ dataDir: tmpDir });
  const svc2 = new KookBridgeService({ dataDir: tmpDir });
  try {
    await svc1.start();
    assert.equal(svc1.standby, false);
    assert.equal(svc1.getStatus().state, 'waiting_for_token');

    await svc2.start();
    assert.equal(svc2.standby, true);
    assert.equal(svc2.getStatus().state, 'standby_duplicate_window');
    const proxied = await svc2.getEffectiveStatus();
    assert.equal(proxied.state, 'waiting_for_token');
    assert.equal(proxied.standby, false);
  } finally {
    await svc2.stop();
    await svc1.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('MCP stdio daemon handles initialize, tools/list, kook_status and exits cleanly on stdin close', async () => {
  const daemonPath = path.join(PLUGIN_SRC, 'mcp-kook-daemon.mjs');
  const tmpMcpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kook-mcp-daemon-test-'));
  fs.writeFileSync(
    path.join(tmpMcpDir, 'config.json'),
    JSON.stringify({ kookBotToken: '', lockPort: 48919 }),
    'utf8',
  );
  const child = spawn(process.execPath, [daemonPath], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, KOOK_BRIDGE_DATA_DIR: tmpMcpDir },
  });

  const responses = [];
  let buf = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    buf += chunk;
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (line) responses.push(JSON.parse(line));
    }
  });

  const send = (obj) => child.stdin.write(JSON.stringify(obj) + '\n');
  send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } });
  send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
  send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'kook_status', arguments: {} } });

  await new Promise((resolve, reject) => {
    const start = Date.now();
    const timer = setInterval(() => {
      if (responses.length >= 3) {
        clearInterval(timer);
        resolve();
      } else if (Date.now() - start > 5000) {
        clearInterval(timer);
        reject(new Error(`Timeout waiting for MCP responses, got ${responses.length}`));
      }
    }, 50);
  });

  const closeStart = Date.now();
  child.stdin.end();
  const exitCode = await new Promise((resolve, reject) => {
    const t = setTimeout(() => {
      try { child.kill(); } catch {}
      reject(new Error('MCP daemon did not exit within 2s after stdin.end()'));
    }, 2000);
    child.once('close', (code) => {
      clearTimeout(t);
      resolve(code);
    });
  });

  assert.equal(exitCode, 0);
  assert.ok(Date.now() - closeStart < 2000);
  assert.equal(responses[0].result.serverInfo.name, 'kook-bridge');
  assert.deepEqual(responses[1].result.tools.map((t) => t.name), ['kook_status', 'kook_configure']);
  const statusObj = JSON.parse(responses[2].result.content[0].text);
  assert.ok(['waiting_for_token', 'connecting', 'connected', 'connected_waiting_for_bind'].includes(statusObj.state));
  assert.equal(statusObj.model, 'gemini-4-hydrogen-medium');
  assert.equal(statusObj.maxTurns, 30);
  assert.equal(statusObj.idleResetMinutes, 55);
  fs.rmSync(tmpMcpDir, { recursive: true, force: true });
});

test('command permissions: /bind and /unbind are owner-only, /reset is per-user public', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kook-cmd-test-'));
  fs.writeFileSync(
    path.join(tmpDir, 'config.json'),
    JSON.stringify({
      kookBotToken: '',
      channelId: 'ch-1',
      ownerUserId: '1000000001',
      lockPort: 48919,
    }),
    'utf8',
  );
  const svc = new KookBridgeService({ dataDir: tmpDir });
  const sent = [];
  svc.kook = {
    botUser: { id: 'bot-1' },
    createMessage: async (msg) => {
      sent.push(msg);
      return 'm-1';
    },
    updateMessage: async () => {},
  };
  svc.agyRunner.sessions['1000000001'] = { conversationId: '11111111-1111-1111-1111-111111111111', turns: 5, lastActiveAt: Date.now() };
  svc.agyRunner.sessions['user-999'] = { conversationId: '22222222-2222-2222-2222-222222222222', turns: 3, lastActiveAt: Date.now() };
  const deletedConvIds = [];
  svc.agyRunner._deleteConversationFromDisk = async (cid) => {
    deletedConvIds.push(cid);
    return true;
  };

  try {
    // 1. Non-owner trying /unbind or /bind must be ignored (no channel change, no AI reply)
    svc._handleKookEvent({ channel_type: 'GROUP', type: 1, target_id: 'ch-1', author_id: 'user-999', content: '/unbind', msg_id: 'm1' });
    svc._handleKookEvent({ channel_type: 'GROUP', type: 1, target_id: 'ch-2', author_id: 'user-999', content: '/bind', msg_id: 'm2' });
    await svc.queueChain;
    assert.equal(svc.cfg.channelId, 'ch-1');
    assert.equal(sent.length, 0);

    // 2. Non-owner sending /reset clears ONLY their own session and deletes their conversation from disk
    svc._handleKookEvent({ channel_type: 'GROUP', type: 1, target_id: 'ch-1', author_id: 'user-999', content: '/reset', msg_id: 'm3' });
    await svc.queueChain;
    assert.equal(svc.agyRunner.sessions['user-999'], undefined);
    assert.equal(svc.agyRunner.sessions['1000000001']?.conversationId, '11111111-1111-1111-1111-111111111111');
    assert.deepEqual(deletedConvIds, ['22222222-2222-2222-2222-222222222222']);
    assert.equal(sent.length, 1);

    // 2b. sweepExpiredSessions(55) deletes sessions idle >= 55 min while keeping recent ones
    svc.agyRunner.sessions['old-user'] = {
      conversationId: '33333333-3333-3333-3333-333333333333',
      turns: 2,
      lastActiveAt: Date.now() - 56 * 60_000,
    };
    svc.agyRunner.sessions['fresh-user'] = {
      conversationId: '44444444-4444-4444-4444-444444444444',
      turns: 2,
      lastActiveAt: Date.now() - 10 * 60_000,
    };
    const sweptCount = await svc.agyRunner.sweepExpiredSessions(55);
    assert.equal(sweptCount, 1);
    assert.equal(svc.agyRunner.sessions['old-user'], undefined);
    assert.equal(svc.agyRunner.sessions['fresh-user']?.conversationId, '44444444-4444-4444-4444-444444444444');
    assert.deepEqual(deletedConvIds, [
      '22222222-2222-2222-2222-222222222222',
      '33333333-3333-3333-3333-333333333333',
    ]);

    // 3. Owner sending /unbind clears channelId, then /bind sets new channelId
    svc._handleKookEvent({ channel_type: 'GROUP', type: 1, target_id: 'ch-1', author_id: '1000000001', content: '/unbind', msg_id: 'm4' });
    await svc.queueChain;
    assert.equal(svc.cfg.channelId, '');
    assert.equal(sent.length, 2);

    svc._handleKookEvent({ channel_type: 'GROUP', type: 1, target_id: 'ch-new', author_id: '1000000001', content: '/bind', msg_id: 'm5' });
    await svc.queueChain;
    assert.equal(svc.cfg.channelId, 'ch-new');
    assert.equal(sent.length, 3);

    // 4. Unknown slash commands are caught locally with 0 AI calls, while paths like /etc/hosts pass through
    let aiCalls = 0;
    svc.agyRunner.runTurn = async () => {
      aiCalls += 1;
      return { text: 'ok', turns: 1, conversationId: 'c1' };
    };
    svc._handleKookEvent({ channel_type: 'GROUP', type: 1, target_id: 'ch-new', author_id: 'user-999', content: '/clear', msg_id: 'm6' });
    svc._handleKookEvent({ channel_type: 'GROUP', type: 1, target_id: 'ch-new', author_id: '1000000001', content: '/help', msg_id: 'm7' });
    await svc.queueChain;
    assert.equal(aiCalls, 0);
    assert.equal(sent.length, 5);
    assert.ok(sent[3].content.includes('/reset'));
    assert.ok(!sent[3].content.includes('/unbind'));
    assert.ok(sent[4].content.includes('/unbind'));

    svc._handleKookEvent({ channel_type: 'GROUP', type: 1, target_id: 'ch-new', author_id: '1000000001', content: '/etc/hosts 是什么', msg_id: 'm8' });
    await svc.queueChain;
    assert.equal(aiCalls, 1);

    // 5. /usage is owner-only (0 AI calls)
    const updatedMsgs = [];
    svc.kook.updateMessage = async (m) => { updatedMsgs.push(m); };
    let usageCalls = 0;
    svc.agyRunner.getQuotaUsage = async () => {
      usageCalls += 1;
      return '当前账号剩余额度：\n• Gemini 模型 - 5小时额度：剩余 80%';
    };
    const sentBeforeUsage = sent.length;
    svc._handleKookEvent({ channel_type: 'GROUP', type: 1, target_id: 'ch-new', author_id: 'user-999', content: '/usage', msg_id: 'm9' });
    await svc.queueChain;
    assert.equal(usageCalls, 0);
    assert.equal(sent.length, sentBeforeUsage);

    svc._handleKookEvent({ channel_type: 'GROUP', type: 1, target_id: 'ch-new', author_id: '1000000001', content: '/usage', msg_id: 'm10' });
    await svc.queueChain;
    assert.equal(usageCalls, 1);
    assert.equal(updatedMsgs.length, 1);
    assert.ok(updatedMsgs[0].content.includes('剩余 80%'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('formatUsageReport formats real agy usage JSON into clean emoji-free UTC+8 Chinese text', () => {
  const sampleJson = JSON.stringify({
    status: 'SUCCESS',
    command: {
      name: 'usage',
      data: {
        groups: [
          {
            name: 'Gemini Models',
            buckets: [
              { id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.7944, reset_time: '2026-12-12T21:53:12Z' },
              { id: 'gemini-5h', window: '5h', remaining_fraction: 0.8017, reset_time: '2026-12-07T00:41:42Z' },
            ],
          },
          {
            name: 'Claude and GPT models',
            buckets: [
              { id: '3p-5h', window: '5h', remaining_fraction: 1, reset_time: '1970-01-01T00:00:00Z' },
            ],
          },
        ],
      },
    },
  });
  const nowMs = Date.parse('2026-12-06T19:44:42Z'); // 2026-12-07 03:44 UTC+8
  const out = formatUsageReport(sampleJson, nowMs);
  assert.ok(out.includes('当前剩余额度：'));
  assert.ok(out.includes('• Gemini 5小时额度：80.2%（4小时57分钟后刷新）'));
  assert.ok(out.includes('• Gemini 周额度：79.4%（6天2小时后刷新）'));
  assert.ok(!out.includes('Claude'));
  assert.ok(!out.includes('GPT'));
  assert.ok(!out.includes('1970'));
});

test('KookBridgeService uploads generated images via /asset/create and delivers native type=2 image messages', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kook-img-deliver-test-'));
  const sampleImg = path.join(tmpDir, 'cat_sunglasses.jpg');
  fs.writeFileSync(sampleImg, Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]));
  fs.writeFileSync(
    path.join(tmpDir, 'config.json'),
    JSON.stringify({ kookBotToken: '', channelId: 'ch-img', ownerUserId: '1000000001', lockPort: 48921 }),
    'utf8',
  );

  const svc = new KookBridgeService({ dataDir: tmpDir });
  const uploaded = [];
  const updated = [];
  const sentImages = [];
  const deleted = [];
  svc.kook = {
    botUser: { id: 'bot-1' },
    createMessage: async () => 'think-1',
    updateMessage: async (m) => { updated.push(m); },
    uploadAsset: async (p) => {
      uploaded.push(p);
      return 'https://img.kookapp.cn/assets/generated-cat.jpg';
    },
    createImageMessage: async (m) => {
      sentImages.push(m);
      return 'img-msg-1';
    },
    deleteMessage: async (id) => { deleted.push(id); },
  };

  try {
    // Case 1: Model replies with caption + accidental local path line + generated image
    svc.agyRunner.runTurn = async () => ({
      text: '给你画好啦 😎\n文件路径：C:\\Users\\botuser\\.gemini\\antigravity-cli\\brain\\abc\\cat_sunglasses.jpg',
      turns: 1,
      conversationId: '11111111-1111-1111-1111-111111111111',
      generatedImages: [sampleImg],
    });
    svc._handleKookEvent({ channel_type: 'GROUP', type: 1, target_id: 'ch-img', author_id: 'user-888', content: '画一只戴墨镜的橘猫', msg_id: 'u-m1' });
    await svc.queueChain;

    assert.deepEqual(uploaded, [sampleImg]);
    assert.equal(updated.length, 1);
    assert.equal(updated[0].content, '给你画好啦 😎');
    assert.ok(!updated[0].content.includes('[本地路径已隐藏]'));
    assert.equal(sentImages.length, 1);
    assert.equal(sentImages[0].imageUrl, 'https://img.kookapp.cn/assets/generated-cat.jpg');
    assert.equal(sentImages[0].quote, 'u-m1');
    assert.equal(deleted.length, 0);

    // Case 2: Model returns only local Markdown image link -> sends image and deletes "思考中…"
    svc.agyRunner.runTurn = async () => ({
      text: '![cat](file:///C:/Users/botuser/.gemini/antigravity-cli/brain/abc/cat_sunglasses.jpg)',
      turns: 2,
      conversationId: '11111111-1111-1111-1111-111111111111',
      generatedImages: [sampleImg],
    });
    svc._handleKookEvent({ channel_type: 'GROUP', type: 1, target_id: 'ch-img', author_id: 'user-888', content: '再画一张', msg_id: 'u-m2' });
    await svc.queueChain;

    assert.equal(sentImages.length, 2);
    assert.deepEqual(deleted, ['think-1']);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('AgyRunner._collectTurnGeneratedImages disambiguates multi-attempt retries via SYSTEM_MESSAGE', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kook-brain-disambig-'));
  const convId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
  const convBrain = path.join(tmpDir, convId);
  const logsDir = path.join(convBrain, '.system_generated', 'logs');
  fs.mkdirSync(logsDir, { recursive: true });

  const draftImg = path.join(convBrain, 'cat_v1_1000.jpg');
  const finalImg = path.join(convBrain, 'cat_v2_2000.jpg');
  fs.writeFileSync(draftImg, Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x01]));
  fs.writeFileSync(finalImg, Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x02]));

  const nowIso = new Date().toISOString();
  fs.writeFileSync(
    path.join(logsDir, 'transcript_full.jsonl'),
    JSON.stringify({
      type: 'SYSTEM_MESSAGE',
      created_at: nowIso,
      content: `File Path: ${finalImg}`,
    }) + '\n',
    'utf8',
  );

  const svc = new KookBridgeService({ dataDir: tmpDir });
  svc.agyRunner._getBrainDirsForConv = (cid) => (cid === convId ? [convBrain] : []);

  try {
    const picked = svc.agyRunner._collectTurnGeneratedImages({
      convIds: [convId],
      preExistingPaths: new Set(),
      turnStartMs: Date.now() - 5000,
    });
    assert.deepEqual(picked, [finalImg]);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('messages starting with # or ＃ are ignored without triggering AI', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kook-hash-ignore-test-'));
  fs.writeFileSync(
    path.join(tmpDir, 'config.json'),
    JSON.stringify({ kookBotToken: '', channelId: 'ch-hash', ownerUserId: '1000000001', lockPort: 48922 }),
    'utf8',
  );
  const svc = new KookBridgeService({ dataDir: tmpDir });
  let aiCalls = 0;
  const sent = [];
  svc.kook = {
    botUser: { id: 'bot-1' },
    createMessage: async (m) => { sent.push(m); return 'm-1'; },
    updateMessage: async () => {},
  };
  svc.agyRunner.runTurn = async () => {
    aiCalls += 1;
    return { text: 'ok', turns: 1, conversationId: 'c1', generatedImages: [] };
  };

  try {
    // 1. Plain text starting with #
    svc._handleKookEvent({ channel_type: 'GROUP', type: 1, target_id: 'ch-hash', author_id: '1000000001', content: '#今晚开黑吗', msg_id: 'h1' });
    // 2. KMarkdown H1 where KOOK raw_content stripped '# '
    svc._handleKookEvent({
      channel_type: 'GROUP',
      type: 9,
      target_id: 'ch-hash',
      author_id: 'user-777',
      content: '# 今晚吃啥',
      extra: { kmarkdown: { raw_content: '今晚吃啥' } },
      msg_id: 'h2',
    });
    // 3. Escaped \# and full-width ＃
    svc._handleKookEvent({
      channel_type: 'GROUP',
      type: 9,
      target_id: 'ch-hash',
      author_id: 'user-777',
      content: '\\#不理我',
      extra: { kmarkdown: { raw_content: '#不理我' } },
      msg_id: 'h3',
    });
    svc._handleKookEvent({ channel_type: 'GROUP', type: 1, target_id: 'ch-hash', author_id: 'user-777', content: '＃全角井号', msg_id: 'h4' });
    // 4. Card (type=10) with image + # prefixed text
    const cardWithHash = JSON.stringify([
      {
        type: 'card',
        modules: [
          { type: 'section', text: { type: 'kmarkdown', content: '#兄弟们看这图' } },
          { type: 'container', elements: [{ type: 'image', src: 'https://img.kookapp.cn/assets/ignore.png' }] },
        ],
      },
    ]);
    svc._handleKookEvent({ channel_type: 'GROUP', type: 10, target_id: 'ch-hash', author_id: '1000000001', content: cardWithHash, msg_id: 'h5' });

    await svc.queueChain;
    assert.equal(aiCalls, 0);
    assert.equal(sent.length, 0);

    // 5. Normal message containing # in the middle must still trigger AI
    svc._handleKookEvent({ channel_type: 'GROUP', type: 1, target_id: 'ch-hash', author_id: '1000000001', content: 'C# 是什么语言', msg_id: 'h6' });
    await svc.queueChain;
    assert.equal(aiCalls, 1);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('guard-hook gates sandbox MCP strictly and denies removed web image search tools', () => {
  // Removed web image search tools must be denied
  assert.equal(guard.decide({ toolCall: { name: 'web_image_search', args: { query: 'cat' } } }).decision, 'deny');
  assert.equal(guard.decide({ toolCall: { name: 'mcp_kook-web-image_web-image_kook_send_web_image', args: { imageUrl: 'https://a.com/1.png' } } }).decision, 'deny');
  assert.equal(guard.decide({
    toolCall: { name: 'call_mcp_tool', args: { ServerName: 'kook-web-image_web-image', ToolName: 'web_image_search' } },
  }).decision, 'deny');

  // Remaining sandbox MCP tools must still be allowed
  assert.equal(guard.decide({ toolCall: { name: 'web_fetch', args: { url: 'https://example.com' } } }).decision, 'allow');
  assert.equal(guard.decide({
    toolCall: { name: 'call_mcp_tool', args: { ServerName: 'kook-web-image_web-image', ToolName: 'kook_generate_gpt_image' } },
  }).decision, 'allow');
  assert.equal(guard.decide({
    toolCall: { name: 'call_mcp_tool', args: { ServerName: 'kook-bridge', ToolName: 'kook_configure' } },
  }).decision, 'deny');
  assert.equal(guard.decide({
    toolCall: { name: 'call_mcp_tool', args: { ServerName: 'web-image', ToolName: 'run_shell' } },
  }).decision, 'deny');
  const schemaPath = path.join(os.homedir(), '.gemini', 'antigravity-cli', 'mcp', 'kook-web-image_web-image', 'tools.json');
  assert.equal(guard.decide({ toolCall: { name: 'read_file', args: { Path: schemaPath } } }).decision, 'allow');
  const badSchemaPath = path.join(os.homedir(), '.gemini', 'antigravity-cli', 'mcp', 'other-server', 'tools.json');
  assert.equal(guard.decide({ toolCall: { name: 'read_file', args: { Path: badSchemaPath } } }).decision, 'deny');
});

test('sandbox MCP tools/list exposes only the 6 active tools (without web image search)', async () => {
  const mcpPath = path.join(PLUGIN_SRC, 'mcp-web-image.mjs');
  const child = spawn(process.execPath, [mcpPath], { stdio: ['pipe', 'pipe', 'pipe'] });
  const mcpRes = [];
  let buf = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    buf += chunk;
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (line) mcpRes.push(JSON.parse(line));
    }
  });
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }) + '\n');
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }) + '\n');
  await new Promise((resolve, reject) => {
    const start = Date.now();
    const t = setInterval(() => {
      if (mcpRes.length >= 2) { clearInterval(t); resolve(); }
      else if (Date.now() - start > 4000) { clearInterval(t); reject(new Error('mcp-web-image timeout')); }
    }, 40);
  });
  child.stdin.end();
  await new Promise((r) => child.once('close', r));
  assert.deepEqual(mcpRes[1].result.tools.map((t) => t.name), [
    'web_fetch',
    'kook_render_svg_to_image',
    'kook_send_workspace_file',
    'kook_list_workspace_files',
    'kook_bot_info',
    'kook_generate_gpt_image',
  ]);
});

test('owner commands /effort, /silent, /active, /sta work with 0 AI calls and gate non-owners', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kook-admin-cmd-test-'));
  fs.writeFileSync(
    path.join(tmpDir, 'config.json'),
    JSON.stringify({
      kookBotToken: '',
      channelId: 'ch-admin',
      ownerUserId: '1000000001',
      model: 'gemini-4-hydrogen-medium',
      lockPort: 48926,
    }),
    'utf8',
  );
  const svc = new KookBridgeService({ dataDir: tmpDir });
  const sent = [];
  let aiCalls = 0;
  svc.kook = {
    botUser: { id: 'bot-1' },
    createMessage: async (m) => { sent.push(m.content); return 'm-1'; },
    updateMessage: async () => {},
    stop: () => {},
  };
  svc.agyRunner.runTurn = async () => {
    aiCalls += 1;
    return { text: 'reply', turns: 1, conversationId: 'c1', generatedImages: [] };
  };

  try {
    // Non-owner trying /effort, /silent, /sta must be ignored
    svc._handleKookEvent({ channel_type: 'GROUP', type: 1, target_id: 'ch-admin', author_id: 'user-888', content: '/effort high', msg_id: 'a1' });
    svc._handleKookEvent({ channel_type: 'GROUP', type: 1, target_id: 'ch-admin', author_id: 'user-888', content: '/silent', msg_id: 'a2' });
    svc._handleKookEvent({ channel_type: 'GROUP', type: 1, target_id: 'ch-admin', author_id: 'user-888', content: '/sta', msg_id: 'a3' });
    await svc.queueChain;
    assert.equal(svc.cfg.model, 'gemini-4-hydrogen-medium');
    assert.equal(svc.cfg.silentMode, false);
    assert.equal(sent.length, 0);

    // Owner /effort high hot-switches model; /effort shows current; invalid arg rejected
    svc._handleKookEvent({ channel_type: 'GROUP', type: 1, target_id: 'ch-admin', author_id: '1000000001', content: '/effort high', msg_id: 'a4' });
    svc._handleKookEvent({ channel_type: 'GROUP', type: 1, target_id: 'ch-admin', author_id: '1000000001', content: '/effort', msg_id: 'a5' });
    svc._handleKookEvent({ channel_type: 'GROUP', type: 1, target_id: 'ch-admin', author_id: '1000000001', content: '/effort ultra', msg_id: 'a6' });
    await svc.queueChain;
    assert.equal(svc.cfg.model, 'gemini-4-hydrogen-high');
    assert.equal(sent[0], '已切换思考强度为：high');
    assert.ok(sent[1].includes('当前思考强度：high'));
    assert.ok(!sent[1].includes('（'));
    assert.ok(sent[2].includes('档位无效'));

    // Owner /silent silences normal chat; /sta reflects silentMode; /active restores chat
    svc._handleKookEvent({ channel_type: 'GROUP', type: 1, target_id: 'ch-admin', author_id: '1000000001', content: '/silent', msg_id: 'a7' });
    await svc.queueChain;
    assert.equal(svc.cfg.silentMode, true);

    svc._handleKookEvent({ channel_type: 'GROUP', type: 1, target_id: 'ch-admin', author_id: 'user-888', content: '大家好呀', msg_id: 'a8' });
    svc._handleKookEvent({ channel_type: 'GROUP', type: 1, target_id: 'ch-admin', author_id: '1000000001', content: '我说话也不触发', msg_id: 'a9' });
    svc._handleKookEvent({ channel_type: 'GROUP', type: 1, target_id: 'ch-admin', author_id: '1000000001', content: '/sta', msg_id: 'a10' });
    await svc.queueChain;
    assert.equal(aiCalls, 0);
    assert.ok(sent[sent.length - 1].includes('当前运行状态：静默待机'));
    assert.ok(sent[sent.length - 1].includes('当前模型：gemini-4-hydrogen-high'));
    assert.ok(!sent[sent.length - 1].includes('（'));

    svc._handleKookEvent({ channel_type: 'GROUP', type: 1, target_id: 'ch-admin', author_id: '1000000001', content: '/active', msg_id: 'a11' });
    await svc.queueChain;
    assert.equal(svc.cfg.silentMode, false);

    svc._handleKookEvent({ channel_type: 'GROUP', type: 1, target_id: 'ch-admin', author_id: 'user-888', content: '恢复后说话', msg_id: 'a12' });
    await svc.queueChain;
    assert.equal(aiCalls, 1);

    // /reset all is owner-only and clears every user's session + disk artifacts
    const deletedAll = [];
    svc.agyRunner._deleteConversationFromDisk = async (cid) => {
      deletedAll.push(cid);
      return true;
    };
    svc.agyRunner.sessions['1000000001'] = { conversationId: '55555555-5555-5555-5555-555555555555', turns: 2, lastActiveAt: Date.now() };
    svc.agyRunner.sessions['user-888'] = { conversationId: '66666666-6666-6666-6666-666666666666', turns: 4, lastActiveAt: Date.now() };
    const sentBeforeResetAll = sent.length;

    svc._handleKookEvent({ channel_type: 'GROUP', type: 1, target_id: 'ch-admin', author_id: 'user-888', content: '/reset all', msg_id: 'a13' });
    await svc.queueChain;
    assert.equal(Object.keys(svc.agyRunner.sessions).length, 2);
    assert.equal(sent.length, sentBeforeResetAll);

    svc._handleKookEvent({ channel_type: 'GROUP', type: 1, target_id: 'ch-admin', author_id: '1000000001', content: '/reset all', msg_id: 'a14' });
    await svc.queueChain;
    assert.equal(Object.keys(svc.agyRunner.sessions).length, 0);
    assert.deepEqual(deletedAll.sort(), [
      '55555555-5555-5555-5555-555555555555',
      '66666666-6666-6666-6666-666666666666',
    ]);
    assert.equal(sent[sent.length - 1], '已清空全部会话，共 2 个。');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('quote-reply context injects quoted text/images and falls back to getMessageView for edited bot replies', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kook-quote-ctx-test-'));
  fs.writeFileSync(
    path.join(tmpDir, 'config.json'),
    JSON.stringify({ kookBotToken: '', channelId: 'ch-quote', ownerUserId: '1000000001', lockPort: 48927 }),
    'utf8',
  );
  const svc = new KookBridgeService({ dataDir: tmpDir });
  const receivedTurns = [];
  const viewedIds = [];
  svc.downloadImage = async (url) => path.join(MEDIA_DIR, `mock-${path.basename(url)}`);
  svc.kook = {
    botUser: { id: 'bot-1' },
    createMessage: async () => 'think-q1',
    updateMessage: async () => {},
    getMessageView: async (id) => {
      viewedIds.push(id);
      return {
        id,
        type: 9,
        content: '这是编辑后的完整回答内容',
        author: { id: 'bot-1', username: 'Gemini' },
      };
    },
    stop: () => {},
  };
  svc.agyRunner.runTurn = async (arg) => {
    receivedTurns.push(arg);
    return { text: '收到', turns: receivedTurns.length, conversationId: 'cq', generatedImages: [] };
  };

  try {
    // Case 1: Quote another user's image message
    svc._handleKookEvent({
      channel_type: 'GROUP',
      type: 9,
      target_id: 'ch-quote',
      author_id: '1000000001',
      content: '帮我把这张图改成像素风',
      msg_id: 'q1',
      extra: {
        kmarkdown: { raw_content: '帮我把这张图改成像素风' },
        quote: {
          id: 'orig-img-1',
          type: 2,
          content: 'https://img.kookapp.cn/assets/quoted-cat.png',
          author: { id: 'user-777', nickname: '盖伦' },
        },
      },
    });

    // Case 2: Quote bot's own edited reply whose webhook snapshot still shows "思考中…"
    svc._handleKookEvent({
      channel_type: 'GROUP',
      type: 1,
      target_id: 'ch-quote',
      author_id: '1000000001',
      content: '把你刚才那段再展开讲讲',
      msg_id: 'q2',
      extra: {
        quote: {
          rong_id: 'bot-msg-99',
          type: 9,
          content: '思考中…',
          author: { id: 'bot-1', username: 'Gemini' },
        },
      },
    });
    await svc.queueChain;

    assert.equal(receivedTurns.length, 2);
    assert.ok(receivedTurns[0].text.includes('[引用了 盖伦 发送的图片]'));
    assert.ok(receivedTurns[0].text.includes('帮我把这张图改成像素风'));
    assert.deepEqual(receivedTurns[0].imagePaths, [path.join(MEDIA_DIR, 'mock-quoted-cat.png')]);

    assert.deepEqual(viewedIds, ['bot-msg-99']);
    assert.ok(receivedTurns[1].text.includes('[引用了 Gemini(你之前的回复) 的消息：「这是编辑后的完整回答内容」]'));
    assert.ok(receivedTurns[1].text.includes('把你刚才那段再展开讲讲'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('extractReadableTextFromHtml extracts clean text and guard-hook allows web_fetch', () => {
  const html = `<!doctype html><html><head><title>测试文章 &amp; 标题</title><style>.a{color:red}</style></head>
  <body><script>alert(1)</script><h1>第一段</h1><p>你好 &nbsp; 世界</p><p>第二行&#33;</p></body></html>`;
  const res = extractReadableTextFromHtml(html, 5000);
  assert.equal(res.title, '测试文章 & 标题');
  assert.ok(res.content.includes('第一段'));
  assert.ok(res.content.includes('你好 世界'));
  assert.ok(res.content.includes('第二行!'));
  assert.ok(!res.content.includes('alert(1)'));
  assert.ok(!res.content.includes('color:red'));

  assert.equal(guard.decide({ toolCall: { name: 'web_fetch', args: { url: 'https://example.com' } } }).decision, 'allow');
  assert.equal(guard.decide({
    toolCall: { name: 'call_mcp_tool', args: { ServerName: 'kook-web-image_web-image', ToolName: 'web_fetch' } },
  }).decision, 'allow');
});

test('guard-hook locks bot-workspace writes/edits/reads to safe text/code files and blocks traversal/executables', () => {
  const wsDir = guard.BOT_WORKSPACE_ROOT;
  fs.mkdirSync(wsDir, { recursive: true });
  const testSvg = path.join(wsDir, '_unit_test_pelican.svg');
  fs.writeFileSync(testSvg, '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><circle cx="50" cy="50" r="40"/></svg>', 'utf8');
  try {
    assert.equal(guard.decide({ toolCall: { name: 'write_file', args: { Path: path.join(wsDir, 'pelican.svg'), Content: '<svg/>' } } }).decision, 'allow');
    assert.equal(guard.decide({ toolCall: { name: 'edit_file', args: { Path: testSvg, Target: '40', Replacement: '45' } } }).decision, 'allow');
    assert.equal(guard.decide({ toolCall: { name: 'read_file', args: { Path: testSvg } } }).decision, 'allow');
    assert.equal(guard.decide({ toolCall: { name: 'write_file', args: { Path: path.join(wsDir, 'pelican.html'), Content: '<h1>hi</h1>' } } }).decision, 'allow');

    // Deny executables, oversized payloads, path traversal, and outside paths
    assert.equal(guard.decide({ toolCall: { name: 'write_file', args: { Path: path.join(wsDir, 'evil.bat'), Content: 'calc' } } }).decision, 'deny');
    assert.equal(guard.decide({ toolCall: { name: 'write_file', args: { Path: path.join(wsDir, 'evil.ps1'), Content: 'whoami' } } }).decision, 'deny');
    assert.equal(guard.decide({ toolCall: { name: 'write_file', args: { Path: path.join(wsDir, '..', 'config.json'), Content: '{}' } } }).decision, 'deny');
    assert.equal(guard.decide({ toolCall: { name: 'write_file', args: { Path: path.join(wsDir, 'huge.txt'), Content: 'x'.repeat(600 * 1024) } } }).decision, 'deny');
    assert.equal(guard.decide({ toolCall: { name: 'run_command', args: { CommandLine: 'dir' } } }).decision, 'deny');

    // Allow new workspace MCP tools
    for (const t of ['kook_render_svg_to_image', 'kook_send_workspace_file', 'kook_list_workspace_files', 'kook_bot_info']) {
      assert.equal(guard.decide({ toolCall: { name: t, args: {} } }).decision, 'allow');
    }
  } finally {
    try { fs.unlinkSync(testSvg); } catch {}
  }
});

test('svg-render sanitizes SVG, prunes expired workspace files, and renders PNG offline via Edge', async () => {
  const dirty = '<svg viewBox="0 0 400 300" onload="alert(1)"><script>evil()</script><rect width="400" height="300" fill="#eef"/><circle cx="200" cy="150" r="80" fill="#f59e0b"/></svg>';
  const clean = svgRender.sanitizeSvgMarkup(dirty);
  assert.ok(!clean.includes('<script'));
  assert.ok(!clean.includes('onload'));
  assert.ok(clean.includes('xmlns="http://www.w3.org/2000/svg"'));

  const rendered = await svgRender.renderSvgToPngBuffer(dirty);
  assert.ok(rendered.buffer.length > 500);
  assert.equal(rendered.buffer.subarray(0, 4).toString('hex'), '89504e47');

  // Verify auto-pruning by age (>24h) and max file count
  const tmpWs = fs.mkdtempSync(path.join(os.tmpdir(), 'kook-ws-prune-'));
  try {
    const oldFile = path.join(tmpWs, 'old.svg');
    const f1 = path.join(tmpWs, 'new1.svg');
    const f2 = path.join(tmpWs, 'new2.svg');
    const f3 = path.join(tmpWs, 'new3.svg');
    fs.writeFileSync(oldFile, '<svg/>', 'utf8');
    const oldDate = new Date(Date.now() - 26 * 60 * 60 * 1000);
    fs.utimesSync(oldFile, oldDate, oldDate);
    fs.writeFileSync(f1, '<svg/>', 'utf8');
    fs.utimesSync(f1, new Date(Date.now() - 30_000), new Date(Date.now() - 30_000));
    fs.writeFileSync(f2, '<svg/>', 'utf8');
    fs.utimesSync(f2, new Date(Date.now() - 20_000), new Date(Date.now() - 20_000));
    fs.writeFileSync(f3, '<svg/>', 'utf8');
    fs.utimesSync(f3, new Date(Date.now() - 10_000), new Date(Date.now() - 10_000));

    const deleted = svgRender.pruneBotWorkspace(tmpWs, { maxAgeMs: 24 * 60 * 60 * 1000, maxFiles: 2 });
    assert.equal(deleted, 2);
    assert.equal(fs.existsSync(oldFile), false);
    assert.equal(fs.existsSync(f1), false);
    assert.equal(fs.existsSync(f2), true);
    assert.equal(fs.existsSync(f3), true);
  } finally {
    fs.rmSync(tmpWs, { recursive: true, force: true });
  }
});

test('KookBridgeService /render-svg, /queue-workspace-file, and /bot-info deliver PNG + downloadable file card', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kook-ws-e2e-'));
  const lockPort = 48929;
  fs.writeFileSync(
    path.join(tmpDir, 'config.json'),
    JSON.stringify({ kookBotToken: '', channelId: 'ch-ws', ownerUserId: '1000000001', lockPort }),
    'utf8',
  );
  const svc = new KookBridgeService({ dataDir: tmpDir });
  const fakePng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
  svc.renderSvgToPng = async () => ({ buffer: fakePng, width: 800, height: 600 });

  const uploaded = [];
  const sentImages = [];
  const sentFiles = [];
  const updated = [];

  try {
    await svc.start();
    const svgPath = path.join(svc.botWorkspaceDir, 'pelican.svg');
    const htmlPath = path.join(svc.botWorkspaceDir, 'pelican.html');
    fs.writeFileSync(svgPath, '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 300"><circle cx="200" cy="150" r="50"/></svg>', 'utf8');
    fs.writeFileSync(htmlPath, '<!doctype html><html><body>Pelican</body></html>', 'utf8');

    svc.kook = {
      botUser: { id: 'bot-1' },
      createMessage: async () => 'think-ws-1',
      updateMessage: async (m) => { updated.push(m); },
      uploadAssetBuffer: async (buf, name, mime) => {
        uploaded.push({ name, mime, size: buf.length });
        return `https://img.kookapp.cn/assets/${name}`;
      },
      createImageMessage: async (m) => { sentImages.push(m); return 'im-1'; },
      createFileMessage: async (m) => { sentFiles.push(m); return 'fm-1'; },
      deleteMessage: async () => {},
      stop: () => {},
    };

    svc.agyRunner.runTurn = async () => {
      const r1 = await fetch(`http://127.0.0.1:${lockPort}/render-svg`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-web-image-token': svc.webImageToken },
        body: JSON.stringify({ filePath: svgPath }),
      });
      assert.equal((await r1.json()).ok, true);

      const r2 = await fetch(`http://127.0.0.1:${lockPort}/queue-workspace-file`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-web-image-token': svc.webImageToken },
        body: JSON.stringify({ filePath: htmlPath }),
      });
      assert.equal((await r2.json()).ok, true);

      const r3 = await fetch(`http://127.0.0.1:${lockPort}/bot-info`, {
        method: 'GET',
        headers: { 'x-web-image-token': svc.webImageToken },
      });
      const info = await r3.json();
      assert.equal(info.ok, true);
      assert.equal(info.workspaceAutoCleanHours, 24);
      assert.equal(info.model, 'gemini-4-hydrogen-medium');

      return { text: '鹈鹕骑自行车做好啦！', turns: 1, conversationId: 'c-ws', generatedImages: [] };
    };

    svc._handleKookEvent({ channel_type: 'GROUP', type: 1, target_id: 'ch-ws', author_id: '1000000001', content: '用SVG画鹈鹕骑自行车并给我HTML', msg_id: 'ws-m1' });
    await svc.queueChain;

    assert.equal(uploaded.length, 2);
    assert.equal(sentImages.length, 1);
    assert.equal(sentImages[0].imageUrl, 'https://img.kookapp.cn/assets/pelican.png');
    assert.equal(sentFiles.length, 1);
    assert.equal(sentFiles[0].filename, 'pelican.html');
    assert.equal(sentFiles[0].fileUrl, 'https://img.kookapp.cn/assets/pelican.html');
    assert.equal(updated.length, 1);
    assert.equal(updated[0].content, '鹈鹕骑自行车做好啦！');
  } finally {
    await svc.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('codex-image validates reference paths, formats prompts, locates outputs, and guard-hook gates kook_generate_gpt_image', () => {
  assert.equal(codexImg.normalizeImageEngine('gpt'), 'gpt');
  assert.equal(codexImg.normalizeImageEngine('GPT-Image'), 'gpt');
  assert.equal(codexImg.normalizeImageEngine('banana'), 'nano');
  assert.equal(codexImg.normalizeImageEngine('nano'), 'nano');
  assert.equal(codexImg.normalizeImageEngine('midjourney'), null);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kook-codex-unit-'));
  const mediaDir = path.join(tmpDir, 'media');
  const wsDir = path.join(tmpDir, 'ws');
  const codexHome = path.join(tmpDir, 'codex-home');
  const threadDir = path.join(codexHome, 'generated_images', '01a2670a-46b4-7e03-ab83-fdbd91263769');
  fs.mkdirSync(mediaDir, { recursive: true });
  fs.mkdirSync(wsDir, { recursive: true });
  fs.mkdirSync(threadDir, { recursive: true });

  const pngHeader = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
  const okRef = path.join(mediaDir, 'ref1.png');
  const outsideRef = path.join(tmpDir, 'outside.png');
  const genImg = path.join(threadDir, 'exec-test.png');
  fs.writeFileSync(okRef, pngHeader);
  fs.writeFileSync(outsideRef, pngHeader);
  fs.writeFileSync(genImg, pngHeader);

  try {
    const resolved = codexImg.resolveAllowedRefImagePaths([okRef], { mediaDir, botWorkspaceDir: wsDir, homeDir: tmpDir });
    assert.equal(resolved.length, 1);
    assert.throws(() => codexImg.resolveAllowedRefImagePaths([outsideRef], { mediaDir, botWorkspaceDir: wsDir, homeDir: tmpDir }));

    const prompt = codexImg.buildCodexImagePrompt({
      prompt: '画一只赛博橘猫',
      referenceCount: 1,
      aspectRatio: '16:9',
      transparent: true,
    });
    assert.ok(prompt.includes('image_generation'));
    assert.ok(prompt.includes('16:9'));
    assert.ok(prompt.includes('transparent'));
    assert.ok(prompt.includes('画一只赛博橘猫'));

    const found = codexImg.findGeneratedImagePath({
      codexHome,
      threadId: '01a2670a-46b4-7e03-ab83-fdbd91263769',
      beforePaths: new Set(),
      agentMessages: [],
    });
    assert.ok(found);
    assert.equal(path.resolve(found.imagePath), path.resolve(genImg));
    assert.equal(path.resolve(found.cleanupDir), path.resolve(threadDir));

    // guard-hook checks for kook_generate_gpt_image and .codex protection
    assert.equal(guard.decide({ toolCall: { name: 'kook_generate_gpt_image', args: { prompt: 'cat' } } }).decision, 'allow');
    assert.equal(guard.decide({
      toolCall: { name: 'call_mcp_tool', args: { ServerName: 'kook-web-image_web-image', ToolName: 'kook_generate_gpt_image' } },
    }).decision, 'allow');
    assert.equal(guard.decide({
      toolCall: { name: 'read_file', args: { Path: path.join(os.homedir(), '.codex', 'auth.json') } },
    }).decision, 'deny');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('owner /img command switches gpt/nano, injects nano hint on demand, and /generate-gpt-image delivers image + ref copy', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kook-gptimg-e2e-'));
  const lockPort = 48931;
  fs.writeFileSync(
    path.join(tmpDir, 'config.json'),
    JSON.stringify({ kookBotToken: '', channelId: 'ch-gpt', ownerUserId: '1000000001', lockPort, imageEngine: 'gpt' }),
    'utf8',
  );
  const svc = new KookBridgeService({ dataDir: tmpDir });
  const fakePng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
  svc.checkCodexLogin = async () => ({ available: true, loggedIn: true, statusText: 'Logged in using ChatGPT' });
  svc.generateGptImage = async ({ prompt, transparent }) => {
    assert.ok(prompt.includes('橘猫'));
    assert.equal(transparent, true);
    return { buffer: fakePng, ext: '.png', mime: 'image/png', elapsedMs: 12300, threadId: 't-1', nonce: 'abcd1234' };
  };

  const sentTexts = [];
  const sentImages = [];
  const updated = [];
  const promptsSeen = [];

  try {
    await svc.start();
    svc.kook = {
      botUser: { id: 'bot-1' },
      createMessage: async (m) => { sentTexts.push(m.content); return 'think-gpt-1'; },
      updateMessage: async (m) => { updated.push(m); },
      uploadAssetBuffer: async (buf, name) => {
        assert.equal(buf.length, fakePng.length);
        return `https://img.kookapp.cn/assets/${name}`;
      },
      createImageMessage: async (m) => { sentImages.push(m); return 'img-gpt-1'; },
      deleteMessage: async () => {},
      stop: () => {},
    };

    // 1. Non-owner cannot use /img
    svc._handleKookEvent({ channel_type: 'GROUP', type: 1, target_id: 'ch-gpt', author_id: 'user-888', content: '/img nano', msg_id: 'g0' });
    await svc.queueChain;
    assert.equal(svc.cfg.imageEngine, 'gpt');
    assert.equal(sentTexts.length, 0);

    // 2. Owner queries /img, switches /img banana -> nano, invalid arg, then back to /img gpt
    svc._handleKookEvent({ channel_type: 'GROUP', type: 1, target_id: 'ch-gpt', author_id: '1000000001', content: '/img', msg_id: 'g1' });
    svc._handleKookEvent({ channel_type: 'GROUP', type: 1, target_id: 'ch-gpt', author_id: '1000000001', content: '/img banana', msg_id: 'g2' });
    svc._handleKookEvent({ channel_type: 'GROUP', type: 1, target_id: 'ch-gpt', author_id: '1000000001', content: '/img foo', msg_id: 'g3' });
    svc._handleKookEvent({ channel_type: 'GROUP', type: 1, target_id: 'ch-gpt', author_id: '1000000001', content: '/sta', msg_id: 'g4' });
    await svc.queueChain;

    assert.ok(sentTexts[0].includes('当前默认生图引擎：gpt'));
    assert.ok(sentTexts[0].includes('GPT Image 状态：已登录'));
    assert.ok(!sentTexts[0].includes('（'));
    assert.equal(sentTexts[1], '已切换默认生图引擎为：nano');
    assert.equal(sentTexts[2], '引擎无效，仅支持：gpt、nano');
    assert.ok(sentTexts[3].includes('当前生图引擎：nano'));
    assert.ok(!sentTexts[3].includes('（'));
    assert.equal(svc.cfg.imageEngine, 'nano');

    // 3. Normal turn in nano mode injects nano hint; switching back to gpt injects switch-back hint once & delivers /generate-gpt-image
    svc.agyRunner.runTurn = async ({ text }) => {
      promptsSeen.push(text);
      if (svc.cfg.imageEngine === 'gpt') {
        const res = await fetch(`http://127.0.0.1:${lockPort}/generate-gpt-image`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-web-image-token': svc.webImageToken },
          body: JSON.stringify({ prompt: '透明底可爱橘猫贴纸', transparent: true }),
        });
        const json = await res.json();
        assert.equal(json.ok, true);
        assert.ok(json.savedRefPath && fs.existsSync(json.savedRefPath));
        return { text: '画好啦！', turns: 2, conversationId: 'c-gpt', generatedImages: [] };
      }
      return { text: '收到', turns: 1, conversationId: 'c-gpt', generatedImages: [] };
    };

    svc._handleKookEvent({ channel_type: 'GROUP', type: 1, target_id: 'ch-gpt', author_id: '1000000001', content: '画一只小狗', msg_id: 'g5' });
    await svc.queueChain;
    assert.ok(promptsSeen[0].includes('默认生图引擎：nano'));

    svc._handleKookEvent({ channel_type: 'GROUP', type: 1, target_id: 'ch-gpt', author_id: '1000000001', content: '/img gpt', msg_id: 'g6' });
    svc._handleKookEvent({ channel_type: 'GROUP', type: 1, target_id: 'ch-gpt', author_id: '1000000001', content: '画透明底橘猫', msg_id: 'g7' });
    await svc.queueChain;

    assert.ok(promptsSeen[1].includes('默认生图引擎已切回：gpt'));
    assert.equal(sentImages.length, 1);
    assert.ok(sentImages[0].imageUrl.includes('gpt-image.png'));
    assert.equal(updated[updated.length - 1].content, '画好啦！');
  } finally {
    await svc.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// Helper to build a valid deflated ZIP archive in memory for testing .docx / .xlsx parsing
function buildTestZip(entries) {
  const localParts = [];
  const cdParts = [];
  let offset = 0;
  for (const [name, content] of Object.entries(entries)) {
    const nameBuf = Buffer.from(name, 'utf8');
    const rawBuf = Buffer.isBuffer(content) ? content : Buffer.from(String(content), 'utf8');
    const compBuf = zlib.deflateRawSync(rawBuf);

    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(8, 8); // deflate
    lfh.writeUInt32LE(compBuf.length, 18);
    lfh.writeUInt32LE(rawBuf.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    localParts.push(lfh, nameBuf, compBuf);

    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE(20, 4);
    cdh.writeUInt16LE(20, 6);
    cdh.writeUInt16LE(8, 10); // deflate
    cdh.writeUInt32LE(compBuf.length, 20);
    cdh.writeUInt32LE(rawBuf.length, 24);
    cdh.writeUInt16LE(nameBuf.length, 28);
    cdh.writeUInt32LE(offset, 42);
    cdParts.push(cdh, nameBuf);

    offset += lfh.length + nameBuf.length + compBuf.length;
  }
  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(Object.keys(entries).length, 8);
  eocd.writeUInt16LE(Object.keys(entries).length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...localParts, cdBuf, eocd]);
}

test('file-ingest parses real DOCX, XLSX, PDF, GBK TXT, rejects unsafe formats, and guard-hook allows safe media reads', async () => {
  const docxBuf = buildTestZip({
    'word/document.xml': '<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>第一段：你好 &amp; 世界</w:t></w:r></w:p><w:tbl><w:tr><w:tc><w:p><w:r><w:t>姓名</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>分数</w:t></w:r></w:p></w:tc></w:tr><w:tr><w:tc><w:p><w:r><w:t>张三</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>98</w:t></w:r></w:p></w:tc></w:tr></w:tbl></w:body></w:document>',
    'word/footnotes.xml': '<w:footnotes><w:footnote><w:p><w:r><w:t>补充注释1</w:t></w:r></w:p></w:footnote></w:footnotes>',
  });
  const docxText = fileIngest.extractDocxText(docxBuf);
  assert.ok(docxText.includes('第一段：你好 & 世界'));
  assert.ok(docxText.includes('姓名'));
  assert.ok(docxText.includes('张三'));
  assert.ok(docxText.includes('补充注释1'));

  const xlsxBuf = buildTestZip({
    'xl/sharedStrings.xml': '<sst><si><t>项目</t></si><si><t>预算</t></si><si><t>服务器</t></si></sst>',
    'xl/workbook.xml': '<workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="费用清单" r:id="rId1"/></sheets></workbook>',
    'xl/_rels/workbook.xml.rels': '<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>',
    'xl/worksheets/sheet1.xml': '<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row><row r="2"><c r="A2" t="s"><v>2</v></c><c r="C2"><v>520</v></c></row></sheetData></worksheet>',
  });
  const xlsxText = fileIngest.extractXlsxText(xlsxBuf);
  assert.ok(xlsxText.includes('工作表：费用清单'));
  assert.ok(xlsxText.includes('项目\t预算'));
  assert.ok(xlsxText.includes('服务器\t\t520'));

  // Test downloadAndPrepareIncomingFile with mocked fetchFn
  const tmpMedia = fs.mkdtempSync(path.join(os.tmpdir(), 'kook-file-ingest-'));
  try {
    const resDocx = await fileIngest.downloadAndPrepareIncomingFile(
      { url: 'https://img.kookapp.cn/attachments/plan.docx', name: '方案.docx' },
      tmpMedia,
      { fetchFn: async () => ({ buffer: docxBuf, contentType: 'application/octet-stream' }) },
    );
    assert.equal(resDocx.kind, 'docx_text');
    assert.ok(resDocx.localPath.endsWith('-docx.txt'));
    assert.ok(fs.readFileSync(resDocx.localPath, 'utf8').includes('第一段：你好 & 世界'));

    const pdfBuf = Buffer.from('%PDF-1.7\n1 0 obj\n<<>>\nendobj\n%%EOF', 'ascii');
    const resPdf = await fileIngest.downloadAndPrepareIncomingFile(
      { url: 'https://img.kookapp.cn/attachments/paper.pdf', name: '论文.pdf' },
      tmpMedia,
      { fetchFn: async () => ({ buffer: pdfBuf, contentType: 'application/pdf' }) },
    );
    assert.equal(resPdf.kind, 'pdf');
    assert.ok(resPdf.localPath.endsWith('.pdf'));

    // Reject legacy .doc and executables
    await assert.rejects(
      () => fileIngest.downloadAndPrepareIncomingFile({ url: 'https://img.kookapp.cn/a.doc', name: 'old.doc' }, tmpMedia),
      /旧版 Word/,
    );
    await assert.rejects(
      () => fileIngest.downloadAndPrepareIncomingFile({ url: 'https://img.kookapp.cn/a.exe', name: 'bad.exe' }, tmpMedia),
      /暂不支持该文件格式/,
    );
  } finally {
    fs.rmSync(tmpMedia, { recursive: true, force: true });
  }

  // guard-hook media read_file checks (allow safe pdf/txt in MEDIA_ROOT, deny bat/exe and deny write_file)
  fs.mkdirSync(MEDIA_DIR, { recursive: true });
  const testPdf = path.join(MEDIA_DIR, '_unit_test_doc.pdf');
  const testTxt = path.join(MEDIA_DIR, '_unit_test_docx.txt');
  const testBat = path.join(MEDIA_DIR, '_unit_test_bad.bat');
  fs.writeFileSync(testPdf, '%PDF-1.4\n', 'ascii');
  fs.writeFileSync(testTxt, 'hello', 'utf8');
  fs.writeFileSync(testBat, 'echo hi', 'ascii');
  try {
    assert.equal(guard.decide({ toolCall: { name: 'read_file', args: { Path: testPdf } } }).decision, 'allow');
    assert.equal(guard.decide({ toolCall: { name: 'read_file', args: { Path: testTxt } } }).decision, 'allow');
    assert.equal(guard.decide({ toolCall: { name: 'read_file', args: { Path: testBat } } }).decision, 'deny');
    assert.equal(guard.decide({ toolCall: { name: 'write_file', args: { Path: testTxt, Content: 'overwrite' } } }).decision, 'deny');
  } finally {
    for (const p of [testPdf, testTxt, testBat]) {
      try { fs.unlinkSync(p); } catch {}
    }
  }
});

test('KookBridgeService ingests KOOK type=4 files, quoted files, and rejects unsupported files with 0 AI calls', async () => {
  // Parse type=4 document vs image-as-file vs card file module
  const parsedDoc = media.extractKookMessageContent({
    type: 4,
    content: 'https://img.kookapp.cn/attachments/abc.docx',
    extra: { attachments: { type: 'file', name: '需求.docx', url: 'https://img.kookapp.cn/attachments/abc.docx', size: 1234 } },
  });
  assert.equal(parsedDoc.files.length, 1);
  assert.equal(parsedDoc.files[0].name, '需求.docx');
  assert.equal(parsedDoc.imageUrls.length, 0);

  const parsedImgAsFile = media.extractKookMessageContent({
    type: 4,
    content: 'https://img.kookapp.cn/attachments/raw.png',
    extra: { attachments: { type: 'file', name: '原图.png', url: 'https://img.kookapp.cn/attachments/raw.png', size: 2048 } },
  });
  assert.equal(parsedImgAsFile.imageUrls.length, 1);
  assert.equal(parsedImgAsFile.files.length, 0);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kook-type4-e2e-'));
  fs.writeFileSync(
    path.join(tmpDir, 'config.json'),
    JSON.stringify({ kookBotToken: '', channelId: 'ch-file', ownerUserId: '1000000001', lockPort: 48933 }),
    'utf8',
  );
  const svc = new KookBridgeService({ dataDir: tmpDir });
  const updated = [];
  const turnsSeen = [];
  svc.downloadFile = async (f) => {
    if (f.name.endsWith('.exe')) throw new Error('暂不支持该文件格式（virus.exe）');
    return {
      originalName: f.name,
      localPath: path.join(svc.mediaDir, 'file-mock-docx.txt'),
      kind: 'docx_text',
      sizeBytes: 500,
    };
  };
  svc.kook = {
    botUser: { id: 'bot-1' },
    createMessage: async () => 'think-f1',
    updateMessage: async (m) => { updated.push(m.content); },
    stop: () => {},
  };
  svc.agyRunner.runTurn = async (arg) => {
    turnsSeen.push(arg);
    return { text: '已看完你的 Word 文档！', turns: turnsSeen.length, conversationId: 'cf1', generatedImages: [] };
  };

  try {
    // 1. Direct type=4 Word upload
    svc._handleKookEvent({
      channel_type: 'GROUP',
      type: 4,
      target_id: 'ch-file',
      author_id: 'user-777',
      content: 'https://img.kookapp.cn/attachments/plan.docx',
      extra: { attachments: { type: 'file', name: '计划.docx', url: 'https://img.kookapp.cn/attachments/plan.docx', size: 999 } },
      msg_id: 'f1',
    });

    // 2. Quote-reply a previous type=4 file message with a specific question
    svc._handleKookEvent({
      channel_type: 'GROUP',
      type: 1,
      target_id: 'ch-file',
      author_id: 'user-777',
      content: '帮我提取里面的表格',
      msg_id: 'f2',
      extra: {
        quote: {
          id: 'orig-f1',
          type: 4,
          content: 'https://img.kookapp.cn/attachments/data.xlsx',
          attachments: { type: 'file', name: '数据.xlsx', url: 'https://img.kookapp.cn/attachments/data.xlsx' },
          author: { id: 'user-777', nickname: '盖伦' },
        },
      },
    });

    // 3. Unsupported .exe file -> friendly error, 0 AI turn
    svc._handleKookEvent({
      channel_type: 'GROUP',
      type: 4,
      target_id: 'ch-file',
      author_id: 'user-777',
      content: 'https://img.kookapp.cn/attachments/virus.exe',
      extra: { attachments: { type: 'file', name: 'virus.exe', url: 'https://img.kookapp.cn/attachments/virus.exe' } },
      msg_id: 'f3',
    });

    await svc.queueChain;
    assert.equal(turnsSeen.length, 2);
    assert.equal(turnsSeen[0].fileItems.length, 1);
    assert.equal(turnsSeen[0].fileItems[0].originalName, '计划.docx');
    assert.equal(turnsSeen[1].fileItems.length, 1);
    assert.equal(turnsSeen[1].fileItems[0].originalName, '数据.xlsx');
    assert.ok(turnsSeen[1].text.includes('[引用了 盖伦 发送的文件：数据.xlsx]'));
    assert.ok(updated[updated.length - 1].includes('暂不支持该文件格式'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Tier-1 hardening: Excel self-closing cells + incremental budget, IPv6/CDN/UNC checks, emoji-safe splitting', () => {
  // 1. Self-closing empty cell <c r="A1"/> must NOT shift B1 into column A
  const xlsxEmptyCell = buildTestZip({
    'xl/sharedStrings.xml': '<sst><si><t>在B列</t></si><si><t>长文本重复</t></si></sst>',
    'xl/workbook.xml': '<workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="测试表" r:id="rId1"/></sheets></workbook>',
    'xl/_rels/workbook.xml.rels': '<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>',
    'xl/worksheets/sheet1.xml': '<worksheet><sheetData><row r="1"><c r="A1"/><c r="B1" t="s"><v>0</v></c></row></sheetData></worksheet>',
  });
  const parsedEmpty = fileIngest.extractXlsxText(xlsxEmptyCell);
  assert.ok(parsedEmpty.includes('\t在B列'), `Expected B1 in column 2, got: ${parsedEmpty}`);

  // 2. Incremental char budget stops expansion early
  const bigRows = Array.from({ length: 500 }, (_, i) => `<row r="${i + 1}"><c r="A${i + 1}" t="s"><v>1</v></c></row>`).join('');
  const xlsxBig = buildTestZip({
    'xl/sharedStrings.xml': `<sst><si><t>${'A'.repeat(200)}</t></si><si><t>${'甲'.repeat(500)}</t></si></sst>`,
    'xl/worksheets/sheet1.xml': `<worksheet><sheetData>${bigRows}</sheetData></worksheet>`,
  });
  const capped = fileIngest.extractXlsxText(xlsxBig, { maxChars: 600 });
  assert.ok(capped.includes('已截断至前 600 字'));
  assert.ok(capped.length < 800);

  // 3. IPv6 hex-mapped & NAT64 blocking + KOOK CDN allowlist + query strip
  assert.equal(media.isBlockedIpAddress('::ffff:7f00:1'), true);
  assert.equal(media.isBlockedIpAddress('0:0:0:0:0:ffff:7f00:1'), true);
  assert.equal(media.isBlockedIpAddress('::ffff:10.0.0.5'), true);
  assert.equal(media.isBlockedIpAddress('64:ff9b::127.0.0.1'), true);
  assert.equal(media.isBlockedIpAddress('2001:db8::1'), true);
  assert.equal(media.isBlockedIpAddress('2606:4700:4700::1111'), false);
  assert.equal(media.isOfficialKookCdnHost('img.kookapp.cn'), true);
  assert.equal(media.isOfficialKookCdnHost('img.kaiheila.cn'), true);
  assert.equal(media.isOfficialKookCdnHost('img.kookapp.cn.evil.com'), false);
  assert.equal(media.stripUrlQuery('https://img.kookapp.cn/a.png?sign=abc&exp=123'), 'https://img.kookapp.cn/a.png');

  // 4. UNC / device paths rejected immediately before any SMB I/O
  const t0 = Date.now();
  assert.throws(() => codexImg.resolveAllowedRefImagePaths(['\\\\192.0.2.1\\share\\evil.png']), /网络共享|设备路径/);
  assert.throws(() => codexImg.resolveAllowedRefImagePaths(['\\\\?\\C:\\Windows\\win.ini']), /网络共享|设备路径/);
  assert.ok(Date.now() - t0 < 200);
  assert.equal(guard.decide({ toolCall: { name: 'read_file', args: { Path: '\\\\192.0.2.1\\share\\a.png' } } }).decision, 'deny');

  // 5. Escaped KMarkdown chunking respects escaped length & never splits UTF-16 emoji surrogate pairs
  const emojiHeavy = '😂*测试*'.repeat(60);
  const chunks = textFmt.splitEscapedKMarkdownChunks(emojiHeavy, 100);
  assert.ok(chunks.length > 1);
  for (const c of chunks) {
    assert.ok(c.length <= 100, `Escaped chunk exceeded 100: ${c.length}`);
    // Verify no lone surrogates
    for (let i = 0; i < c.length; i += 1) {
      const code = c.charCodeAt(i);
      if (code >= 0xd800 && code <= 0xdbff) {
        const next = c.charCodeAt(i + 1);
        assert.ok(next >= 0xdc00 && next <= 0xdfff, 'Found broken high surrogate');
        i += 1;
      } else {
        assert.ok(!(code >= 0xdc00 && code <= 0xdfff), 'Found lone low surrogate');
      }
    }
  }
});

test('Tier-1 hardening: per-turn media isolation blocks late/overflow images, live /silent cancels queued turns, 40011 returns friendly message', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kook-tier1-e2e-'));
  const lockPort = 48935;
  fs.writeFileSync(
    path.join(tmpDir, 'config.json'),
    JSON.stringify({ kookBotToken: '', channelId: 'ch-t1', ownerUserId: '1000000001', lockPort }),
    'utf8',
  );
  const svc = new KookBridgeService({ dataDir: tmpDir });
  const fakePng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);

  let releaseSlowGen;
  const slowGenStarted = new Promise((r) => {
    svc.generateGptImage = async () => {
      r();
      await new Promise((res) => { releaseSlowGen = res; });
      return { buffer: fakePng, ext: '.png', mime: 'image/png', elapsedMs: 100 };
    };
  });

  const sentMsgs = [];
  const updatedMsgs = [];
  const sentImgs = [];
  let aiCallCount = 0;
  let force40011 = false;

  try {
    await svc.start();
    svc.kook = {
      botUser: { id: 'bot-1' },
      createMessage: async (m) => { sentMsgs.push(m.content); return 'think-t1'; },
      updateMessage: async (m) => {
        if (force40011 && !m.content.includes('审核被拦截')) {
          throw new Error('KOOK API /api/v3/message/update 失败 (code=40011): Content has violated moderation regulations.');
        }
        updatedMsgs.push(m.content);
      },
      uploadAssetBuffer: async () => 'https://img.kookapp.cn/assets/ok.png',
      createImageMessage: async (m) => { sentImgs.push(m); return 'im-1'; },
      deleteMessage: async () => {},
      stop: () => {},
    };

    // 1. Late async image request from turn 1 must NOT leak into turn 2
    let lateReqPromise = null;
    svc.agyRunner.runTurn = async ({ text }) => {
      aiCallCount += 1;
      if (text === 'turn1') {
        lateReqPromise = fetch(`http://127.0.0.1:${lockPort}/generate-gpt-image`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-web-image-token': svc.webImageToken },
          body: JSON.stringify({ prompt: 'slow late image' }),
        }).then((r) => r.json());
        await slowGenStarted;
        // Turn 1 finishes BEFORE slow generation completes
        return { text: 'turn1 done', turns: 1, conversationId: 'c1', generatedImages: [] };
      }
      return { text: 'turn2 done', turns: 2, conversationId: 'c1', generatedImages: [] };
    };

    svc._handleKookEvent({ channel_type: 'GROUP', type: 1, target_id: 'ch-t1', author_id: 'user-1', content: 'turn1', msg_id: 'm1' });
    await svc.queueChain;

    // Now release the late generation while turn 1 is already closed!
    releaseSlowGen();
    const lateJson = await lateReqPromise;
    assert.equal(lateJson.ok, false);
    assert.ok(lateJson.error.includes('已结束'));
    assert.equal(sentImgs.length, 0);

    // 2. Concurrent /silent before queued normal message stops queued turn from running AI
    svc._handleKookEvent({ channel_type: 'GROUP', type: 1, target_id: 'ch-t1', author_id: '1000000001', content: '/silent', msg_id: 'm2' });
    // Simulate a message enqueued right before silentMode flipped
    svc._enqueue(async () => {
      await svc._processUserMessage({ targetId: 'ch-t1', msgId: 'm3', authorId: 'user-1', text: 'turn2' });
    });
    await svc.queueChain;
    assert.equal(aiCallCount, 1);

    // 3. Re-enable and verify 40011 returns friendly Chinese message without raw English API dump
    svc._handleKookEvent({ channel_type: 'GROUP', type: 1, target_id: 'ch-t1', author_id: '1000000001', content: '/active', msg_id: 'm4' });
    await svc.queueChain;
    force40011 = true;
    svc._handleKookEvent({ channel_type: 'GROUP', type: 1, target_id: 'ch-t1', author_id: 'user-1', content: 'turn2', msg_id: 'm5' });
    await svc.queueChain;
    assert.ok(updatedMsgs[updatedMsgs.length - 1].includes('触发了 KOOK 平台审核被拦截'));
    assert.ok(!updatedMsgs[updatedMsgs.length - 1].includes('moderation regulations'));
  } finally {
    await svc.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('KookClient buffers out-of-order sn (1, 3, 2 -> 1, 2, 3), flushes real gaps, and /silent preempts queued turns immediately', async () => {
  // 1. Out-of-order KOOK sn: 1, 3, 2 must deliver 1, 2, 3 in strict order
  const client = new KookClient({ token: 'tok-test', gapWaitMs: 60 });
  const received = [];
  client.on('event', (d) => received.push(d.content));

  client.handleRawMessage(JSON.stringify({ s: 0, sn: 1, d: { msg_id: 'e1', content: 'msg-1' } }));
  client.handleRawMessage(JSON.stringify({ s: 0, sn: 3, d: { msg_id: 'e3', content: 'msg-3' } }));
  assert.deepEqual(received, ['msg-1']);
  assert.equal(client.latestSn, 1);

  client.handleRawMessage(JSON.stringify({ s: 0, sn: 2, d: { msg_id: 'e2', content: 'msg-2' } }));
  assert.deepEqual(received, ['msg-1', 'msg-2', 'msg-3']);
  assert.equal(client.latestSn, 3);

  // Permanent gap (sn=5 without sn=4) flushes cleanly after gapWaitMs
  client.handleRawMessage(JSON.stringify({ s: 0, sn: 5, d: { msg_id: 'e5', content: 'msg-5' } }));
  assert.deepEqual(received, ['msg-1', 'msg-2', 'msg-3']);
  await new Promise((r) => setTimeout(r, 120));
  assert.deepEqual(received, ['msg-1', 'msg-2', 'msg-3', 'msg-5']);
  assert.equal(client.latestSn, 5);
  client.stop();

  // 2. /silent preempts queued messages immediately while turn 1 is still running
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kook-preempt-test-'));
  fs.writeFileSync(
    path.join(tmpDir, 'config.json'),
    JSON.stringify({ kookBotToken: '', channelId: 'ch-pre', ownerUserId: '1000000001', lockPort: 48937 }),
    'utf8',
  );
  const svc = new KookBridgeService({ dataDir: tmpDir });
  let releaseTurn1;
  const turn1Started = new Promise((r) => {
    svc.agyRunner.runTurn = async ({ text }) => {
      aiRuns.push(text);
      if (text === 'slow-1') {
        r();
        await new Promise((res) => { releaseTurn1 = res; });
      }
      return { text: 'ok', turns: aiRuns.length, conversationId: 'c1', generatedImages: [] };
    };
  });
  const aiRuns = [];
  const replies = [];
  svc.kook = {
    botUser: { id: 'bot-1' },
    createMessage: async (m) => { replies.push(m.content); return 'm-1'; },
    updateMessage: async () => {},
    stop: () => {},
  };

  try {
    // Turn 1 starts, turns 2 and 3 queue behind it
    svc._handleKookEvent({ channel_type: 'GROUP', type: 1, target_id: 'ch-pre', author_id: 'u1', content: 'slow-1', msg_id: 'p1' });
    svc._handleKookEvent({ channel_type: 'GROUP', type: 1, target_id: 'ch-pre', author_id: 'u2', content: 'queued-2', msg_id: 'p2' });
    svc._handleKookEvent({ channel_type: 'GROUP', type: 1, target_id: 'ch-pre', author_id: 'u3', content: 'queued-3', msg_id: 'p3' });
    await turn1Started;

    // Owner sends /silent while turn 1 is STILL blocked — must flip silentMode immediately!
    svc._handleKookEvent({ channel_type: 'GROUP', type: 1, target_id: 'ch-pre', author_id: '1000000001', content: '/silent', msg_id: 'p4' });
    assert.equal(svc.cfg.silentMode, true);
    assert.ok(replies.some((r) => r.includes('已开启静默模式')));

    releaseTurn1();
    await svc.queueChain;
    // Queued turns 2 and 3 must NOT have invoked AI!
    assert.deepEqual(aiRuns, ['slow-1']);
  } finally {
    await svc.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
