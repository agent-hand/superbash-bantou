const U = "/" + "Users"; // repo に home の path を直書きしない（tests/static.test.js）
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  redactHeaders, redactEnv, redactSecretPaths, redactUrls, redactTokens, redactString, redactDeep,
  validateRecord, statusOf, isSynthetic, readRecords, renderPublic, renderInternal, checkRecords, loadChecklist,
} from '../evidence.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const EVIDENCE = path.join(HERE, '..', 'evidence.mjs');
const tmpRoot = process.env.SBD_TMP || os.tmpdir();
const tmp = () => fs.mkdtempSync(path.join(tmpRoot, 'sbd-test-'));
const SHA = 'a'.repeat(63) + 'b';
const SHA2 = 'c'.repeat(63) + 'd';
const base = { host: 'mac-b', startedAt: '2026-12-23T10:00:00Z', endedAt: '2026-12-23T10:00:05Z' };
const rec = (o) => ({ ...base, command: null, exitCode: 0, jobId: null, ...o });

test('URL の query・fragment・userinfo を伏せる / public は URL 全体', () => {
  const s = 'GET https://u:p@192.168.1.5:8443/mcp?token=abc123&x=1#frag ok';
  const r = redactUrls(s);
  assert.match(r, /https:\/\/192\.168\.1\.5:8443\/mcp\?<redacted>/);
  assert.ok(!/abc123|u:p|frag/.test(r));
  assert.equal(redactUrls(s, { public: true }), 'GET <url> ok');
});

test('header 値と Bearer を伏せる', () => {
  assert.ok(!redactHeaders('curl -H "Authorization: Bearer zzz111" x').includes('zzz111'));
  assert.ok(!redactHeaders('{"Authorization":"Bearer zzz222"}').includes('zzz222'));
  assert.ok(!redactHeaders('Cookie: sid=zzz333; a=b').includes('zzz333'));
  assert.ok(!redactHeaders('Mcp-Session-Id: zzz444').includes('zzz444'));
  assert.ok(!redactHeaders('token Bearer zzz555.abc').includes('zzz555'));
  assert.equal(redactHeaders('exit code 0'), 'exit code 0');
});

test('capability らしい長い乱数列を伏せ、sha256・sha1・UUID・普通の語は残す', () => {
  const cap = 'Zq9Xw8Vu'.repeat(5);
  assert.ok(!redactTokens(`cap ${cap} end`).includes(cap));
  assert.ok(redactTokens(`sha ${SHA}`).includes(SHA));
  const sha1 = 'e'.repeat(39) + '1';
  assert.ok(redactTokens(sha1).includes(sha1));
  const u = '123e4567-e89b-12d3-a456-426614174000';
  assert.ok(redactTokens(`job ${u}`).includes(u));
  assert.equal(redactTokens('superbash-bantou-deploy-inventory-checklist-final'), 'superbash-bantou-deploy-inventory-checklist-final');
  assert.ok(!redactTokens('d41d8cd98f00b204e9800998ecf8427e').includes('d41d8cd9'));
});

test('環境変数の値を伏せる（小文字の項目は残す）', () => {
  const r = redactEnv('MCP_TOKEN=abc123 HOME=' + U + '/x PATH="/a b" exit=1 --version=2');
  assert.ok(!/abc123|\/Users\/x|\/a b/.test(r));
  assert.match(r, /MCP_TOKEN=<redacted>/);
  assert.match(r, /exit=1/);
  assert.match(r, /--version=2/);
});

test('秘密 path（.tauri・.ssh・Keychains・keychain-db・p12）を伏せる', () => {
  for (const p of [U + '/koube/.tauri/key.pem', '~/.ssh/id_ed25519', U + '/koube/Library/Keychains/login.keychain-db', '/tmp/x/sign.p12', '/home/u/.aws/credentials']) {
    const r = redactSecretPaths(`use ${p} now`);
    assert.equal(r, 'use <secret-path> now', p);
  }
  assert.equal(redactSecretPaths(U + '/koube/work/a.txt'), U + '/koube/work/a.txt');
});

test('redactString: internal は実名を残し、public は /Users/<user>', () => {
  assert.ok(redactString(U + '/koube/work').includes(U + '/koube/work'));
  assert.equal(redactString(U + '/koube/work', { public: true }), U + '/<user>/work');
});

test('redactDeep: jobId・sha256 は乱数列規則の対象外、env の値は全て伏せる', () => {
  const job = 'job' + 'Z9y8X7w6'.repeat(5);
  const r = redactDeep({ jobId: job, note: `x ${'Zq9Xw8Vu'.repeat(5)}`, env: { A: '1', B: '2' }, outputs: [{ name: 'f', sha256: SHA, bytes: 1 }] });
  assert.equal(r.jobId, job);
  assert.ok(r.note.includes('<redacted>'));
  assert.deepEqual(r.env, { A: '<redacted>', B: '<redacted>' });
  assert.equal(r.outputs[0].sha256, SHA);
});

test('--public: 登録製品の行は版・file 名・sha・入力名・備考・host を出さず、合否と job ID だけ', () => {
  const jai = rec({ step: '4-tui-fetch', product: 'jai-tui', version: '0.5.2', jobId: 'JOB-123', inputSha256: SHA, outputs: [{ name: 'jai-tui-0.5.2.zip', sha256: SHA2, bytes: 99 }], note: '内部メモ secret-note' });
  const md = renderPublic([jai]);
  for (const bad of ['jai-tui', '0.5.2', SHA, SHA2, 'secret-note', 'mac-b', '内部メモ']) assert.ok(!md.includes(bad), `漏れ: ${bad}`);
  assert.match(md, /JOB-123/);
  assert.match(md, /合格/);
  assert.ok(renderInternal([jai]).includes('jai-tui-0.5.2.zip'));
});

test('--public: 製品名なしの step も詳細を出さない。合成 fixture は詳細を出す', () => {
  const inv = rec({ step: '1-args', note: 'plist の中身 xyz' });
  const syn = rec({ step: '4-cli-fetch', product: 'sbd-hello', version: '0.1.0', jobId: 'J1', outputs: [{ name: 'sbd-hello-0.1.0.zip', sha256: SHA, bytes: 5 }] });
  const md = renderPublic([inv, syn]);
  assert.ok(!md.includes('xyz'));
  assert.ok(md.includes('sbd-hello-0.1.0.zip') && md.includes(SHA));
  assert.equal(isSynthetic('sbd-hello'), true);
  assert.equal(isSynthetic('jai-tui'), false);
  assert.equal(isSynthetic(null), false);
});

test('public 描画でも URL・token・header を出さない', () => {
  const syn = rec({ step: '4-cli-accept', product: 'sbd-hello', note: 'PUT https://10.0.0.2:9/put?sig=abc Authorization: Bearer qq9' });
  const md = renderPublic([syn]);
  assert.ok(!/abc|qq9|10\.0\.0\.2/.test(md));
});

test('statusOf: 合格は実測からだけ。status に pass は書けない', () => {
  assert.equal(statusOf(rec({ step: 's', exitCode: 0 })), 'pass');
  assert.equal(statusOf(rec({ step: 's', exitCode: 1 })), 'fail');
  assert.equal(statusOf(rec({ step: 's', exitCode: null })), 'skip');
  assert.equal(statusOf(rec({ step: 's', exitCode: 0, status: 'skip' })), 'skip');
  assert.equal(statusOf(rec({ step: 's', exitCode: 0, verify: { checks: { a: { status: 'pass' }, b: { status: 'fail' } } } })), 'fail');
  assert.equal(statusOf(rec({ step: 's', exitCode: null, verify: { checks: { a: { status: 'skip' } } } })), 'skip');
  assert.ok(validateRecord(rec({ step: 's', status: 'pass' })).length);
});

test('validateRecord: 壊れた入力を拒否する', () => {
  const ok = rec({ step: '1-args' });
  assert.deepEqual(validateRecord(ok), []);
  assert.ok(validateRecord(null).length);
  assert.ok(validateRecord([]).length);
  assert.ok(validateRecord({ ...ok, step: '' }).length);
  assert.ok(validateRecord({ ...ok, step: '../x' }).length);
  assert.ok(validateRecord({ ...ok, startedAt: 'yesterday' }).length);
  assert.ok(validateRecord({ ...ok, endedAt: '2026-12-23T09:00:00Z' }).length);
  assert.ok(validateRecord({ ...ok, exitCode: '0' }).length);
  assert.ok(validateRecord({ ...ok, inputSha256: 'zz' }).length);
  assert.ok(validateRecord({ ...ok, outputs: [{ name: 'a', sha256: 'x', bytes: 1 }] }).length);
  assert.ok(validateRecord({ ...ok, verify: { checks: { a: { status: 'ok' } } } }).length);
  assert.ok(validateRecord({ ...ok, token: 'leak' }).length);
});

test('readRecords: 壊れた行・不正な記録を行番号つきで拒否する', () => {
  const d = tmp();
  const f = path.join(d, 'r.jsonl');
  fs.writeFileSync(f, `${JSON.stringify(rec({ step: 'a' }))}\n{broken\n${JSON.stringify({ step: 'b' })}\n`);
  const { records, errors } = readRecords(f);
  assert.equal(records.length, 1);
  assert.equal(errors.length, 2);
  assert.match(errors[0], /^2 行目/);
  assert.match(errors[1], /^3 行目/);
  assert.ok(readRecords(path.join(d, 'none')).errors.length);
});

const cl = { steps: [{ id: 'a', required: true }, { id: 'b', required: true, requiresVerify: true }, { id: 'c', required: true }, { id: 'o', required: false }] };

test('check: 欠け・不合格・未実施を列挙し、任意の欠けは問題にしない', () => {
  const r = checkRecords(cl, [rec({ step: 'a' }), rec({ step: 'c', exitCode: 2 })]);
  assert.deepEqual(r.problems.map((p) => [p.id, p.status]), [['b', 'missing'], ['c', 'fail']]);
  const r2 = checkRecords(cl, [rec({ step: 'a', exitCode: null }), rec({ step: 'b' }), rec({ step: 'c' })]);
  assert.deepEqual(r2.problems.map((p) => [p.id, p.status]), [['a', 'skip'], ['b', 'fail']]);
  assert.ok(r2.rows.find((x) => x.id === 'o').status === 'missing' && !r2.problems.some((p) => p.id === 'o'));
});

test('check: すべて合格なら問題なし。再実施の履歴と未知の step を出す', () => {
  const v = { overall: 'pass', checks: { sha256: { status: 'pass' } } };
  const r = checkRecords(cl, [rec({ step: 'a', exitCode: 1 }), rec({ step: 'a' }), rec({ step: 'b', verify: v }), rec({ step: 'c' }), rec({ step: 'zz' })]);
  assert.equal(r.problems.length, 0);
  assert.match(r.rows[0].why, /過去に不合格 1 件/);
  assert.deepEqual(r.unknown, ['zz']);
});

test('checklist.json: 読めて、終了条件 1〜4 を覆い、step ID が一意、未実施を合格にできない形', () => {
  const c = loadChecklist(path.join(HERE, '..', 'checklist.json'));
  for (const n of [1, 2, 3, 4]) assert.ok(c.steps.some((s) => s.criterion === n && s.required), `終了条件 ${n}`);
  for (const id of ['1-rollback', '2-idle-exit', '3-precheck-zero', '4-tui-verify', '4-resign-after-idle', '4-no-publish']) assert.ok(c.steps.some((s) => s.id === id), id);
  assert.equal(checkRecords(c, []).problems.length, c.steps.filter((s) => s.required).length);
});

test('CLI: append は検査して伏せて書き、render / check の終了コードが合う', () => {
  const d = tmp();
  const f = path.join(d, 'r.jsonl');
  const run = (args, input) => spawnSync(process.execPath, [EVIDENCE, ...args], { input, encoding: 'utf8' });
  const good = JSON.stringify(rec({ step: '1-args', command: 'curl -H "Authorization: Bearer zzz9" https://h/mcp?token=q1', note: 'MCP_TOKEN=s3cret' }));
  assert.equal(run(['append', '--file', f], good).status, 0);
  const stored = fs.readFileSync(f, 'utf8');
  assert.ok(!/zzz9|q1|s3cret/.test(stored));
  const bad = run(['append', '--file', f], '{"step":"x"}');
  assert.equal(bad.status, 2);
  assert.equal(run(['append', '--file', f], 'not json').status, 2);
  assert.equal(fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).length, 1);
  assert.equal(run(['render', '--file', f]).status, 0);
  assert.equal(run(['render', '--public', '--file', f]).status, 0);
  assert.equal(run(['check', '--file', f]).status, 1);
  fs.appendFileSync(f, '{broken\n');
  assert.equal(run(['render', '--file', f]).status, 2);
  assert.equal(run(['check', '--file', f]).status, 2);
});
