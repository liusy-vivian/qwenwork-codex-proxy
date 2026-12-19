#!/usr/bin/env node
// qwenwork-codex-proxy
// 把千问办公（QwenWork）账号包装成一个 OpenAI 兼容的 API Key 端点，供 Codex CLI / cc-switch 使用。
// 复用 dsh-qwenwork-connect 的 core 协议层：设备流登录、T1->T2 令牌、chat-modes-v2 目录、四协议驱动。
// 暴露：POST /v1/responses、POST /v1/chat/completions、GET /v1/models、GET /health
import http from 'node:http';
import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function parseJsonEnv(raw) {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw);
    return v && typeof v === 'object' ? v : null;
  } catch {
    return null;
  }
}

function loadConfig() {
  const file = process.env.QW_CONFIG || path.join(__dirname, 'config.json');
  let fileCfg = {};
  if (fs.existsSync(file)) {
    try {
      fileCfg = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (e) {
      console.error('读取配置文件失败: ' + file + ' -> ' + e.message);
    }
  }
  const env = process.env;
  return {
    key: env.QW_PROXY_KEY || fileCfg.key || 'sk-qwenwork-local',
    host: env.QW_HOST || fileCfg.host || '127.0.0.1',
    port: Number(env.QW_PORT || fileCfg.port || 8787),
    site: env.QW_SITE || fileCfg.site || 'cn',
    credentialFile: env.QW_CREDENTIAL_FILE || fileCfg.credentialFile || null,
    machineIdPath: env.QW_MACHINE_ID || fileCfg.machineIdPath || null,
    corePath: env.QW_CORE || fileCfg.corePath || null,
    defaultModel: env.QW_DEFAULT_MODEL || fileCfg.defaultModel || null,
    modelMap: fileCfg.modelMap || parseJsonEnv(env.QW_MODEL_MAP) || {},
    forceProtocol: env.QW_FORCE_PROTOCOL || fileCfg.forceProtocol || null,
    maxOutputTokens: Number(env.QW_MAX_OUTPUT_TOKENS || fileCfg.maxOutputTokens || 0) || null,
    verbose: env.QW_LOG === '1' || fileCfg.verbose === true
  };
}

const CFG = loadConfig();

function log(...args) {
  console.error(new Date().toISOString(), ...args);
}
function debug(...args) {
  if (CFG.verbose) log('[debug]', ...args);
}

class HttpError extends Error {
  constructor(status, message, type = 'invalid_request_error', code) {
    super(message);
    this.status = status;
    this.type = type;
    this.code = code;
  }
}

async function loadCore() {
  const candidates = [];
  if (CFG.corePath) candidates.push(pathToFileURL(path.resolve(CFG.corePath)).href);
  candidates.push('dsh-qwenwork-connect/core');
  const profilesDir = path.join(os.homedir(), '.dsh', 'profiles');
  try {
    for (const name of fs.readdirSync(profilesDir)) {
      const p = path.join(profilesDir, name, 'node_modules', 'dsh-qwenwork-connect', 'dist', 'core', 'index.js');
      if (fs.existsSync(p)) candidates.push(pathToFileURL(p).href);
    }
  } catch {}
  let lastErr = null;
  for (const c of candidates) {
    try {
      const mod = await import(c);
      if (mod && mod.SiteRuntime) {
        log('协议层: ' + c);
        return mod;
      }
    } catch (e) {
      lastErr = e;
    }
  }
  throw new Error(
    '找不到 dsh-qwenwork-connect/core。请先 npm i dsh-qwenwork-connect，或用 QW_CORE 指向 dist/core/index.js。' +
      (lastErr ? ' 最后错误: ' + lastErr.message : '')
  );
}

const runtimes = new Map();

function getRuntime(core, siteId) {
  let rt = runtimes.get(siteId);
  if (rt) return rt;
  const store = new core.FileCredentialStore({
    pathForSite: (s) => CFG.credentialFile || core.resolveSiteCredentialPath(s)
  });
  rt = new core.SiteRuntime({
    siteId,
    store,
    rawConfig: {},
    ...(CFG.machineIdPath ? { machineIdPath: CFG.machineIdPath } : {}),
    logger: {
      debug: (...a) => debug('[site]', ...a),
      info: (...a) => debug('[site]', ...a),
      warn: (...a) => log('[warn]', ...a),
      error: (...a) => log('[error]', ...a)
    }
  });
  runtimes.set(siteId, rt);
  return rt;
}

async function ensureCatalog(core, rt) {
  if (rt.hasCatalogLoaded()) return;
  await rt.refreshCatalog(false);
}

function resolveEntry(rt, requested) {
  let id = requested;
  if (CFG.modelMap && typeof CFG.modelMap[id] === 'string') id = CFG.modelMap[id];
  if (id.startsWith('qwenwork/')) id = id.slice('qwenwork/'.length);
  let entry = rt.findModel(id);
  if (!entry && CFG.defaultModel) entry = rt.findModel(CFG.defaultModel);
  return entry;
}

// ---------- 请求解析 ----------

function parseDataUrl(url) {
  const m = /^data:([^;,]+);base64,(.+)$/s.exec(url || '');
  if (!m) return null;
  return { type: 'image', mediaType: m[1], base64Data: m[2] };
}

function toParts(content) {
  if (typeof content === 'string') return content ? [{ type: 'text', text: content }] : [];
  if (!Array.isArray(content)) return [];
  const parts = [];
  for (const p of content) {
    if (!p || typeof p !== 'object') continue;
    if (typeof p.text === 'string' && p.text !== '') {
      parts.push({ type: 'text', text: p.text });
      continue;
    }
    if (p.type === 'input_image' || p.type === 'image_url' || p.type === 'output_image') {
      const raw = p.image_url && typeof p.image_url === 'object' ? p.image_url.url : p.image_url ?? p.url;
      const img = parseDataUrl(typeof raw === 'string' ? raw : '');
      if (img) parts.push(img);
    }
  }
  return parts;
}

function partsText(parts) {
  return parts.filter((p) => p.type === 'text').map((p) => p.text).join('');
}

function newAssistant() {
  return { role: 'assistant', text: '', toolCalls: [], _reasoningItems: [] };
}

function parseResponsesMessages(body) {
  const messages = [];
  const systemParts = [];
  if (typeof body.instructions === 'string' && body.instructions.trim() !== '') {
    systemParts.push(body.instructions);
  }
  const rawInput = body.input;
  const items =
    typeof rawInput === 'string'
      ? [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: rawInput }] }]
      : Array.isArray(rawInput)
        ? rawInput
        : [];
  let pending = null;
  const flush = () => {
    if (!pending) return;
    const msg = {
      role: 'assistant',
      text: pending.text,
      toolCalls: pending.toolCalls
    };
    if (pending._reasoningItems.length > 0) {
      msg.replayState = { protocol: 'openai/responses', reasoningItems: pending._reasoningItems };
    }
    messages.push(msg);
    pending = null;
  };
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const type = item.type ?? (item.role ? 'message' : undefined);
    if (type === 'message' || item.role) {
      const role = item.role;
      if (role === 'system' || role === 'developer') {
        flush();
        const t = partsText(toParts(item.content));
        if (t) systemParts.push(t);
        continue;
      }
      if (role === 'user') {
        flush();
        messages.push({ role: 'user', parts: toParts(item.content) });
        continue;
      }
      if (role === 'assistant') {
        if (!pending) pending = newAssistant();
        const t = partsText(toParts(item.content));
        if (t) pending.text += (pending.text ? '\n' : '') + t;
        continue;
      }
      continue;
    }
    if (type === 'function_call') {
      if (!pending) pending = newAssistant();
      pending.toolCalls.push({
        id: item.call_id ?? item.id ?? '',
        name: item.name ?? 'tool',
        arguments: typeof item.arguments === 'string' ? item.arguments : JSON.stringify(item.arguments ?? {})
      });
      continue;
    }
    if (type === 'function_call_output') {
      flush();
      messages.push({
        role: 'tool',
        toolCallId: item.call_id ?? item.id ?? '',
        parts: toParts(item.output)
      });
      continue;
    }
    if (type === 'reasoning') {
      if (!pending) pending = newAssistant();
      pending._reasoningItems.push(item);
      continue;
    }
    debug('忽略不支持的 input 项: ' + String(type));
  }
  flush();
  if (systemParts.length > 0) messages.unshift({ role: 'system', text: systemParts.join('\n\n') });
  return messages;
}

function parseResponsesTools(body) {
  const out = [];
  for (const t of Array.isArray(body.tools) ? body.tools : []) {
    if (!t || typeof t !== 'object') continue;
    const type = t.type ?? 'function';
    if (type !== 'function') {
      debug('忽略非 function 工具: ' + String(type));
      continue;
    }
    const fn = t.function && typeof t.function === 'object' ? t.function : t;
    const name = fn.name;
    if (typeof name !== 'string' || name === '') continue;
    out.push({
      name,
      description: typeof fn.description === 'string' ? fn.description : '',
      parameters: fn.parameters && typeof fn.parameters === 'object' ? fn.parameters : { type: 'object', properties: {} }
    });
  }
  return out;
}

function parseChatMessages(body) {
  const messages = [];
  const systemParts = [];
  for (const m of Array.isArray(body.messages) ? body.messages : []) {
    if (!m || typeof m !== 'object') continue;
    const role = m.role;
    if (role === 'system' || role === 'developer') {
      const t = partsText(toParts(m.content));
      if (t) systemParts.push(t);
      continue;
    }
    if (role === 'user') {
      messages.push({ role: 'user', parts: toParts(m.content) });
      continue;
    }
    if (role === 'assistant') {
      const toolCalls = Array.isArray(m.tool_calls)
        ? m.tool_calls.map((tc) => ({
            id: tc.id ?? '',
            name: tc.function?.name ?? tc.name ?? 'tool',
            arguments:
              typeof tc.function?.arguments === 'string'
                ? tc.function.arguments
                : JSON.stringify(tc.function?.arguments ?? {})
          }))
        : [];
      const msg = { role: 'assistant', text: partsText(toParts(m.content)), toolCalls };
      if (typeof m.reasoning_content === 'string' && m.reasoning_content !== '') msg.reasoning = m.reasoning_content;
      messages.push(msg);
      continue;
    }
    if (role === 'tool' || role === 'function') {
      messages.push({ role: 'tool', toolCallId: m.tool_call_id ?? m.id ?? '', parts: toParts(m.content) });
      continue;
    }
  }
  if (systemParts.length > 0) messages.unshift({ role: 'system', text: systemParts.join('\n\n') });
  return messages;
}

function parseChatTools(body) {
  const out = [];
  for (const t of Array.isArray(body.tools) ? body.tools : []) {
    if (!t || typeof t !== 'object') continue;
    const fn = t.function && typeof t.function === 'object' ? t.function : t;
    if (typeof fn.name !== 'string' || fn.name === '') continue;
    out.push({
      name: fn.name,
      description: typeof fn.description === 'string' ? fn.description : '',
      parameters: fn.parameters && typeof fn.parameters === 'object' ? fn.parameters : { type: 'object', properties: {} }
    });
  }
  return out;
}

function stripImages(messages) {
  let dropped = 0;
  for (const m of messages) {
    if (!Array.isArray(m.parts)) continue;
    const kept = m.parts.filter((p) => {
      if (p.type === 'image') {
        dropped += 1;
        return false;
      }
      return true;
    });
    m.parts = kept;
  }
  if (dropped > 0) debug('模型不支持图片，已丢弃 ' + dropped + ' 张');
}

function pickSessionId(req, body) {
  const candidates = [
    body.prompt_cache_key,
    body.conversation,
    body.session_id,
    req.headers['x-session-id'],
    req.headers['session_id']
  ];
  for (const c of candidates) {
    if (typeof c === 'string' && c.trim() !== '') return c.trim();
  }
  return crypto.randomUUID();
}

function buildDriverInput(core, entry, { messages, tools, body, sessionId }) {
  const reasoningOptions = core.resolveModelReasoningOptions(entry);
  const requested = core.normalizeReasoningEffort(body?.reasoning?.effort ?? body?.reasoning_effort);
  let effort = requested ?? reasoningOptions?.defaultEffort;
  if (reasoningOptions && effort && !reasoningOptions.efforts.includes(effort)) {
    effort = reasoningOptions.defaultEffort;
  }
  const isReasoning = entry.isReasoning === true;
  const rawMax = Number(body.max_output_tokens ?? body.max_tokens ?? 0);
  const maxOutputTokens =
    CFG.maxOutputTokens ??
    (Number.isFinite(rawMax) && rawMax > 0 ? Math.floor(rawMax) : entry.maxTokens ?? core.DEFAULT_MAX_OUTPUT_TOKENS);
  const input = {
    model: entry.id,
    messages,
    tools,
    isReasoning,
    sessionId,
    maxOutputTokens
  };
  if (isReasoning && effort) input.reasoningEffort = effort;
  if (entry.statelessReasoningSummary === true) input.statelessReasoningSummary = true;
  if (entry.responsesReasoningText === true) input.responsesReasoningText = true;
  if (typeof body.temperature === 'number') input.temperature = body.temperature;
  if (Array.isArray(body.stop) && body.stop.length > 0) input.stop = body.stop.map(String);
  if (entry.modelParams) input.modelParams = entry.modelParams;
  return input;
}

// ---------- Responses 流式输出 ----------

function randomId(prefix) {
  return prefix + '_' + crypto.randomBytes(12).toString('hex');
}

class ResponsesEmitter {
  constructor(res, { model, responseId, statelessReasoning }) {
    this.res = res;
    this.model = model;
    this.responseId = responseId;
    this.statelessReasoning = statelessReasoning === true;
    this.seq = 0;
    this.output = [];
    this.open = new Map();
    this.pendingTools = new Map();
    this.deferred = [];
    this.currentKey = null;
    this.usage = { input_tokens: 0, output_tokens: 0, total_tokens: 0 };
  }

  write(event, data) {
    if (this.res.writableEnded) return;
    const payload = { type: event, sequence_number: this.seq++, ...data };
    this.res.write('event: ' + event + '\ndata: ' + JSON.stringify(payload) + '\n\n');
  }

  skeleton(status) {
    return {
      id: this.responseId,
      object: 'response',
      created_at: Math.floor(Date.now() / 1000),
      status,
      model: this.model,
      output: [],
      parallel_tool_calls: true,
      tool_choice: 'auto',
      tools: [],
      instructions: null,
      metadata: {},
      error: null,
      incomplete_details: null,
      usage: null
    };
  }

  start() {
    this.write('response.created', { response: this.skeleton('in_progress') });
    this.write('response.in_progress', { response: this.skeleton('in_progress') });
  }

  openItem(key, item) {
    if (!item.id) item.id = randomId(item.type === 'message' ? 'msg' : item.type === 'reasoning' ? 'rs' : 'fc');
    const outputIndex = this.output.length;
    this.output.push(item);
    const state = { item, outputIndex, text: '', args: '' };
    this.open.set(key, state);
    this.write('response.output_item.added', { output_index: outputIndex, item: { ...item } });
    return state;
  }

  ensureMessage() {
    if (this.currentKey === 'message' && this.open.has('message')) return this.open.get('message');
    this.closeAll();
    const st = this.openItem('message', { type: 'message', status: 'in_progress', role: 'assistant', content: [] });
    this.write('response.content_part.added', {
      item_id: st.item.id,
      output_index: st.outputIndex,
      content_index: 0,
      part: { type: 'output_text', text: '', annotations: [] }
    });
    this.currentKey = 'message';
    return st;
  }

  ensureReasoning() {
    if (this.currentKey === 'reasoning' && this.open.has('reasoning')) return this.open.get('reasoning');
    this.closeAll();
    const st = this.openItem('reasoning', { type: 'reasoning', status: 'in_progress', summary: [] });
    this.write('response.reasoning_summary_part.added', {
      item_id: st.item.id,
      output_index: st.outputIndex,
      summary_index: 0,
      part: { type: 'summary_text', text: '' }
    });
    this.currentKey = 'reasoning';
    return st;
  }

  toolDelta(ev) {
    const slot = Number.isInteger(ev.slotIndex) ? ev.slotIndex : 0;
    let p = this.pendingTools.get(slot);
    if (!p) {
      p = { id: undefined, name: undefined, args: '', opened: false };
      this.pendingTools.set(slot, p);
    }
    if (ev.id) p.id = ev.id;
    if (ev.name) p.name = ev.name;
    if (typeof ev.argumentsDelta === 'string') p.args += ev.argumentsDelta;
    if (p.opened || p.name) this.flushTool(slot);
  }

  flushTool(slot) {
    const p = this.pendingTools.get(slot);
    if (!p) return;
    const key = 'tool:' + slot;
    if (!p.opened) {
      this.closeAll();
      this.openItem(key, {
        type: 'function_call',
        status: 'in_progress',
        call_id: p.id ?? 'call_' + crypto.randomBytes(8).toString('hex'),
        name: p.name ?? 'tool',
        arguments: ''
      });
      p.opened = true;
      this.currentKey = key;
    }
    const st = this.open.get(key);
    if (st && p.args !== '') {
      st.args += p.args;
      this.write('response.function_call_arguments.delta', {
        item_id: st.item.id,
        output_index: st.outputIndex,
        delta: p.args
      });
      p.args = '';
    }
  }

  textDelta(text) {
    if (!text) return;
    const st = this.ensureMessage();
    st.text += text;
    this.write('response.output_text.delta', {
      item_id: st.item.id,
      output_index: st.outputIndex,
      content_index: 0,
      delta: text
    });
  }

  reasoningDelta(text) {
    if (!text) return;
    const st = this.ensureReasoning();
    st.text += text;
    this.write('response.reasoning_summary_text.delta', {
      item_id: st.item.id,
      output_index: st.outputIndex,
      summary_index: 0,
      delta: text
    });
  }

  applyReplay(replayState) {
    if (this.statelessReasoning || !replayState) return;
    const payload = replayState.response && typeof replayState.response === 'object' ? replayState.response : replayState;
    const items = Array.isArray(payload?.reasoningItems) ? payload.reasoningItems : [];
    const st = this.open.get('reasoning') ?? this.deferred[this.deferred.length - 1];
    if (!st || items.length === 0) return;
    const first = items[0];
    if (first && typeof first.encrypted_content === 'string' && first.encrypted_content !== '') {
      st.item.encrypted_content = first.encrypted_content;
    }
  }

  closeItem(key) {
    const st = this.open.get(key);
    if (!st) return;
    this.open.delete(key);
    const item = st.item;
    if (item.type === 'message') {
      this.write('response.output_text.done', {
        item_id: item.id,
        output_index: st.outputIndex,
        content_index: 0,
        text: st.text
      });
      this.write('response.content_part.done', {
        item_id: item.id,
        output_index: st.outputIndex,
        content_index: 0,
        part: { type: 'output_text', text: st.text, annotations: [] }
      });
      item.content = [{ type: 'output_text', text: st.text, annotations: [] }];
    } else if (item.type === 'reasoning') {
      this.write('response.reasoning_summary_text.done', {
        item_id: item.id,
        output_index: st.outputIndex,
        summary_index: 0,
        text: st.text
      });
      this.write('response.reasoning_summary_part.done', {
        item_id: item.id,
        output_index: st.outputIndex,
        summary_index: 0,
        part: { type: 'summary_text', text: st.text }
      });
      item.summary = [{ type: 'summary_text', text: st.text }];
      this.deferred.push(st);
      return;
    } else if (item.type === 'function_call') {
      this.write('response.function_call_arguments.done', {
        item_id: item.id,
        output_index: st.outputIndex,
        arguments: st.args
      });
      item.arguments = st.args;
    }
    item.status = 'completed';
    this.write('response.output_item.done', { output_index: st.outputIndex, item: { ...item } });
  }

  closeAll() {
    for (const key of Array.from(this.open.keys())) this.closeItem(key);
    this.currentKey = null;
  }

  emitDeferredDone() {
    for (const st of this.deferred) {
      st.item.status = 'completed';
      this.write('response.output_item.done', { output_index: st.outputIndex, item: { ...st.item } });
    }
    this.deferred = [];
  }

  flushPendingTools() {
    for (const slot of Array.from(this.pendingTools.keys())) {
      const p = this.pendingTools.get(slot);
      if (p && !p.opened) {
        p.name = p.name ?? 'tool';
        this.flushTool(slot);
      }
    }
  }

  setUsage(u) {
    this.usage = {
      input_tokens: u.inputTokens ?? 0,
      output_tokens: u.outputTokens ?? 0,
      total_tokens: u.totalTokens ?? (u.inputTokens ?? 0) + (u.outputTokens ?? 0),
      input_tokens_details: { cached_tokens: u.cacheReadTokens ?? 0 },
      output_tokens_details: { reasoning_tokens: u.reasoningTokens ?? 0 }
    };
  }

  finish(reason, replayState) {
    this.flushPendingTools();
    this.applyReplay(replayState);
    this.closeAll();
    this.emitDeferredDone();
    const response = this.skeleton(reason === 'max-tokens' ? 'incomplete' : 'completed');
    response.output = this.output;
    response.usage = this.usage;
    if (reason === 'max-tokens') {
      response.incomplete_details = { reason: 'max_output_tokens' };
      this.write('response.incomplete', { response });
      return;
    }
    this.write('response.completed', { response });
  }

  fail(message, code) {
    try {
      this.closeAll();
      this.emitDeferredDone();
    } catch {}
    const response = this.skeleton('failed');
    response.output = this.output;
    response.error = { code: code || 'server_error', message };
    this.write('response.failed', { response });
  }
}

// ---------- Chat Completions 输出 ----------

class ChatCollector {
  constructor(model) {
    this.model = model;
    this.content = '';
    this.reasoning = '';
    this.toolCalls = new Map();
    this.finishReason = 'stop';
    this.usage = null;
  }
  textDelta(t) {
    this.content += t;
  }
  reasoningDelta(t) {
    this.reasoning += t;
  }
  toolDelta(ev) {
    const slot = Number.isInteger(ev.slotIndex) ? ev.slotIndex : 0;
    let tc = this.toolCalls.get(slot);
    if (!tc) {
      tc = { id: ev.id ?? 'call_' + crypto.randomBytes(8).toString('hex'), name: ev.name ?? 'tool', arguments: '' };
      this.toolCalls.set(slot, tc);
    }
    if (ev.id) tc.id = ev.id;
    if (ev.name) tc.name = ev.name;
    if (typeof ev.argumentsDelta === 'string') tc.arguments += ev.argumentsDelta;
  }
  setUsage(u) {
    this.usage = {
      prompt_tokens: u.inputTokens ?? 0,
      completion_tokens: u.outputTokens ?? 0,
      total_tokens: u.totalTokens ?? (u.inputTokens ?? 0) + (u.outputTokens ?? 0)
    };
  }
  finish(reason) {
    this.finishReason = reason === 'tool-calls' ? 'tool_calls' : reason === 'max-tokens' ? 'length' : 'stop';
  }
  toJSON(id) {
    const message = { role: 'assistant', content: this.content };
    if (this.reasoning) message.reasoning_content = this.reasoning;
    if (this.toolCalls.size > 0) {
      message.tool_calls = Array.from(this.toolCalls.entries())
        .sort((a, b) => a[0] - b[0])
        .map(([index, tc]) => ({
          index,
          id: tc.id,
          type: 'function',
          function: { name: tc.name, arguments: tc.arguments }
        }));
    }
    return {
      id,
      object: 'chat.completion',
      created: Math.floor(Date.now() / 1000),
      model: this.model,
      choices: [{ index: 0, message, finish_reason: this.finishReason }],
      usage: this.usage ?? { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 }
    };
  }
}

class ChatStreamEmitter extends ChatCollector {
  constructor(res, model, id) {
    super(model);
    this.res = res;
    this.id = id;
    this.created = Math.floor(Date.now() / 1000);
  }
  chunk(delta, finishReason) {
    if (this.res.writableEnded) return;
    const payload = {
      id: this.id,
      object: 'chat.completion.chunk',
      created: this.created,
      model: this.model,
      choices: [{ index: 0, delta, finish_reason: finishReason ?? null }]
    };
    this.res.write('data: ' + JSON.stringify(payload) + '\n\n');
  }
  start() {
    this.chunk({ role: 'assistant', content: '' });
  }
  textDelta(t) {
    super.textDelta(t);
    this.chunk({ content: t });
  }
  reasoningDelta(t) {
    super.reasoningDelta(t);
    this.chunk({ reasoning_content: t });
  }
  toolDelta(ev) {
    super.toolDelta(ev);
    const slot = Number.isInteger(ev.slotIndex) ? ev.slotIndex : 0;
    const tc = this.toolCalls.get(slot);
    const delta = { index: slot, type: 'function', function: { arguments: ev.argumentsDelta ?? '' } };
    if (ev.id) delta.id = ev.id;
    if (ev.name) delta.function.name = ev.name;
    this.chunk({ tool_calls: [delta] });
  }
  finish(reason) {
    super.finish(reason);
    this.chunk({}, this.finishReason);
    if (this.usage) {
      this.res.write(
        'data: ' + JSON.stringify({ id: this.id, object: 'chat.completion.chunk', created: this.created, model: this.model, choices: [], usage: this.usage }) + '\n\n'
      );
    }
    this.res.write('data: [DONE]\n\n');
  }
  fail(message) {
    if (this.res.writableEnded) return;
    this.res.write('data: ' + JSON.stringify({ error: { message, type: 'server_error' } }) + '\n\n');
    this.res.write('data: [DONE]\n\n');
  }
}

// ---------- HTTP ----------

function sendJson(res, status, obj, extraHeaders) {
  if (res.writableEnded) return;
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    ...(extraHeaders || {})
  });
  res.end(body);
}

function sendError(res, status, message, type, code, extraHeaders) {
  sendJson(res, status, { error: { message, type: type || 'invalid_request_error', code: code || null } }, extraHeaders);
}

function readBody(req, maxBytes = 96 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > maxBytes) {
        reject(new HttpError(413, '请求体过大', 'invalid_request_error'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function checkAuth(req) {
  const auth = req.headers['authorization'];
  const token =
    typeof auth === 'string' && auth.toLowerCase().startsWith('bearer ')
      ? auth.slice(7).trim()
      : typeof req.headers['x-api-key'] === 'string'
        ? req.headers['x-api-key'].trim()
        : '';
  if (!token) return false;
  const a = Buffer.from(token);
  const b = Buffer.from(CFG.key);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function mapUpstreamFailure(core, status, text, retryAfterHeader) {
  const parsed = core.parseUpstreamErrorText(text);
  const retryAfterMs = core.parseRetryAfterHeader(retryAfterHeader ?? null);
  const f = core.classifyUpstreamFailure({
    status,
    ...parsed,
    ...(retryAfterMs !== undefined ? { retryAfterMs } : {})
  });
  const httpStatus =
    f.llmCode === 'AUTH'
      ? 401
      : f.llmCode === 'QUOTA'
        ? 402
        : f.llmCode === 'RATE_LIMIT'
          ? 429
          : f.llmCode === 'CONTEXT_WINDOW_EXCEEDED'
            ? 413
            : f.llmCode === 'INVALID_REQUEST' || f.llmCode === 'CONTENT_REFUSED'
              ? 400
              : status >= 400
                ? status
                : 502;
  const type =
    f.llmCode === 'AUTH'
      ? 'authentication_error'
      : f.llmCode === 'RATE_LIMIT'
        ? 'rate_limit_error'
        : f.llmCode === 'QUOTA'
          ? 'insufficient_quota'
          : f.llmCode === 'INVALID_REQUEST' || f.llmCode === 'CONTEXT_WINDOW_EXCEEDED'
            ? 'invalid_request_error'
            : 'server_error';
  const headers = {};
  if (f.retryAfterMs) headers['Retry-After'] = String(Math.ceil(f.retryAfterMs / 1000));
  return { status: httpStatus, type, code: f.llmCode, message: f.message, headers };
}

function errorToHttp(core, err) {
  if (err instanceof HttpError) {
    return { status: err.status, type: err.type, code: err.code, message: err.message, headers: {} };
  }
  if (core.isQwenError && core.isQwenError(err)) {
    const auth = core.isAuthQwenError ? core.isAuthQwenError(err) : false;
    return {
      status: auth ? 401 : err.status && err.status >= 400 ? err.status : 502,
      type: auth ? 'authentication_error' : 'server_error',
      code: err.code,
      message: err.message,
      headers: {}
    };
  }
  return {
    status: 502,
    type: 'server_error',
    code: 'proxy_error',
    message: core.formatErrorChain ? core.formatErrorChain(err, 4) : String(err && err.message ? err.message : err),
    headers: {}
  };
}

async function handleModelRequest(core, req, res, body, mode) {
  const requested = typeof body.model === 'string' ? body.model.trim() : '';
  const rt = getRuntime(core, CFG.site);
  if (!(await rt.hasCredential())) {
    throw new HttpError(401, '千问办公未登录。先运行: node server.mjs login', 'authentication_error', 'not_logged_in');
  }
  await ensureCatalog(core, rt);
  const entry = resolveEntry(rt, requested);
  if (!entry) {
    const available = rt.allModels().map((m) => m.id).join(', ');
    throw new HttpError(404, '模型 ' + (requested || '(空)') + ' 不在千问办公目录里。可用: ' + available, 'invalid_request_error', 'model_not_found');
  }
  const sessionId = pickSessionId(req, body);
  const messages = mode === 'responses' ? parseResponsesMessages(body) : parseChatMessages(body);
  const tools = mode === 'responses' ? parseResponsesTools(body) : parseChatTools(body);
  if (!messages.some((m) => m.role === 'user')) {
    throw new HttpError(400, '请求里没有用户消息', 'invalid_request_error');
  }
  if (!entry.supportsImages) stripImages(messages);
  const protocol = CFG.forceProtocol || entry.format;
  const input = buildDriverInput(core, entry, { messages, tools, body, sessionId });
  const wantStream = body.stream === true || (body.stream === undefined && mode === 'responses');
  const controller = new AbortController();
  res.on('close', () => controller.abort());
  debug('request', { mode, model: entry.id, protocol, stream: wantStream, messages: messages.length, tools: tools.length, sessionId });
  const { response, events, requestId } = await rt.openModelStream({
    protocol,
    input,
    sessionId,
    signal: controller.signal
  });
  debug('upstream', { status: response.status, requestId });
  if (!response.ok) {
    const text = await core
      .readResponseText(response, { timeoutMs: 30000, signal: controller.signal, maxBytes: 64 * 1024 })
      .catch(() => '');
    const mapped = mapUpstreamFailure(core, response.status, text, response.headers.get('retry-after'));
    throw Object.assign(new HttpError(mapped.status, mapped.message, mapped.type, mapped.code), { headers: mapped.headers });
  }
  const responseId = 'resp_' + crypto.randomBytes(12).toString('hex');
  if (mode === 'responses') {
    if (wantStream) {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no'
      });
      const emitter = new ResponsesEmitter(res, {
        model: entry.id,
        responseId,
        statelessReasoning: entry.statelessReasoningSummary === true
      });
      emitter.start();
      try {
        for await (const ev of events) {
          if (ev.kind === 'text-delta') emitter.textDelta(ev.text);
          else if (ev.kind === 'reasoning-delta') emitter.reasoningDelta(ev.text);
          else if (ev.kind === 'tool-call-delta') emitter.toolDelta(ev);
          else if (ev.kind === 'usage') emitter.setUsage(ev.usage);
          else if (ev.kind === 'finish') emitter.finish(ev.reason, ev.replayState);
          else if (ev.kind === 'error') {
            emitter.fail(ev.error?.message ?? '上游流错误', ev.error?.code);
            break;
          }
        }
      } catch (e) {
        if (!controller.signal.aborted) emitter.fail(errorToHttp(core, e).message, 'stream_error');
      }
      if (!res.writableEnded) res.end();
      return;
    }
    const collector = new ResponsesEmitter({ writableEnded: true, write() {} }, {
      model: entry.id,
      responseId,
      statelessReasoning: entry.statelessReasoningSummary === true
    });
    for await (const ev of events) {
      if (ev.kind === 'text-delta') collector.textDelta(ev.text);
      else if (ev.kind === 'reasoning-delta') collector.reasoningDelta(ev.text);
      else if (ev.kind === 'tool-call-delta') collector.toolDelta(ev);
      else if (ev.kind === 'usage') collector.setUsage(ev.usage);
      else if (ev.kind === 'finish') collector.finish(ev.reason, ev.replayState);
      else if (ev.kind === 'error') throw new HttpError(502, ev.error?.message ?? '上游流错误', 'server_error');
    }
    const out = collector.skeleton('completed');
    out.output = collector.output;
    out.usage = collector.usage;
    sendJson(res, 200, out);
    return;
  }
  const chatId = 'chatcmpl_' + crypto.randomBytes(12).toString('hex');
  if (wantStream) {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no'
    });
    const emitter = new ChatStreamEmitter(res, entry.id, chatId);
    emitter.start();
    try {
      for await (const ev of events) {
        if (ev.kind === 'text-delta') emitter.textDelta(ev.text);
        else if (ev.kind === 'reasoning-delta') emitter.reasoningDelta(ev.text);
        else if (ev.kind === 'tool-call-delta') emitter.toolDelta(ev);
        else if (ev.kind === 'usage') emitter.setUsage(ev.usage);
        else if (ev.kind === 'finish') emitter.finish(ev.reason);
        else if (ev.kind === 'error') {
          emitter.fail(ev.error?.message ?? '上游流错误');
          break;
        }
      }
    } catch (e) {
      if (!controller.signal.aborted) emitter.fail(errorToHttp(core, e).message);
    }
    if (!res.writableEnded) res.end();
    return;
  }
  const collector = new ChatCollector(entry.id);
  for await (const ev of events) {
    if (ev.kind === 'text-delta') collector.textDelta(ev.text);
    else if (ev.kind === 'reasoning-delta') collector.reasoningDelta(ev.text);
    else if (ev.kind === 'tool-call-delta') collector.toolDelta(ev);
    else if (ev.kind === 'usage') collector.setUsage(ev.usage);
    else if (ev.kind === 'finish') collector.finish(ev.reason);
    else if (ev.kind === 'error') throw new HttpError(502, ev.error?.message ?? '上游流错误', 'server_error');
  }
  sendJson(res, 200, collector.toJSON(chatId));
}

async function handleModels(core, res) {
  const rt = getRuntime(core, CFG.site);
  if (!(await rt.hasCredential())) {
    throw new HttpError(401, '千问办公未登录。先运行: node server.mjs login', 'authentication_error', 'not_logged_in');
  }
  await ensureCatalog(core, rt);
  const data = rt.allModels().map((m) => ({
    id: m.id,
    object: 'model',
    created: 0,
    owned_by: 'qwenwork',
    display_name: m.shortName ?? m.id,
    context_window: m.contextWindow,
    protocol: m.format,
    supports_images: m.supportsImages === true,
    is_reasoning: m.isReasoning === true
  }));
  sendJson(res, 200, { object: 'list', data });
}

async function handleHealth(core, res) {
  const rt = getRuntime(core, CFG.site);
  let loggedIn = false;
  let models = 0;
  let error = null;
  try {
    loggedIn = await rt.hasCredential();
    if (loggedIn) {
      await ensureCatalog(core, rt);
      models = rt.allModels().length;
    }
  } catch (e) {
    error = String(e && e.message ? e.message : e);
  }
  sendJson(res, 200, { ok: error === null, site: CFG.site, logged_in: loggedIn, models, error });
}

async function handleRequest(core, req, res) {
  const url = new URL(req.url, 'http://localhost');
  const pathname = url.pathname.replace(/\/+$/, '') || '/';
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Headers': 'authorization, content-type, x-api-key, x-session-id',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS'
    });
    res.end();
    return;
  }
  if (pathname === '/health' || pathname === '/v1/health') {
    await handleHealth(core, res);
    return;
  }
  if (!checkAuth(req)) {
    sendError(res, 401, '无效的 API Key（检查 QW_PROXY_KEY 与客户端配置）', 'authentication_error', 'invalid_api_key');
    return;
  }
  if (req.method === 'GET' && (pathname === '/v1/models' || pathname === '/models')) {
    await handleModels(core, res);
    return;
  }
  if (req.method === 'POST' && (pathname === '/v1/responses' || pathname === '/responses')) {
    const raw = await readBody(req);
    let body;
    try {
      body = JSON.parse(raw || '{}');
    } catch {
      throw new HttpError(400, '请求体不是合法 JSON', 'invalid_request_error');
    }
    await handleModelRequest(core, req, res, body, 'responses');
    return;
  }
  if (req.method === 'POST' && (pathname === '/v1/chat/completions' || pathname === '/chat/completions')) {
    const raw = await readBody(req);
    let body;
    try {
      body = JSON.parse(raw || '{}');
    } catch {
      throw new HttpError(400, '请求体不是合法 JSON', 'invalid_request_error');
    }
    await handleModelRequest(core, req, res, body, 'chat');
    return;
  }
  sendError(res, 404, '未知路径 ' + pathname, 'invalid_request_error', 'not_found');
}

// ---------- CLI ----------

function argValue(flag) {
  const i = process.argv.indexOf(flag);
  return i >= 0 && i + 1 < process.argv.length ? process.argv[i + 1] : null;
}

async function main() {
  const cmd = process.argv[2];
  const core = await loadCore();
  const site = argValue('--site') || CFG.site;
  if (cmd === 'login') {
    const rt = getRuntime(core, site);
    const pat = argValue('--pat');
    if (pat) {
      await rt.loginWithPat(pat);
      log('PAT 登录成功');
    } else {
      const result = await rt.loginWithDeviceFlow({
        onUrl: (u) => {
          console.log('\n请在浏览器打开下面的链接完成授权：\n' + u + '\n');
        }
      });
      log('登录成功: ' + (result.credential?.user?.name ?? result.credential?.user?.email ?? '未知用户'));
    }
    const models = await rt.refreshCatalog(true);
    console.log('可用模型 ' + models.length + ' 个：');
    for (const m of models) console.log('  ' + m.id + '  [' + m.format + ']  ctx=' + m.contextWindow);
    return;
  }
  if (cmd === 'status') {
    const rt = getRuntime(core, site);
    if (!(await rt.hasCredential())) {
      console.log('未登录');
      return;
    }
    const status = await rt.buildStatusResponse(true);
    console.log(core.redactSecrets(JSON.stringify(status, null, 2), 100000));
    return;
  }
  if (cmd === 'models') {
    const rt = getRuntime(core, site);
    if (!(await rt.hasCredential())) {
      console.log('未登录');
      return;
    }
    const models = await rt.refreshCatalog(false);
    for (const m of models) {
      console.log(
        m.id.padEnd(40) +
          ' ' + String(m.format).padEnd(26) +
          ' ctx=' + String(m.contextWindow).padEnd(9) +
          (m.supportsImages ? ' VL' : '   ') +
          (m.isReasoning ? ' reasoning' : '')
      );
    }
    return;
  }
  const server = http.createServer((req, res) => {
    handleRequest(core, req, res).catch((err) => {
      const mapped = errorToHttp(core, err);
      log('[error]', req.method, req.url, '->', mapped.status, mapped.message);
      if (res.headersSent) {
        if (!res.writableEnded) {
          res.write('event: response.failed\ndata: ' + JSON.stringify({ type: 'response.failed', error: { code: mapped.code, message: mapped.message } }) + '\n\n');
          res.end();
        }
        return;
      }
      sendError(res, mapped.status, mapped.message, mapped.type, mapped.code, mapped.headers);
    });
  });
  server.keepAliveTimeout = 120000;
  server.headersTimeout = 125000;
  server.requestTimeout = 0;
  server.listen(CFG.port, CFG.host, async () => {
    log('qwenwork-codex-proxy 已启动: http://' + CFG.host + ':' + CFG.port + '/v1');
    log('API Key: ' + CFG.key);
    log('站点: ' + CFG.site + '  默认模型: ' + (CFG.defaultModel || '(按请求)'));
    try {
      const rt = getRuntime(core, CFG.site);
      if (await rt.hasCredential()) {
        await rt.refreshCatalog(false);
        rt.startBackgroundCatalogSync();
        log('已登录，模型 ' + rt.allModels().length + ' 个');
      } else {
        log('未登录：先运行 node server.mjs login');
      }
    } catch (e) {
      log('启动预热失败: ' + (e && e.message ? e.message : e));
    }
  });
}

process.on('unhandledRejection', (e) => log('[unhandledRejection]', e));
process.on('uncaughtException', (e) => log('[uncaughtException]', e));

export {
  ResponsesEmitter,
  ChatStreamEmitter,
  ChatCollector,
  parseResponsesMessages,
  parseResponsesTools,
  parseChatMessages,
  parseChatTools,
  buildDriverInput,
  mapUpstreamFailure,
  loadCore,
  getRuntime,
  CFG
};

const invokedDirectly =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (invokedDirectly) {
  main().catch((e) => {
    console.error(e && e.stack ? e.stack : e);
    process.exit(1);
  });
}