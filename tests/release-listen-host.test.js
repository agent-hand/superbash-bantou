'use strict';
// 受け渡し口の待ち受け先（docs/on-demand-signing.md 5 章）: 全 interface を指す値を管理設定の検査で受けない。

const assert = require('node:assert/strict');
const test = require('node:test');

const { normalizeConfig, ConfigError } = require('../service/src/config.ts');

const make = (upload) => normalizeConfig({
  dataDir: '/d',
  sockets: [{ path: '/d/a.sock', principal: 'alice' }],
  ...(upload === undefined ? {} : { upload }),
  projects: { demo: { kinds: ['app-archive'], maxBytes: 1024, signing: { method: 'adhoc' } } },
});

test('listen.host: 全 interface を指す値・空文字・数字だけの省略形は ConfigError', () => {
  for (const host of ['0.0.0.0', '::', '::0', '0:0:0:0:0:0:0:0', '::ffff:0.0.0.0', '', ' 127.0.0.1', '0', '0.0', '127.1', '0x0', '0X7f.1', '０.０.０.０', '[::]', '*', '0.0.0.0/0', 'a b', 'a/b', '::%', '::1%', '::%%', '%::', '0.0.0.0%', '127.0.0.1%lo0', 'a:b', 'host%en0', '::%lo0', '::ffff:0.0.0.0%en0']) {
    assert.throws(() => make({ listen: { host, port: 0 } }), (e) => e instanceof ConfigError && /listen[.]host/.test(e.message), JSON.stringify(host));
  }
});

test('listen.host: 住所 1 つ・名前はそのまま通し、無い時は 127.0.0.1', () => {
  for (const host of ['127.0.0.1', '192.0.2.10', '::1', 'fe80::1', 'localhost', 'mac.example.invalid', 'fe80::1%en0', '1host.example.invalid', 'my_host']) {
    assert.equal(make({ listen: { host, port: 0 } }).upload.host, host);
  }
  assert.equal(make(undefined).upload.host, '127.0.0.1');
  assert.equal(make({}).upload.host, '127.0.0.1');
  assert.equal(make({ listen: { port: 0 } }).upload.host, '127.0.0.1');
  assert.equal(make({ listen: { host: 42, port: 0 } }).upload.host, '127.0.0.1');
});
