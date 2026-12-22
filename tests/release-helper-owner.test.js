'use strict';
// 管理設定の signing.helper の持ち主の検査（#20）: root の持ち物で、symlink でなく、ほかの user が書けない物だけを受ける。
// keychain には触れない。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { loadConfig, ConfigError } = require('../service/src/config.ts');

const ROOT_BIN = '/usr/bin/true';
const usable = (() => {
  try {
    const st = fs.lstatSync(ROOT_BIN);
    const d = fs.lstatSync(path.dirname(ROOT_BIN));
    return st.isFile() && st.uid === 0 && (st.mode & 0o022) === 0 && d.uid === 0 && (d.mode & 0o022) === 0 && process.geteuid() !== 0;
  } catch {
    return false;
  }
})();

test('loadConfig: signing.helper は root の持ち物だけを受ける', { skip: usable ? false : 'root の持ち物の /usr/bin/true が無いか、root で動いている' }, () => {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'helper-owner-'));
  try {
    const file = path.join(dir, 'config.json');
    const write = (helper) =>
      fs.writeFileSync(file, JSON.stringify({ dataDir: path.join(dir, 'data'), sockets: [{ path: path.join(dir, 's.sock') }], projects: {}, signing: { keychain: '/s/k.keychain-db', secretFile: '/s/secret', helper, home: '/s/home' } }), { mode: 0o600 });
    write(ROOT_BIN);
    assert.equal(loadConfig(file).signing.helper, ROOT_BIN);
    // signing が無い設定は、今までどおり読める。
    fs.writeFileSync(file, JSON.stringify({ dataDir: path.join(dir, 'data'), sockets: [{ path: path.join(dir, 's.sock') }], projects: {} }), { mode: 0o600 });
    assert.equal(loadConfig(file).signing, null);
    const mine = path.join(dir, 'helper');
    fs.writeFileSync(mine, '#!/bin/sh\n', { mode: 0o755 });
    const link = path.join(dir, 'link');
    fs.symlinkSync(ROOT_BIN, link);
    for (const [bad, why] of [[mine, /root の持ち物でない/], [link, /root の持ち物でない/], [path.join(dir, 'none'), /helper が無い/], ['/usr/bin/../bin/true', /正規の絶対 path/], ['/usr/bin', /root の持ち物でない/], ['bin/true', /絶対 path/], ['/usr/bin/true/', /正規の絶対 path/]]) {
      write(bad);
      assert.throws(() => loadConfig(file), (e) => e instanceof ConfigError && why.test(e.message), bad);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
