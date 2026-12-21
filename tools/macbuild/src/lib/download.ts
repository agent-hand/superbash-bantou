// release の成果物取得。redirect は追わず、入力 URL を error に含めない。
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { UsageError } from './errors.ts';

function artifactUrl(source) {
  let url;
  try { url = new URL(source); }
  catch { throw new UsageError('成果物 URL の形が不正'); }
  if (!['http:', 'https:'].includes(url.protocol) || !url.hostname || url.username || url.password || source.includes('?') || source.includes('#')) {
    throw new UsageError('成果物 URL は http/https。userinfo・query・fragment は使えない');
  }
  return url;
}

async function downloadZip(url, destination, maxBytes) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10 * 60_000);
  let request;
  let response;
  try {
    response = await new Promise((resolve, reject) => {
      const transport = url.protocol === 'https:' ? https : http;
      request = transport.get(url, { signal: controller.signal }, resolve);
      request.on('error', reject);
    });
    if (response.statusCode !== 200) throw new Error('status');
    const declared = response.headers['content-length'];
    if (declared !== undefined && (!/^[0-9]+$/.test(declared) || Number(declared) > maxBytes)) throw new Error('size');
    let bytes = 0;
    const limit = new Transform({ transform(chunk, encoding, callback) {
      bytes += chunk.length;
      if (bytes > maxBytes) callback(new Error('size'));
      else callback(null, chunk);
    } });
    await pipeline(response, limit, fs.createWriteStream(destination, { flags: 'wx', mode: 0o600 }), { signal: controller.signal });
    return destination;
  } catch {
    throw new Error('成果物の取得に失敗: <url>（HTTP・redirect・大きさ・timeout を確認）');
  } finally {
    clearTimeout(timer);
    if (response) response.destroy();
    if (request) request.destroy();
  }
}

export { artifactUrl, downloadZip };
