// status と監査に出す誤りの文: 1 行にし、path・URL・keychain の場所を伏せる。

const URL_RE = /[a-z][a-z0-9+.-]*:\/\/[^\s'"`)]+/gi;
const PATH_RE = /(?:\/Users|\/home|\/private|\/var|\/tmp|\/opt|\/Library|\/Volumes)\/[^\s'"`)]*/g;
const KEYCHAIN_RE = /[^\s'"`()]*\.keychain(?:-db)?/g;

export function redactLine(text) {
  const first = String(text ?? '')
    .split('\n')
    .map((s) => s.trim())
    .find((s) => s !== '');
  return (first || '理由の記録が無い').replace(URL_RE, '<url>').replace(KEYCHAIN_RE, '<keychain>').replace(PATH_RE, '<path>').slice(0, 300);
}

/** 時刻の形（秒まで、UTC）。 */
export function stamp(date) {
  return date.toISOString().replace(/\.\d{3}Z$/, 'Z');
}
