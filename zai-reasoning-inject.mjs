// OpenCodex plugin: synthetic reasoning for configured Responses requests.
//
// User messages may carry <reasoning>TEXT</reasoning>. Every such block is removed from every
// user message before the request leaves the proxy, and re-injected on every request that
// replays the message. Blocks of first-turn user messages (those before the first assistant
// message or model output item in input) become one reasoning item followed by user messages
// "<turn_interrupted/>" and "Continue", placed at the end of the first turn. A user message in a
// later turn gets its blocks as a reasoning item inserted just before it. This supplies context;
// it does not guarantee continuation of that text.
//
// Upstream hooks can only change URL and headers, so configured Responses sends are routed through a
// loopback relay in this process that rewrites the JSON body and forwards it over TLS. Create
// $OPENCODEX_HOME/zai-reasoning-inject.disabled to bypass the relay without a restart.
import {existsSync, readFileSync} from 'node:fs';
import {join} from 'node:path';
import {randomBytes} from 'node:crypto';


const PATH = '/api/v1/responses';
const ZAI = 'https://api.z.ai' + PATH;
const MAX = 64 * 1024 * 1024;
// Some clients escape the tags as Markdown (\<reasoning>...\</reasoning>); the backslashes go too.
const TAG = /\\?<reasoning>([\s\S]*?)\\?<\/reasoning>/g;
const HOP = ['connection', 'transfer-encoding', 'keep-alive', 'upgrade', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer'];

function forwardHeaders(source) {
  const headers = new Headers(source);
  for (const name of (headers.get('connection') ?? '').split(',')) {
    if (name.trim()) headers.delete(name.trim());
  }
  for (const name of HOP) headers.delete(name);
  return headers;
}
// Optional capture-relay contract: an active relay applies these byte transforms itself.
// No capture plugin is required or included.
export const TRANSFORMS = Symbol.for('opencodex.zai.requestTransforms');
export const CAPTURE_ACTIVE = Symbol.for('opencodex.zai.captureActive');

const userText = text => ({type: 'message', role: 'user', content: [{type: 'input_text', text}]});
const reasoningItem = blocks => ({type: 'reasoning', summary: [], content: [{type: 'reasoning_text', text: blocks.join('\n\n')}], encrypted_content: null});
const isUser = item => item && typeof item === 'object' && item.role === 'user';

/** Returns { content, blocks } with tags removed, or null when the content has no tag. */
function stripContent(content) {
  const blocks = [];
  const strip = text => text.replace(TAG, (_, inner) => { blocks.push(inner); return ''; });
  if (typeof content === 'string') {
    const text = strip(content);
    return blocks.length ? {content: text, empty: text.trim() === '', blocks} : null;
  }
  if (!Array.isArray(content)) return null;
  const parts = [];
  for (const part of content) {
    if (part && typeof part.text === 'string' && (part.type === 'input_text' || part.type === 'text')) {
      const before = blocks.length;
      const text = strip(part.text);
      // A part that held only the tag would reach Z.AI as an empty text part; drop it.
      if (blocks.length > before && text.trim() === '') continue;
      parts.push(text === part.text ? part : {...part, text});
    } else parts.push(part);
  }
  return blocks.length ? {content: parts, empty: parts.length === 0, blocks} : null;
}

/** Pure transform of a parsed Responses body. Returns a new body, or null when unchanged. */
export function transformResponsesBody(body) {
  if (!body || typeof body !== 'object' || !Array.isArray(body.input)) return null;
  const input = body.input;
  const isModelTurn = item => item && typeof item === 'object'
    && (item.role === 'assistant' || (item.type !== undefined && item.type !== 'message'));
  // Everything before the first model item is the first turn. Clients replay the tagged prompt on
  // every request, so the same items must be rebuilt at the same place each time.
  let firstModel = input.findIndex(isModelTurn);
  if (firstModel < 0) firstModel = input.length;
  let changed = false;
  const firstTurn = [];
  const next = [];
  // Z.AI drops reasoning that follows the last user message. Placed before a user message it is
  // kept as a finished assistant turn, so frame it as an interrupted turn the user resumes.
  const closeFirstTurn = () => {
    if (firstTurn.length) next.push(reasoningItem(firstTurn), userText('<turn_interrupted/>'), userText('Continue'));
  };
  input.forEach((item, i) => {
    if (i === firstModel) closeFirstTurn();
    const stripped = isUser(item) ? stripContent(item.content) : null;
    if (!stripped) { next.push(item); return; }
    changed = true;
    const blocks = stripped.blocks.map(text => text.trim()).filter(Boolean);
    if (i < firstModel) firstTurn.push(...blocks);
    // Later-turn message: the reasoning goes just before it, where Z.AI keeps it as part of the
    // preceding assistant turn.
    else if (blocks.length) next.push(reasoningItem(blocks));
    if (!stripped.empty) next.push({...item, content: stripped.content});
  });
  if (!changed) return null;
  if (firstModel === input.length) closeFirstTurn();
  return {...body, input: next};
}

/** Byte-level transform registered for relays. Unparseable or unchanged bodies pass through. */
export function transformBytes(bytes, path) {
  return path === PATH ? rewriteBytes(bytes) : bytes;
}

function rewriteBytes(bytes) {
  if (!bytes?.length) return bytes;
  try {
    const out = transformResponsesBody(JSON.parse(new TextDecoder().decode(bytes)));
    return out ? new TextEncoder().encode(JSON.stringify(out)) : bytes;
  } catch { return bytes; }
}

// Bind each random relay path to one configured destination. Never accept
// an upstream host from the loopback request, even for identical API paths.
function loadRoutes(configDir) {
  const file = join(configDir, 'zai-reasoning-inject.json');
  let settings;
  try {
    settings = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw new Error('Cannot read or parse zai-reasoning-inject.json');
    settings = {[ZAI]: true};
  }
  if (!settings || typeof settings !== 'object' || Array.isArray(settings))
    throw new Error('Expected an endpoint map in zai-reasoning-inject.json');
  const byEndpoint = new Map();
  const byPath = new Map();
  for (const [endpoint, enabled] of Object.entries(settings)) {
    let url;
    try { url = new URL(endpoint); } catch {}
    if (typeof enabled !== 'boolean' || url?.protocol !== 'https:'
        || endpoint !== url.origin + url.pathname || !url.pathname.endsWith('/responses'))
      throw new Error('Expected canonical HTTPS /responses URLs and boolean values in zai-reasoning-inject.json');
    if (!enabled) continue;
    const path = '/' + randomBytes(32).toString('hex') + url.pathname;
    byEndpoint.set(endpoint, path);
    byPath.set(path, endpoint);
  }
  return {byEndpoint, byPath};
}

export function install(ctx, net = {fetch}) {
  const {byEndpoint, byPath} = loadRoutes(ctx.configDir);
  const disabledFile = join(ctx.configDir, 'zai-reasoning-inject.disabled');
  const transform = (bytes, path) => !byEndpoint.has(ZAI) || existsSync(disabledFile) ? bytes : transformBytes(bytes, path);
  const transforms = globalThis[TRANSFORMS] ??= new Map();
  transforms.set('zai-reasoning-inject', transform);
  const server = Bun.serve({hostname: '127.0.0.1', port: 0, idleTimeout: 0, maxRequestBodySize: MAX,
    async fetch(req) {
      const url = new URL(req.url);
      const endpoint = byPath.get(url.pathname);
      if (!endpoint || req.method !== 'POST') return new Response(null, {status: 403});
      // Enforce the limit while reading, including chunked requests.
      let body;
      try {
        const chunks = [];
        let size = 0;
        const reader = req.body?.getReader();
        if (reader) {
          for (;;) {
            const {done, value} = await reader.read();
            if (done) break;
            size += value.byteLength;
            if (size > MAX) {
              await reader.cancel();
              return new Response(null, {status: 413});
            }
            chunks.push(value);
          }
        }
        body = new Uint8Array(size);
        let offset = 0;
        for (const chunk of chunks) { body.set(chunk, offset); offset += chunk.byteLength; }
      } catch { return new Response(null, {status: 400}); }
      const headers = forwardHeaders(req.headers);
      headers.delete('host');
      headers.delete('content-length');
      headers.set('accept-encoding', 'identity');
      if (!req.headers.get('content-encoding') && !existsSync(disabledFile)) body = rewriteBytes(body);
      if (body.byteLength > MAX) return new Response(null, {status: 413});
      try {
        const res = await net.fetch(endpoint + url.search, {method: 'POST', headers, body, redirect: 'manual', signal: req.signal, decompress: false});
        return new Response(res.body, {status: res.status, statusText: res.statusText, headers: forwardHeaders(res.headers)});
      } catch { return new Response(null, {status: 502}); }
    }});
  const unregister = ctx.registerUpstreamRewriter(t => {
    if (t.transport !== 'http') return;
    const u = new URL(t.url);
    if (u.protocol !== 'https:' || u.username || u.password || u.hash) return;
    const endpoint = u.origin + u.pathname;
    const path = byEndpoint.get(endpoint);
    if (!path || existsSync(disabledFile)) return;
    if (endpoint === ZAI && globalThis[CAPTURE_ACTIVE]?.()) return;
    t.url = 'http://127.0.0.1:' + server.port + path + u.search;
  });
  ctx.onShutdown(() => {
    unregister?.();
    if (transforms.get('zai-reasoning-inject') === transform) transforms.delete('zai-reasoning-inject');
    server.stop(true);
  });
  return {port: server.port};
}

export default {name: 'zai-reasoning-inject', setup(ctx) { install(ctx); }};
