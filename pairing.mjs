import { createHash, randomBytes } from 'node:crypto';
import { pairFiles } from './credentials.mjs';
import { invoke } from './tools.mjs';

const endpoint = 'https://enso.batashev.com/app/pair';
const code = /^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{2}$/;

async function readCode(response) {
  if (response.redirected || response.status !== 200) throw Error('Not available');
  const parts = [];
  let total = 0;
  for await (const chunk of response.body) {
    total += chunk.length;
    if (total > 1024) throw Error('Unexpected size');
    parts.push(chunk);
  }
  const data = JSON.parse(Buffer.concat(parts).toString('utf8'));
  if (typeof data?.code !== 'string' || !code.test(data.code) || data.expiresIn !== 600) throw Error('Unexpected response');
  return data.code;
}

// The only public value returned by pair is a short-lived code. The operator
// chooses the scope in a signed-in Enso tab. Never request browser credentials.
export async function pairing(action, { env = process.env, home, request = fetch } = {}) {
  const files = pairFiles(home);
  if (action === 'discard-pair') {
    files.discard();
    return 'Pending key removed locally. Revoke any approved grant separately in Enso.';
  }
  if (env.ENSO_MCP_TOKEN !== undefined) throw Error('Environment key takes precedence');
  if (action === 'pair') {
    if (!files.ready()) throw Error('Already configured or pending');
    const token = 'enso_mcp_' + randomBytes(32).toString('base64url');
    const digest = createHash('sha256').update(token).digest('hex');
    const reply = await request(endpoint, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15000),
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ digest })
    });
    const value = await readCode(reply);
    files.stage(token);
    return value;
  }
  if (action !== 'finish') throw Error('Unsupported command');
  const token = files.read();
  const result = await invoke('enso_stats', {}, { credentials: () => token, request });
  if (result.isError || !Number.isSafeInteger(JSON.parse(result.content[0].text)?.rev)) throw Error('Approval required');
  files.promote(token);
  return 'Connected to Enso. enso_stats OK.';
}
