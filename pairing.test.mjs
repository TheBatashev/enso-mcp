import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, readdirSync, rmdirSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pairing } from './pairing.mjs';
import { pairFiles, getToken, saveToken } from './credentials.mjs';

function local(t) {
  const home = mkdtempSync(join(tmpdir(), 'enso-approval-'));
  const folder = join(home, '.enso');
  t.after(() => {
    try {
      for (const name of readdirSync(folder)) {
        assert(['mcp-token', 'mcp-pending'].includes(name));
        unlinkSync(join(folder, name));
      }
      rmdirSync(folder);
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
    rmdirSync(home);
  });
  return { home, env: {} };
}
const code = 'ZC4N-QWX5-H7';
const hash = t => createHash('sha256').update(t).digest('hex');
const challenge = () => Response.json({ code, expiresIn: 600 });

test('client stages a private key, sends only a digest and activates only after the owner approves', async t => {
  const options = local(t);
  let digest, confirmed = false;
  options.request = async (url, config) => {
    assert.equal(config.redirect, 'error');
    const body = JSON.parse(config.body);
    if (url.endsWith('/pair')) {
      assert.equal(url, 'https://enso.batashev.com/app/pair');
      assert.equal(config.headers.Authorization, undefined);
      assert.deepEqual(Object.keys(body), ['digest']);
      digest = body.digest;
      return challenge();
    }
    assert.equal(url, 'https://enso.batashev.com/app/assistant');
    assert.deepEqual(body, { tool: 'enso_stats', arguments: {} });
    assert.equal(hash(config.headers.Authorization.slice(7)), digest);
    return confirmed ? Response.json({ result: { rev: 2, incoming: 12345 } }) : new Response(null, { status: 401 });
  };
  assert.equal(await pairing('pair', options), code);
  assert.throws(() => getToken({}, options.home));
  await assert.rejects(pairing('finish', options));
  await assert.rejects(pairing('pair', options));
  confirmed = true;
  const message = await pairing('finish', options);
  assert(!message.includes('enso_mcp_') && !message.includes('12345'));
  assert.equal(hash(getToken({}, options.home)), digest);
  assert.throws(() => pairFiles(options.home).read());
  await assert.rejects(pairing('pair', options));
  await assert.rejects(pairing('finish', options));
});

test('never replaces a configured key, follows a redirect or stages attacker-controlled response text', async t => {
  const o = local(t);
  const active = 'enso_mcp_' + randomBytes(32).toString('base64url');
  for (const data of [{ code: active, expiresIn: 600 }, { code: 'click.example' }, { code, expiresIn: 3600 }]) {
    await assert.rejects(pairing('pair', { ...o, request: async () => Response.json(data) }));
  }
  await assert.rejects(pairing('pair', { ...o, request: async () => ({ redirected: true, status: 200 }) }));
  await assert.rejects(pairing('pair', { ...o, env: { ENSO_MCP_TOKEN: active }, request: challenge }));
  await pairing('pair', { ...o, request: challenge });
  saveToken(active, o.home);
  await assert.rejects(pairing('finish', { ...o, request: async () => Response.json({ result: { rev: 3 } }) }));
  assert.equal(getToken({}, o.home), active);
  await pairing('discard-pair', o);
  assert.equal(getToken({}, o.home), active);
  assert.throws(() => pairFiles(o.home).read());
});
