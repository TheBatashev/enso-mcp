import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmdirSync, statSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import { randomBytes } from 'node:crypto';
import { getToken, hiddenInput, saveToken } from './credentials.mjs';
import { protocol, stdio } from './enso.mjs';
import { invoke, tools, validArguments } from './tools.mjs';

const key = () => 'enso_mcp_' + randomBytes(32).toString('base64url');
const token = key();
const credentials = () => token;
const message = (method, params = {}, id = 1) => ({ jsonrpc: '2.0', id, method, params });
const init = message('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '0' } });
const meta = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {} };
const send = (name, args, id) => message('tools/call', { name, arguments: args }, id);

test('legacy handshake, notifications, ping, discovery and unknown calls stay local', async () => {
  let access = 0;
  const handle = protocol({ credentials: () => { access++; throw Error(); } });
  assert.equal((await handle(message('tools/list'))).error.code, -32002);
  assert.equal((await handle(init)).result.protocolVersion, '2025-11-25');
  assert.equal(await handle({ jsonrpc: '2.0', method: 'notifications/initialized' }), undefined);
  assert.deepEqual((await handle(message('ping'))).result, {});
  const list = (await handle(message('tools/list'))).result.tools;
  assert.equal(list.length, 23);
  assert.equal(new Set(list.map(t => t.name)).size, list.length);
  assert.equal((await handle(message('unknown'))).error.code, -32601);
  assert.equal((await handle(send('unknown', {}))).error.code, -32602);
  assert.equal(await handle({ jsonrpc: '2.0', method: 'tools/call', params: { name: 'enso_ask' } }), undefined);
  assert.equal(access, 0);
});

test('modern per-request metadata and version negotiation', async () => {
  const handle = protocol();
  const discover = await handle(message('server/discover', { _meta: meta }));
  assert.deepEqual(discover.result.supportedVersions, ['2026-07-28']);
  assert.equal((await handle(message('tools/list', { _meta: meta }))).result.resultType, 'complete');
  const version = 'io.modelcontextprotocol/protocolVersion';
  assert.equal((await handle(message('tools/list', { _meta: { [version]: '2026-07-28' } }))).error.code, -32602);
  assert.equal((await handle(message('tools/list', { _meta: { [version]: '2099-01-01' } }))).error.code, -32022);
});

test('every tool contract validates locally before one fixed HTTPS POST per allowed call', async () => {
  const id = '01234567-89ab-4def-8123-0123456789ab';
  const valid = {
    enso_access: {}, enso_results: {}, enso_setup: {}, enso_operations: {}, enso_catalog: {},
    enso_set_tasks: { rev: 1, consent: true, features: {
      consult: true, sell: true, objections: true, leads: true, crm: false, calendar: false,
      stock: true, orders: false, handoff: true, followup: false
    } },
    enso_preview_catalog: { rev: 1, rows: [{ sku: 'M', name: 'Mug', price: '17.90', currency: 'USD', quantity: 3 }] },
    enso_apply_catalog: { rev: 1, preview: id, consent: true },
    enso_study: { rev: 1, consent: true }, enso_suggest_checks: { rev: 1, consent: true },
    enso_review_check: { rev: 1, id, consent: true },
    enso_try_sale: { rev: 1, questions: ['Price?', 'Something cheaper?'], consent: true },
    enso_stats: {}, enso_signals: {}, enso_checks: {}, enso_profile: {}, enso_documents: {},
    enso_search: { question: 'Сколько?' }, enso_ask: { question: 'Price?' },
    enso_set_profile: { rev: 1, business: 'B', goal: 'G', tone: 'T', handoff: 'H' },
    enso_save_document: { rev: 1, title: 'A', content: 'X'.repeat(32000) },
    enso_add_check: { rev: 1, question: 'Q', expected: 'X' }, enso_run_check: { rev: 1, id }
  };
  const calls = [];
  const handle = protocol({ credentials, request: async (url, options) => {
    calls.push({ url, options });
    const name = JSON.parse(options.body).tool;
    const turn = { status: 'answer', reply: 'Yes' };
    return Response.json({ result: name === 'enso_ask' ? turn : name === 'enso_try_sale' ? { turns: [turn] } : { ok: true } });
  } });
  await handle(init);
  for (const spec of tools) {
    const args = valid[spec.name];
    assert.ok(validArguments(spec, args));
    assert.ok(!validArguments(spec, { ...args, tenant: 'someone' }));
    if (!spec.annotations.readOnlyHint) assert.match(spec.description, /operator approval/);
    const res = await handle(send(spec.name, args));
    assert.equal(res.result.isError, false);
    const turn = { status: 'answer', reply: 'Yes' };
    assert.deepEqual(JSON.parse(res.result.content[0].text), spec.name === 'enso_ask' ? turn
      : spec.name === 'enso_try_sale' ? { turns: [turn] } : { ok: true });
    const { url, options } = calls.at(-1);
    assert.equal(url, 'https://enso.batashev.com/app/assistant');
    assert.equal(options.redirect, 'error');
    assert.equal(options.method, 'POST');
    assert.ok(options.signal instanceof AbortSignal);
    assert.equal(options.headers.Authorization, 'Bearer ' + token);
    assert.deepEqual(JSON.parse(options.body), { tool: spec.name, arguments: args });
  }
  assert.equal(validArguments(tools.find(t => t.name === 'enso_save_document'), { ...valid.enso_save_document, id }), true);
  for (const [name, params] of [
    ['enso_try_sale', { rev: 1, consent: true, questions: ['x', token] }],
    ['enso_apply_catalog', { rev: 1, consent: false, preview: id }],
    ['enso_set_tasks', { ...valid.enso_set_tasks, features: { ...valid.enso_set_tasks.features, auto: true } }],
    ['enso_catalog', { offset: 500 }], ['enso_study', { rev: 2 }],
    ...[{ price: 17 }, { price: '1e2' }, { quantity: -1 }, { description: token }, { url: 'https://example.org' }]
      .map(change => ['enso_preview_catalog', { rev: 1, rows: [{ ...valid.enso_preview_catalog.rows[0], ...change }] }]),
    ['enso_search', { question: 'Q'.repeat(601) }], ['enso_search', { question: token }],
    ['enso_save_document', { ...valid.enso_save_document, rev: 0 }],
    ['enso_run_check', { rev: 1, id: 'no' }], ['enso_stats', { url: 'ignored' }],
    ['enso_ask', null], ['enso_ask', {}], ['enso_profile', []]
  ]) assert.equal((await handle(send(name, params))).result.isError, true);
  assert.equal(calls.length, tools.length);
});

test('unconfirmed responses are MCP tool errors even on HTTP 200 and do not expose a plausible draft', async () => {
  for (const value of [{ status: 'unverified', reply: '1499' }, { status: 'unavailable' }, {}, null, { status: 'answer' }]) {
    for (const name of ['enso_ask', 'enso_try_sale']) {
      const result = name === 'enso_ask' ? value : { turns: [{ status: 'answer', reply: '1499' }, value] };
      const args = name === 'enso_ask' ? { question: 'Price?' } : { questions: ['Price?', 'Anything else?'], rev: 1, consent: true };
      const r = await invoke(name, args, { request: async () => Response.json({ result }), credentials });
      assert.equal(r.isError, true);
      assert(!r.content[0].text.includes('1499'));
    }
  }
});

test('timeouts, redirects, errors, oversized and malformed successes stay private with no retries', async () => {
  for (const reply of [
    () => { throw Error(token); },
    () => { throw new DOMException(token, 'TimeoutError'); },
    () => Response.json({ error: token }, { status: 403 }),
    () => Response.redirect('https://example.org/'),
    () => new Response('x'.repeat(524289)), () => new Response('not-json'),
    () => Response.json({ result: [], error: token })
  ]) {
    let calls = 0;
    const res = await invoke('enso_ask', { question: 'Q' }, { credentials, request: async () => { calls++; return reply(); } });
    assert.equal(calls, 1);
    assert.equal(res.isError, true);
    assert.ok(!JSON.stringify(res).includes(token));
  }
  const res = await invoke('enso_stats', {}, { credentials, request: async () => Response.json({ result: { value: token } }) });
  assert.ok(!JSON.stringify(res).includes(token));
});

test('an in-flight tool can be cancelled while ping remains responsive', async () => {
  const handle = protocol({ credentials, request: async (_url, { signal }) => new Promise((_, reject) => {
    signal.addEventListener('abort', reject, { once: true });
  }) });
  await handle(init);
  const pending = handle(send('enso_stats', {}, 'A'));
  assert.deepEqual((await handle(message('ping', {}, 'B'))).result, {});
  await handle({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 'A' } });
  assert.equal(await pending, undefined);
});

test('stdio recovers from oversized, broken, and split UTF-8 frames; stdout carries only JSON-RPC', async () => {
  const frames = [init, { jsonrpc: '2.0', method: 'notifications/initialized' }, send('enso_search', { question: 'Вопрос' }, 2)];
  const data = Buffer.from('x'.repeat(262145) + '\n{\n' + frames.map(f => JSON.stringify(f)).join('\r\n') + '\n');
  const split = data.indexOf('Вопрос') + 1;
  const output = new PassThrough();
  let seen = '';
  output.on('data', chunk => { seen += chunk; });
  await stdio(Readable.from([data.subarray(0, split), data.subarray(split)]), output, {
    credentials, request: async (_url, options) => Response.json({ result: JSON.parse(options.body).arguments })
  });
  const rows = seen.trim().split('\n').map(line => JSON.parse(line));
  assert.equal(rows.length, 4);
  assert.equal(rows.filter(r => r.error?.code === -32700).length, 2);
  assert.equal(JSON.parse(rows.find(r => r.id === 2).result.content[0].text).question, 'Вопрос');
  assert.ok(!seen.includes(token));
});

test('hidden input restores terminal on success or cancellation without echo', async () => {
  await assert.rejects(hiddenInput(new PassThrough(), new PassThrough()));
  for (const cancel of [false, true]) {
    const input = new PassThrough(), output = new PassThrough();
    let seen = '';
    input.isTTY = output.isTTY = true;
    input.setRawMode = value => { input.isRaw = value; };
    output.on('data', chunk => { seen += chunk; });
    const entered = hiddenInput(input, output);
    assert.equal(input.isRaw, true);
    input.end(token + (cancel ? '\u0003' : '\r'));
    if (cancel) await assert.rejects(entered);
    else assert.equal(await entered, token);
    assert.equal(input.isRaw, false);
    assert.ok(!seen.includes(token));
  }
});

test('atomic local token setup, replacement, environment precedence, no insecure fallback', t => {
  const home = mkdtempSync(join(tmpdir(), 'enso-mcp-test-'));
  const folder = join(home, '.enso'), file = join(folder, 'mcp-token');
  t.after(() => {
    try { unlinkSync(file); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    rmdirSync(folder);
    rmdirSync(home);
  });
  assert.throws(() => saveToken('bad', home));
  saveToken(token, home);
  assert.equal(getToken({}, home), token);
  const replacement = key();
  saveToken(replacement, home);
  assert.equal(getToken({}, home), replacement);
  assert.equal(getToken({ ENSO_MCP_TOKEN: token }, home), token);
  assert.throws(() => getToken({ ENSO_MCP_TOKEN: 'bad' }, home));
  if (process.platform !== 'win32') {
    assert.equal(statSync(file).mode & 0o777, 0o600);
    chmodSync(file, 0o644);
    assert.throws(() => getToken({}, home));
  }
});
