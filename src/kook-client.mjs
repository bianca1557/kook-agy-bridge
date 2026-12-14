import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';

const KOOK_API_BASE = 'https://www.kookapp.cn';
const MAX_SEEN_MSG_IDS = 500;

export class KookClient extends EventEmitter {
  constructor({ token, log = () => {}, gapWaitMs = 3000 }) {
    super();
    this.token = String(token || '').trim();
    this.log = log;
    this.gapWaitMs = Math.max(50, Number(gapWaitMs) || 3000);
    this.ws = null;
    this.stopped = false;
    this.connected = false;
    this.botUser = null;
    this.sessionId = '';
    this.gatewayUrl = '';
    this.latestSn = 0;
    this.helloTimer = null;
    this.pingTimer = null;
    this.pongTimer = null;
    this.reconnectTimer = null;
    this.gapFlushTimer = null;
    this.reconnectAttempts = 0;
    this.seenMsgIds = new Set();
    this.pendingEvents = new Map();
  }

  async apiRequest(method, endpoint, body = null) {
    const url = `${KOOK_API_BASE}${endpoint}`;
    const headers = {
      Authorization: `Bot ${this.token}`,
    };
    const init = {
      method,
      headers,
      signal: AbortSignal.timeout(15_000),
    };
    if (body !== null) {
      headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    const res = await fetch(url, init);
    const json = await res.json().catch(() => null);
    if (!res.ok || !json || json.code !== 0) {
      const msg = json?.message || `HTTP ${res.status}`;
      throw new Error(`KOOK API ${endpoint} 失败 (code=${json?.code ?? res.status}): ${msg}`);
    }
    return json.data;
  }

  async getMe() {
    const data = await this.apiRequest('GET', '/api/v3/user/me');
    this.botUser = data;
    return data;
  }

  async getGateway() {
    const data = await this.apiRequest('GET', '/api/v3/gateway/index?compress=0');
    if (!data?.url) throw new Error('KOOK Gateway 返回缺少 url');
    return data.url;
  }

  async _createMessageWithQuoteFallback(payload) {
    try {
      const data = await this.apiRequest('POST', '/api/v3/message/create', payload);
      return data?.msg_id || '';
    } catch (err) {
      if (payload.quote && /Quote does not exist|quote/i.test(String(err?.message || ''))) {
        const retryPayload = { ...payload };
        delete retryPayload.quote;
        const data = await this.apiRequest('POST', '/api/v3/message/create', retryPayload);
        return data?.msg_id || '';
      }
      throw err;
    }
  }

  async createMessage({ targetId, content, quote = '' }) {
    const payload = {
      type: 9,
      target_id: String(targetId),
      content: String(content),
    };
    if (quote) payload.quote = String(quote);
    return await this._createMessageWithQuoteFallback(payload);
  }

  async createImageMessage({ targetId, imageUrl, quote = '' }) {
    const payload = {
      type: 2,
      target_id: String(targetId),
      content: String(imageUrl),
    };
    if (quote) payload.quote = String(quote);
    return await this._createMessageWithQuoteFallback(payload);
  }

  async createFileMessage({ targetId, fileUrl, filename = 'file.txt', size = 0, quote = '' }) {
    const cardContent = JSON.stringify([
      {
        type: 'card',
        theme: 'secondary',
        size: 'lg',
        modules: [
          {
            type: 'file',
            src: String(fileUrl),
            title: String(filename || 'file.txt').slice(0, 120),
            size: String(Number(size) > 0 ? Math.round(Number(size)) : 0),
          },
        ],
      },
    ]);
    const cardPayload = {
      type: 10,
      target_id: String(targetId),
      content: cardContent,
    };
    if (quote) cardPayload.quote = String(quote);
    try {
      return await this._createMessageWithQuoteFallback(cardPayload);
    } catch {
      const rawFilePayload = {
        type: 4,
        target_id: String(targetId),
        content: String(fileUrl),
      };
      if (quote) rawFilePayload.quote = String(quote);
      return await this._createMessageWithQuoteFallback(rawFilePayload);
    }
  }

  async uploadAssetBuffer(buf, filename = 'image.jpg', mime = 'image/jpeg') {
    const form = new FormData();
    form.append('file', new Blob([buf], { type: mime }), filename);

    const res = await fetch(`${KOOK_API_BASE}/api/v3/asset/create`, {
      method: 'POST',
      headers: {
        Authorization: `Bot ${this.token}`,
      },
      body: form,
      signal: AbortSignal.timeout(45_000),
    });
    const json = await res.json().catch(() => null);
    if (!res.ok || !json || json.code !== 0 || !json.data?.url) {
      const msg = json?.message || `HTTP ${res.status}`;
      throw new Error(`KOOK API /api/v3/asset/create 失败 (code=${json?.code ?? res.status}): ${msg}`);
    }
    return String(json.data.url);
  }

  async uploadAsset(filePath) {
    const buf = await fs.promises.readFile(filePath);
    const ext = path.extname(filePath).toLowerCase() || '.png';
    const mime = ext === '.jpg' || ext === '.jpeg'
      ? 'image/jpeg'
      : ext === '.webp'
        ? 'image/webp'
        : ext === '.gif'
          ? 'image/gif'
          : 'image/png';
    return await this.uploadAssetBuffer(buf, path.basename(filePath), mime);
  }

  async deleteMessage(msgId) {
    if (!msgId) return;
    await this.apiRequest('POST', '/api/v3/message/delete', {
      msg_id: String(msgId),
    });
  }

  async getMessageView(msgId) {
    const id = String(msgId || '').trim();
    if (!id) return null;
    return await this.apiRequest('GET', `/api/v3/message/view?msg_id=${encodeURIComponent(id)}`);
  }

  async updateMessage({ msgId, content }) {
    await this.apiRequest('POST', '/api/v3/message/update', {
      msg_id: String(msgId),
      content: String(content),
    });
  }

  async start() {
    this.stopped = false;
    try {
      const me = await this.getMe();
      this.log(`KOOK 机器人身份校验成功: ${me.username}#${me.identify_num} (id=${me.id})`);
    } catch (err) {
      this.log(`KOOK getMe 失败: ${err.message}`);
      this.scheduleReconnect();
      return;
    }
    await this.connect();
  }

  stop() {
    this.stopped = true;
    this.connected = false;
    this.clearTimers();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      try {
        this.ws.onopen = null;
        this.ws.onmessage = null;
        this.ws.onerror = null;
        this.ws.onclose = null;
        this.ws.close(1000, 'cli_exit');
      } catch {}
      this.ws = null;
    }
  }

  clearTimers() {
    if (this.helloTimer) {
      clearTimeout(this.helloTimer);
      this.helloTimer = null;
    }
    if (this.pingTimer) {
      clearTimeout(this.pingTimer);
      this.pingTimer = null;
    }
    if (this.pongTimer) {
      clearTimeout(this.pongTimer);
      this.pongTimer = null;
    }
    if (this.gapFlushTimer) {
      clearTimeout(this.gapFlushTimer);
      this.gapFlushTimer = null;
    }
  }

  _resetSessionState() {
    this.sessionId = '';
    this.gatewayUrl = '';
    this.latestSn = 0;
    this.pendingEvents.clear();
    if (this.gapFlushTimer) {
      clearTimeout(this.gapFlushTimer);
      this.gapFlushTimer = null;
    }
  }

  _dispatchEvent(d) {
    if (!d || typeof d !== 'object') return;
    const msgId = String(d.msg_id || '').trim();
    if (msgId) {
      if (this.seenMsgIds.has(msgId)) return;
      this.seenMsgIds.add(msgId);
      if (this.seenMsgIds.size > MAX_SEEN_MSG_IDS) {
        const oldest = this.seenMsgIds.values().next().value;
        if (oldest !== undefined) this.seenMsgIds.delete(oldest);
      }
    }
    this.emit('event', d);
  }

  _drainOrderedEvents() {
    while (this.pendingEvents.has(this.latestSn + 1)) {
      this.latestSn += 1;
      const nextEvent = this.pendingEvents.get(this.latestSn);
      this.pendingEvents.delete(this.latestSn);
      this._dispatchEvent(nextEvent);
    }
    if (this.pendingEvents.size === 0 && this.gapFlushTimer) {
      clearTimeout(this.gapFlushTimer);
      this.gapFlushTimer = null;
    }
  }

  _flushOutOfOrderGap() {
    this.gapFlushTimer = null;
    if (this.pendingEvents.size === 0) return;
    const sortedSns = [...this.pendingEvents.keys()].sort((a, b) => a - b);
    for (const sn of sortedSns) {
      const ev = this.pendingEvents.get(sn);
      this.pendingEvents.delete(sn);
      if (sn > this.latestSn) {
        this.latestSn = sn;
        this._dispatchEvent(ev);
      }
    }
  }

  async connect() {
    if (this.stopped) return;
    this.clearTimers();
    if (this.ws) {
      try { this.ws.close(); } catch {}
      this.ws = null;
    }

    if (!this.botUser) {
      try {
        const me = await this.getMe();
        this.log(`KOOK 机器人身份校验成功: ${me.username}#${me.identify_num} (id=${me.id})`);
      } catch (err) {
        this.log(`KOOK getMe 失败: ${err.message}`);
        this.scheduleReconnect();
        return;
      }
    }

    const isResume = Boolean(this.sessionId && this.latestSn > 0);
    let gatewayUrl = isResume ? this.gatewayUrl : '';
    if (!gatewayUrl) {
      try {
        gatewayUrl = await this.getGateway();
        this.gatewayUrl = gatewayUrl;
      } catch (err) {
        this.log(`获取 KOOK Gateway 失败: ${err.message}`);
        this.scheduleReconnect();
        return;
      }
    }

    let wsUrl = gatewayUrl;
    if (isResume) {
      const sep = wsUrl.includes('?') ? '&' : '?';
      wsUrl = `${wsUrl}${sep}resume=1&sn=${this.latestSn}&session_id=${encodeURIComponent(this.sessionId)}`;
    }

    this.log(`正在连接 KOOK WebSocket...`);
    const ws = new WebSocket(wsUrl);
    this.ws = ws;

    this.helloTimer = setTimeout(() => {
      if (this.ws === ws && !this.connected) {
        this.log('KOOK HELLO 握手超时 (6s)，准备重连...');
        try { ws.close(); } catch {}
      }
    }, 6000);

    ws.onmessage = (ev) => {
      if (this.ws !== ws) return;
      this.handleRawMessage(ev.data);
    };

    ws.onerror = () => {
      // onclose handles reconnect
    };

    ws.onclose = (ev) => {
      if (this.ws !== ws) return;
      this.clearTimers();
      const wasConnected = this.connected;
      this.connected = false;
      this.ws = null;
      if (!this.stopped) {
        this.log(`KOOK WebSocket 已断开 (code=${ev.code ?? '?'})${wasConnected ? '' : '，连接未建立'}`);
        this.emit('disconnected');
        this.scheduleReconnect();
      }
    };
  }

  handleRawMessage(raw) {
    let text = '';
    if (typeof raw === 'string') {
      text = raw;
    } else if (raw instanceof ArrayBuffer) {
      text = Buffer.from(raw).toString('utf8');
    } else if (Buffer.isBuffer(raw)) {
      text = raw.toString('utf8');
    } else {
      return;
    }

    let packet;
    try {
      packet = JSON.parse(text);
    } catch {
      return;
    }

    const s = Number(packet?.s);
    if (s === 1) {
      // HELLO
      if (this.helloTimer) {
        clearTimeout(this.helloTimer);
        this.helloTimer = null;
      }
      const code = Number(packet?.d?.code);
      if (code === 0) {
        this.connected = true;
        this.reconnectAttempts = 0;
        if (packet?.d?.session_id) this.sessionId = String(packet.d.session_id);
        this.log(`KOOK WebSocket 握手成功 (session_id=${this.sessionId})`);
        this.emit('connected');
        this.scheduleNextPing();
      } else {
        this.log(`KOOK HELLO 失败 (code=${code})，重置会话重连...`);
        this._resetSessionState();
        try { this.ws?.close(); } catch {}
      }
      return;
    }

    if (s === 3) {
      // PONG
      if (this.pongTimer) {
        clearTimeout(this.pongTimer);
        this.pongTimer = null;
      }
      return;
    }

    if (s === 5) {
      // RECONNECT
      this.log(`收到 KOOK RECONNECT 指令 (code=${packet?.d?.code ?? '?'})，清空 sn 重新连接...`);
      this._resetSessionState();
      try { this.ws?.close(); } catch {}
      return;
    }

    if (s === 6) {
      // RESUME ACK
      this.connected = true;
      this.reconnectAttempts = 0;
      if (packet?.d?.session_id) this.sessionId = String(packet.d.session_id);
      this.log('KOOK 会话恢复成功 (RESUME ACK)');
      this._drainOrderedEvents();
      return;
    }

    if (s === 0) {
      // EVENT
      const d = packet?.d;
      if (!d || typeof d !== 'object') return;
      const sn = Number(packet?.sn);
      if (Number.isInteger(sn) && sn > 0) {
        if (sn <= this.latestSn) {
          return; // already processed
        }
        if (this.latestSn === 0 || sn === this.latestSn + 1) {
          this.latestSn = sn;
          this._dispatchEvent(d);
          this._drainOrderedEvents();
          return;
        }
        // Out-of-order event (sn > latestSn + 1): buffer briefly so missing lower sn isn't dropped
        if (!this.pendingEvents.has(sn)) {
          if (this.pendingEvents.size >= 200) {
            this._flushOutOfOrderGap();
          }
          this.pendingEvents.set(sn, d);
        }
        if (!this.gapFlushTimer) {
          this.gapFlushTimer = setTimeout(() => this._flushOutOfOrderGap(), this.gapWaitMs);
          this.gapFlushTimer.unref?.();
        }
        return;
      }
      this._dispatchEvent(d);
    }
  }

  scheduleNextPing() {
    if (this.stopped || !this.connected) return;
    if (this.pingTimer) clearTimeout(this.pingTimer);
    const delay = 26_000 + Math.floor(Math.random() * 6_000);
    this.pingTimer = setTimeout(() => {
      if (this.stopped || !this.ws || this.ws.readyState !== WebSocket.OPEN) return;
      try {
        this.ws.send(JSON.stringify({ s: 2, sn: this.latestSn }));
      } catch {
        try { this.ws.close(); } catch {}
        return;
      }
      this.pongTimer = setTimeout(() => {
        this.log('KOOK 心跳 PONG 超时 (6s)，断开重连...');
        try { this.ws?.close(); } catch {}
      }, 6000);
      this.scheduleNextPing();
    }, delay);
  }

  scheduleReconnect() {
    if (this.stopped) return;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    const delay = Math.min(30_000, 2000 * Math.pow(2, Math.min(this.reconnectAttempts, 4)));
    this.reconnectAttempts += 1;
    this.log(`将在 ${Math.round(delay / 1000)} 秒后重连 KOOK...`);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.connect();
    }, delay);
  }
}
