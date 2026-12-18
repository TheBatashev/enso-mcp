import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { closeSync, fstatSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const valid = value => typeof value === 'string' && /^enso_mcp_[A-Za-z0-9_-]{43}$/.test(value);
const windows = process.platform === 'win32';

function checkEntry(path, directory) {
  const entry = lstatSync(path);
  if (!(directory ? entry.isDirectory() : entry.isFile() && entry.size <= 128 && entry.nlink === 1)) {
    throw Error('Invalid token path');
  }
  if (!windows && (entry.uid !== process.getuid() || (entry.mode & (directory ? 0o022 : 0o077)))) {
    throw Error('Unsafe permissions');
  }
}

export function getToken(env = process.env, home = homedir()) {
  if (env.ENSO_MCP_TOKEN !== undefined) {
    if (!valid(env.ENSO_MCP_TOKEN)) throw Error('Invalid environment token');
    return env.ENSO_MCP_TOKEN;
  }
  return readLocal(home, 'mcp-token');
}

function readLocal(home, name) {
  const folder = join(home, '.enso');
  const file = join(folder, name);
  checkEntry(folder, true);
  checkEntry(file, false);
  const token = readFileSync(file, 'utf8').trim();
  if (!valid(token)) throw Error('Invalid stored token');
  return token;
}

function restrictWindowsAccess(path) {
  const run = (tool, args) => execFileSync(join(process.env.SystemRoot, 'System32', tool), args, {
    windowsHide: true, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 5000
  });
  const sid = run('whoami.exe', ['/user', '/fo', 'csv', '/nh']).match(/"(S-1-[0-9-]+)"\s*$/)?.[1];
  if (!sid) throw Error('Cannot determine user');
  // The new file is still empty. Restrict access before writing the secret.
  run('icacls.exe', [path, '/inheritance:r', '/grant:r', '*' + sid + ':F']);
}

export function saveToken(token, home = homedir()) {
  writeLocal(token, home, 'mcp-token', true);
}

function writeLocal(token, home, name, replace) {
  if (!valid(token)) throw Error('Invalid token');
  const folder = join(home, '.enso');
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  checkEntry(folder, true);
  const target = join(folder, name);
  try { checkEntry(target, false); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  const temp = join(folder, '.' + randomUUID());
  const fd = openSync(temp, 'wx', 0o600);
  try {
    try {
      if (!fstatSync(fd).isFile()) throw Error('Invalid file');
      if (windows) restrictWindowsAccess(temp);
      writeFileSync(fd, token + '\n', 'utf8');
    } finally { closeSync(fd); }
    if (replace) renameSync(temp, target);
    else {
      linkSync(temp, target); // Atomic create-only, including under competing clients.
      unlinkSync(temp);
    }
  } catch (e) {
    try { unlinkSync(temp); } catch {}
    throw e;
  }
}

function vacant(home, name) {
  try { readLocal(home, name); }
  catch (e) { if (e.code === 'ENOENT') return true; throw e; }
  return false;
}

export function pairFiles(home = homedir()) {
  const pending = 'mcp-pending';
  const active = 'mcp-token';
  return {
    ready: () => vacant(home, active) && vacant(home, pending),
    stage: token => {
      if (!vacant(home, active)) throw Error('Already configured');
      writeLocal(token, home, pending, false);
    },
    read: () => readLocal(home, pending),
    promote: token => {
      if (readLocal(home, pending) !== token) throw Error('Pending key changed');
      writeLocal(token, home, active, false);
      if (readLocal(home, pending) === token) unlinkSync(join(home, '.enso', pending));
    },
    discard: () => {
      readLocal(home, pending);
      unlinkSync(join(home, '.enso', pending));
    }
  };
}

export async function hiddenInput(input = process.stdin, output = process.stderr) {
  if (!input.isTTY || !output.isTTY || !input.setRawMode) throw Error('TTY required');
  const wasRaw = !!input.isRaw;
  input.setRawMode(true);
  try {
    output.write('Enso MCP token (hidden, Enter to save, Ctrl+C to cancel): ');
    let value = '';
    for await (const chunk of input.iterator({ destroyOnReturn: false })) {
      for (const c of chunk.toString('utf8')) {
        if (c === '\r' || c === '\n') return value.trim();
        if (c === '\u0003' || c === '\u0004') throw Error('Cancelled');
        if (c === '\b' || c === '\u007f') value = value.slice(0, -1);
        else if (value.length < 128) value += c;
        else throw Error('Input too long');
      }
    }
    throw Error('Cancelled');
  } finally {
    input.setRawMode(wasRaw);
    input.pause();
    output.write('\n');
  }
}
