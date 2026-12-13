import { getToken } from './credentials.mjs';

const endpoint = 'https://enso.batashev.com/app/assistant';
const text = maxLength => ({ type: 'string', minLength: 1, maxLength });
const question = text(600);
const rev = { type: 'integer', minimum: 1, description: 'Current workspace revision from enso_profile or enso_documents.' };
const id = { type: 'string', pattern: '^[0-9a-fA-F]{8}-(?:[0-9a-fA-F]{4}-){3}[0-9a-fA-F]{12}$' };
const confirm = ' Requires manage. Show the exact inputs and get explicit operator approval before calling.';
const paid = ' Uses OpenRouter and may incur costs.';

function tool(name, description, properties = {}, manage = false, optional = []) {
  return {
    name, description: description + (manage ? confirm : ''),
    inputSchema: {
      type: 'object', properties, additionalProperties: false,
      required: Object.keys(properties).filter(key => !optional.includes(key))
    },
    annotations: { readOnlyHint: !manage, destructiveHint: manage, openWorldHint: true }
  };
}

export const tools = [
  tool('enso_stats', 'Get aggregate workspace metrics. Start here to verify access. No customer conversations.'),
  tool('enso_signals', 'Get recurring question patterns from up to seven days of messages, without raw conversations.'),
  tool('enso_checks', 'List quality checks with question, expected outcome and available results. Use IDs for enso_run_check.'),
  tool('enso_profile', 'Get the business name, agent settings and revision before proposing profile changes.'),
  tool('enso_documents', 'List knowledge document titles, IDs, sizes and revision. Use an existing ID only to replace that document.'),
  tool('enso_search', 'Find matching knowledge excerpts for a question without running the AI agent.', { question }),
  tool('enso_ask', 'Test the agent on a single question. Returns the decision and available evidence. No customer delivery.' + paid, { question }, true),
  tool('enso_set_profile', 'Replace all agent settings. This clears saved test dialogue history. Returns the update result.',
    { rev, business: text(1500), goal: text(400), tone: text(220), handoff: text(400) }, true),
  tool('enso_save_document', 'Create a knowledge document or replace one by ID. Clears test dialogue history. Indexing can send text to OpenRouter and incur costs. Returns the save result.',
    { rev, title: text(120), content: text(32000), id }, true, ['id']),
  tool('enso_add_check', 'Save an answer test with an expected phrase. May replace the test for the same question. Returns the save result.',
    { rev, question, expected: text(120) }, true),
  tool('enso_run_check', 'Run one test by ID, save its result and return the outcome.' + paid, { rev, id }, true)
];

export function validArguments({ inputSchema: schema }, args) {
  if (!args || typeof args !== 'object' || Array.isArray(args) || !schema.required.every(k => Object.hasOwn(args, k))) return false;
  return Object.entries(args).every(([key, value]) => {
    if (!Object.hasOwn(schema.properties, key)) return false;
    const rule = schema.properties[key];
    if (rule.type === 'integer') return Number.isSafeInteger(value) && value >= rule.minimum;
    if (typeof value !== 'string' || !value.isWellFormed() || !value.trim() ||
        /[\0-\x08\x0b\x0c\x0e-\x1f]|enso_mcp_[\w-]{43}/.test(value)) return false;
    return rule.pattern ? new RegExp(rule.pattern).test(value) : value.length <= rule.maxLength;
  });
}

const result = (text, isError = false) => ({ content: [{ type: 'text', text }], isError });
const error = message => result(message, true);

async function bounded(response) {
  let size = 0;
  const chunks = [];
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > 512 * 1024) throw Error('Response too large');
    chunks.push(chunk);
  }
  const data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
  if (!data?.result || typeof data.result !== 'object' || Array.isArray(data.result) || Object.hasOwn(data, 'error')) {
    throw Error('Unexpected response');
  }
  return JSON.stringify(data.result).replace(/enso_mcp_[\w-]{43}/g, '[redacted]');
}

export async function invoke(name, args, { request = fetch, credentials = getToken, signal } = {}) {
  const spec = tools.find(t => t.name === name);
  if (!spec || !validArguments(spec, args)) return error('Invalid Enso tool or arguments. Check tools/list.');
  let token;
  try { token = credentials(); } catch { return error('Run node enso.mjs setup in a private terminal or check ENSO_MCP_TOKEN.'); }
  const timeout = AbortSignal.timeout(spec.annotations.readOnlyHint ? 20000 : 190000);
  try {
    const response = await request(endpoint, {
      method: 'POST', redirect: 'error', signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ tool: name, arguments: args })
    });
    if (response.redirected) throw Error('Redirect');
    if (response.status === 200) return result(await bounded(response));
    await response.body?.cancel();
    const reason = {
      401: 'Check or rotate the Enso token in a private terminal.',
      403: 'This action is not permitted for this key or plan.',
      404: 'Enso resource unavailable.',
      409: 'Refresh the workspace revision and review changes before requesting approval again.',
      413: 'Input too large.',
      422: 'Check the inputs and workspace limits.',
      429: 'Too many Enso requests. Try again later.'
    }[response.status];
    if (reason) return error(reason);
  } catch {}
  return error('Enso did not confirm the result. Do not retry automatically. Check the workspace first.');
}
