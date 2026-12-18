import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { tools, invoke } from './tools.mjs';

test('the sales onboarding skill references registered tools and cannot send to buyers', () => {
  const guide = readFileSync(new URL('./skills/enso/SKILL.md', import.meta.url), 'utf8');
  const names = new Set(tools.map(t => t.name));
  const steps = new Set(guide.match(/\benso_[a-z_]+\b/g));
  for (const name of steps) assert(names.has(name), name);
  for (const name of ['enso_access', 'enso_setup', 'enso_set_tasks', 'enso_preview_catalog', 'enso_apply_catalog', 'enso_try_sale']) {
    assert(steps.has(name), name);
  }
  for (const name of ['enso_respond', 'enso_replymode', 'enso_connect']) assert(!names.has(name));
});

test('a rehearsal rejects unapproved or expanded questions before credentials or network access', async () => {
  let reads = 0;
  const opts = { credentials: () => { reads++; throw Error(); } };
  const args = { rev: 3, consent: true, questions: ['Что есть до 2000 рублей?'] };
  for (const patch of [{ consent: false }, { questions: [] }, { questions: Array(4).fill('Ещё?') }, { send: true }]) {
    const result = await invoke('enso_try_sale', { ...args, ...patch }, opts);
    assert.equal(result.isError, true);
  }
  assert.equal(reads, 0);
});
