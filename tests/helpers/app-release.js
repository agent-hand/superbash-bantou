'use strict';
// upload/release 用。実在の identity・repo・codesign・gh を使わない。
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { MAIN, cleanEnv, FAKE } = require('./env');

function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

// store の zip32。拒否ケースでは name/mode/method/flags を意図的に変える。
function zipBytes(entries = [{ name: 'Fake.app/Contents/MacOS/main', data: Buffer.from('feedfacf00000000', 'hex'), mode: 0o100755 }]) {
  const local = [], central = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name);
    const data = Buffer.from(entry.data || '');
    const flags = entry.flags || 0;
    const method = entry.method || 0;
    const crc = crc32(data);
    const h = Buffer.alloc(30);
    h.writeUInt32LE(0x04034b50, 0); h.writeUInt16LE(20, 4);
    h.writeUInt16LE(flags, 6); h.writeUInt16LE(method, 8);
    h.writeUInt32LE(crc, 14); h.writeUInt32LE(data.length, 18); h.writeUInt32LE(data.length, 22);
    h.writeUInt16LE(name.length, 26);
    const c = Buffer.alloc(46);
    c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(0x0314, 4); c.writeUInt16LE(20, 6);
    c.writeUInt16LE(flags, 8); c.writeUInt16LE(method, 10);
    c.writeUInt32LE(crc, 16); c.writeUInt32LE(data.length, 20); c.writeUInt32LE(data.length, 24);
    c.writeUInt16LE(name.length, 28);
    const mode = entry.mode === undefined ? (entry.name.endsWith('/') ? 0o040755 : 0o100644) : entry.mode;
    c.writeUInt32LE((mode * 65536) >>> 0, 38); c.writeUInt32LE(offset, 42);
    local.push(h, name, data); central.push(c, name);
    offset += h.length + name.length + data.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, directory, end]);
}

function startCli(args, { env, cwd } = {}) {
  const child = spawn(process.execPath, [MAIN, ...args], { env, cwd, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '', stderr = '';
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  const done = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (status, signal) => {
      let json = null;
      try { json = JSON.parse(stdout); } catch {}
      resolve({ status, signal, stdout, stderr, json });
    });
  });
  async function announced() {
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      const url = stderr.match(/^macbuild: upload: (.+)$/m);
      const key = stderr.match(/^macbuild: upload-key: (.+)$/m);
      if (url && key) return { url: url[1], key: key[1] };
      if (child.exitCode !== null || child.signalCode !== null) throw new Error('upload exited before announcement: ' + stderr);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error('upload announcement timeout');
  }
  return { child, done, announced, output: () => ({ stdout, stderr }) };
}

const FAKE_COMMAND = `#!/usr/bin/env node
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const name = path.basename(process.argv[1]);
const args = process.argv.slice(2);
const env = process.env;
fs.appendFileSync(env.FAKE_COMMANDS, JSON.stringify({ name, args, keys: Object.keys(env) }) + '\\n');
if (name === 'gh') {
  if (env.FAKE_GH_FAIL) { console.error('fake gh failed ' + (env.GH_TOKEN || '')); process.exit(1); }
  if (!env.FAKE_GH_NO_URL) console.log('https://release.example.invalid/from-gh');
  process.exit(0);
}
const target = args[args.length - 1];
const state = fs.existsSync(env.FAKE_SIGN_STATE) ? JSON.parse(fs.readFileSync(env.FAKE_SIGN_STATE, 'utf8')) : {};
if (args.includes('--sign')) {
  if (env.FAKE_SIGN_FAIL) { console.error('failed identity ' + args[args.indexOf('--sign') + 1]); process.exit(1); }
  state[target] = args[args.indexOf('--sign') + 1];
  fs.writeFileSync(env.FAKE_SIGN_STATE, JSON.stringify(state));
} else if (args.includes('-dv')) {
  if (!state[target]) { console.error(target + ': code object is not signed at all'); process.exit(1); }
  console.error('Identifier=com.example.fake');
  if (env.FAKE_WRONG_KIND && target.includes('MacOS')) console.error('Signature=adhoc');
  else if (state[target] === '-') console.error('Signature=adhoc');
  else console.error('Authority=' + state[target] + '\\nTeamIdentifier=FAKE123456');
} else if (args.includes('--verify') && env.FAKE_VERIFY_FAIL) {
  console.error('fake verify failed'); process.exit(1);
}
`;

function fakeEnv(work, extra = {}) {
  const bin = path.join(work, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  for (const name of ['codesign', 'gh']) {
    fs.writeFileSync(path.join(bin, name), FAKE_COMMAND, { mode: 0o755 });
  }
  const env = cleanEnv(work, {
    TMPDIR: work, PATH: [bin, path.dirname(process.execPath)].join(path.delimiter),
    FAKE_COMMANDS: path.join(work, 'commands.jsonl'), FAKE_SIGN_STATE: path.join(work, 'sign-state.json'),
    ...extra,
  });
  for (const key of ['GH_TOKEN', 'GITHUB_TOKEN', 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN']) {
    if (!(key in extra)) delete env[key];
  }
  return env;
}

function records(env) {
  return fs.existsSync(env.FAKE_COMMANDS)
    ? fs.readFileSync(env.FAKE_COMMANDS, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line)) : [];
}

module.exports = { crc32, zipBytes, startCli, fakeEnv, records, FAKE };
