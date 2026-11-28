'use strict';
// fetch_url for Kiro models.
// Cursor's own fetch executor (LocalFetchExecutor) is registered in the agent host / agent-exec
// extension. The renderer exec router that serves the bridge's legacy path has no fetch handler
// and answers "No handler found for server message of type fetchArgs". This module does the same
// job as Cursor's executor (GET the URL, return status, content type and text) from the extension
// host, and adds limits Cursor's version lacks: a timeout, a size cap, a redirect cap, and a
// private-network block checked at connect time so DNS rebinding cannot reach local services.
const http = require('node:http');
const https = require('node:https');
const dns = require('node:dns');
const net = require('node:net');
const { HttpsProxyAgent } = require('https-proxy-agent');

const TIMEOUT_MS = 30000, MAX_BYTES = 5 * 1024 * 1024, MAX_REDIRECTS = 5;
const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36 KiroBridge';

// Loopback, private, link-local (incl. cloud metadata 169.254.169.254), CGNAT, multicast and reserved ranges.
const blockList = new net.BlockList();
for (const [address, prefix] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 4], ['240.0.0.0', 4]]) blockList.addSubnet(address, prefix, 'ipv4');
// ::/96 covers ::, ::1 and the deprecated IPv4-compatible forms. IPv4-mapped addresses (::ffff:a.b.c.d)
// are unwrapped and checked as IPv4 instead: Node's BlockList applies a ::ffff:0:0/96 rule to every
// IPv4 address, which would block the whole internet.
for (const [address, prefix] of [['::', 96], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8]]) blockList.addSubnet(address, prefix, 'ipv6');

function mappedIPv4(address) {
  const dotted = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(address);
  if (dotted) return dotted[1];
  const hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(address);
  if (!hex) return undefined;
  const high = parseInt(hex[1], 16), low = parseInt(hex[2], 16);
  return [high >> 8, high & 255, low >> 8, low & 255].join('.');
}
function isPrivateAddress(address) {
  const family = net.isIP(address);
  if (family === 4) return blockList.check(address, 'ipv4');
  if (family === 6) {
    const v4 = mappedIPv4(new URL('http://[' + address + ']').hostname.slice(1, -1));
    return v4 ? blockList.check(v4, 'ipv4') : blockList.check(address, 'ipv6');
  }
  return true; // not an IP address: fail closed
}

const fail = (message, code = 'EFETCH') => Object.assign(new Error(message), { code });
const blockedError = (host, address) => fail(`已阻止访问本机或内网地址（${host}${address && address !== host ? ' → ' + address : ''}）。fetch_url 只能抓取公网地址。`, 'EBLOCKED');
const hostOf = url => url.hostname.replace(/^\[|\]$/g, '');

function parseTarget(raw) {
  let url;
  try { url = new URL(String(raw).trim()); } catch { throw fail('URL 格式无效。'); }
  if (!['http:', 'https:'].includes(url.protocol)) throw fail('只支持 http:// 和 https:// 地址。');
  if (url.username || url.password) throw fail('URL 不能包含用户名或密码。');
  return url;
}

const NAMED = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', copy: '©', reg: '®', hellip: '…', mdash: '—', ndash: '–',
  laquo: '«', raquo: '»', ldquo: '“', rdquo: '”', lsquo: '‘', rsquo: '’', middot: '·', bull: '•', times: '×' };
function decodeEntities(text) {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]*);/gi, (match, name) => {
    if (name[0] !== '#') return NAMED[name] ?? NAMED[name.toLowerCase()] ?? match;
    const code = name[1] === 'x' || name[1] === 'X' ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
    return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : '';
  });
}

const BLOCK_TAGS = 'address|article|aside|blockquote|dd|div|dl|dt|fieldset|figcaption|figure|footer|form|header|hr|main|nav|ol|p|section|table|tbody|tfoot|thead|tr|ul';
const attrOf = (tag, name) => decodeEntities(new RegExp('\\s' + name + '\\s*=\\s*("([^"]*)"|\'([^\']*)\')', 'i').exec(tag)?.slice(2).find(value => value !== undefined) || '');
// Readable Markdown from HTML: headings, links, lists and code blocks survive; scripts, styles and
// form internals are dropped. Not a full parser, but enough for documentation and articles.
function htmlToText(html, base) {
  const title = decodeEntities((/<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1] || '').replace(/\s+/g, ' ').trim());
  // Prefer the main content region when the page marks one.
  const main = /<(main|article)\b[^>]*>([\s\S]*?)<\/\1>/i.exec(html)?.[2];
  const source = main && main.length > 500 ? main : html;
  const blocks = [];
  let text = source
    .replace(/<!--[\s\S]*?-->/g, ' ')
    // textarea/select hold form values, and some sites stash escaped CSS or templates in hidden textareas.
    .replace(/<(script|style|noscript|svg|template|iframe|object|canvas|head|textarea|select|button)\b[\s\S]*?<\/\1\s*>/gi, ' ')
    // Code blocks are kept verbatim, so park them before whitespace is collapsed.
    .replace(/<pre\b[^>]*>([\s\S]*?)<\/pre>/gi, (_, code) => { blocks.push(decodeEntities(code.replace(/<[^>]+>/g, '')).replace(/^\n+|\s+$/g, '')); return `\n\u0000${blocks.length - 1}\u0000\n`; })
    .replace(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi, (_, level, inner) => `\n${'#'.repeat(Number(level))} ${inner.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim()}\n`)
    .replace(/<a\b([^>]*)>([\s\S]*?)<\/a>/gi, (_, attrs, inner) => {
      const label = inner.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim(), href = attrOf(' ' + attrs, 'href');
      if (!label) return '';
      let target = ''; try { target = href && !/^(javascript|mailto|data):|^#/i.test(href) ? new URL(href, base).toString() : ''; } catch {}
      return target ? `[${label}](${target})` : label;
    })
    .replace(/<code\b[^>]*>([\s\S]*?)<\/code>/gi, (_, inner) => '`' + inner.replace(/<[^>]+>/g, '') + '`')
    .replace(/<(strong|b)\b[^>]*>([\s\S]*?)<\/\1>/gi, '**$2**')
    .replace(/<br\b[^>]*>/gi, '\n')
    .replace(/<li\b[^>]*>/gi, '\n- ')
    .replace(/<\/?(?:td|th)\b[^>]*>/gi, ' | ')
    .replace(new RegExp(`</?(?:${BLOCK_TAGS})\\b[^>]*>`, 'gi'), '\n')
    .replace(/<[^>]+>/g, '');
  text = decodeEntities(text).replace(/[ \t\f\v\u00a0]+/g, ' ').replace(/ *\n */g, '\n').replace(/(?:\s*\|\s*){2,}/g, ' | ').replace(/\n{3,}/g, '\n\n').trim();
  text = text.replace(/\u0000(\d+)\u0000/g, (_, index) => '```\n' + blocks[Number(index)] + '\n```');
  return title && !text.startsWith(title) && !text.startsWith('# ' + title) ? `Title: ${title}\n\n${text}` : text;
}

function scriptRedirect(html) {
  const script = /(?:window\.)?location\.(?:replace|href\s*=|assign)\s*\(?\s*["']([^"']+)["']/i.exec(html)?.[1];
  const refresh = /<meta[^>]+http-equiv=["']?refresh["']?[^>]+content=["']?\s*\d+\s*;\s*url=['"]?([^'">\s]+)/i.exec(html)?.[1];
  return decodeEntities(script || refresh || '');
}

function kindOf(contentType, bytes) {
  const type = String(contentType || '').split(';')[0].trim().toLowerCase();
  if (type === 'text/html' || type === 'application/xhtml+xml') return 'html';
  if (type.startsWith('text/') || /json|xml|javascript|ecmascript|yaml|toml|csv|x-www-form-urlencoded|graphql/.test(type)) return 'text';
  if (type) return 'binary';
  const head = bytes.subarray(0, 1024);
  if (head.includes(0)) return 'binary';
  return /<!doctype html|<html[\s>]/i.test(head.toString('latin1')) ? 'html' : 'text';
}

function charsetOf(contentType, bytes, kind) {
  const header = /charset\s*=\s*["']?([\w.:-]+)/i.exec(contentType || '')?.[1];
  if (header) return header;
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return 'utf-8';
  if (kind === 'html') return /<meta[^>]+charset\s*=\s*["']?([\w.:-]+)/i.exec(bytes.subarray(0, 4096).toString('latin1'))?.[1];
  return undefined;
}
function decode(bytes, contentType, kind) {
  const label = charsetOf(contentType, bytes, kind) || 'utf-8';
  try { return new TextDecoder(label).decode(bytes); } catch { return new TextDecoder('utf-8').decode(bytes); }
}

function render(bytes, contentType, truncated, maxBytes, base) {
  const kind = kindOf(contentType, bytes);
  if (kind === 'binary') return `[Binary content (${String(contentType).split(';')[0] || 'unknown type'}, ${bytes.length}${truncated ? '+' : ''} bytes) is not shown.]`;
  const text = decode(bytes, contentType, kind), body = kind === 'html' ? htmlToText(text, base) : text;
  return truncated ? body + `\n\n[Content truncated: the page is larger than ${Math.round(maxBytes / 1048576)} MB.]` : body;
}

async function readBody(response, maxBytes) {
  const parts = []; let total = 0, truncated = false;
  for await (const chunk of response) {
    const room = maxBytes - total;
    if (chunk.length > room) { parts.push(chunk.subarray(0, room)); total += room; truncated = true; break; }
    parts.push(chunk); total += chunk.length;
  }
  return { bytes: Buffer.concat(parts), truncated };
}

const NETWORK_ERRORS = { ENOTFOUND: '域名无法解析', EAI_AGAIN: 'DNS 暂时无法解析', ECONNREFUSED: '连接被拒绝', ECONNRESET: '连接被重置',
  ETIMEDOUT: '连接超时', EHOSTUNREACH: '主机不可达', ENETUNREACH: '网络不可达', CERT_HAS_EXPIRED: '证书已过期',
  DEPTH_ZERO_SELF_SIGNED_CERT: '自签名证书', SELF_SIGNED_CERT_IN_CHAIN: '证书链含自签名证书', UNABLE_TO_VERIFY_LEAF_SIGNATURE: '证书无法验证',
  ERR_TLS_CERT_ALTNAME_INVALID: '证书域名不匹配', EPROTO: 'TLS 协议错误' };
function networkError(error) {
  const code = error?.code || error?.cause?.code || '';
  return fail(`抓取失败：${NETWORK_ERRORS[code] || '网络错误'}${code ? '（' + code + '）' : ''}。`);
}

// proxy() returns the proxy URL to use ('' for direct). isBlocked / lookup / limits are injectable for tests.
function createFetcher({ proxy = () => '', isBlocked = isPrivateAddress, lookup = dns.lookup, timeoutMs = TIMEOUT_MS, maxBytes = MAX_BYTES, cache } = {}) {
  // Direct connections resolve through this lookup, so the address actually connected to is the one checked.
  function guardedLookup(hostname, options, callback) {
    lookup(hostname, { ...options, all: true }, (error, addresses) => {
      if (error) return callback(error);
      const list = Array.isArray(addresses) ? addresses : [];
      const bad = list.find(item => isBlocked(item.address));
      if (bad || !list.length) return callback(blockedError(hostname, bad?.address));
      if (options?.all) callback(null, list); else callback(null, list[0].address, list[0].family);
    });
  }
  // IP literals skip DNS, and through a proxy the proxy resolves the name; check those up front.
  async function precheck(url, viaProxy) {
    const host = hostOf(url);
    if (/^localhost$/i.test(host) || /\.localhost$/i.test(host)) throw blockedError(host);
    if (net.isIP(host)) { if (isBlocked(host)) throw blockedError(host); return; }
    if (viaProxy) {
      const list = await new Promise(resolve => lookup(host, { all: true }, (error, addresses) => resolve(error ? [] : addresses || [])));
      const bad = list.find(item => isBlocked(item.address));
      if (bad) throw blockedError(host, bad.address);
    }
  }
  function requestOnce(url, signal, proxyUrl) {
    const agent = proxyUrl ? new HttpsProxyAgent(proxyUrl) : undefined;
    const options = { method: 'GET', signal, headers: { 'user-agent': USER_AGENT, 'accept-encoding': 'identity',
      accept: 'text/html,application/xhtml+xml,application/json,text/plain;q=0.9,*/*;q=0.8' }, ...(agent ? { agent } : { lookup: guardedLookup }) };
    return new Promise((resolve, reject) => {
      const req = (url.protocol === 'https:' ? https : http).request(url, options, response => { response.once('close', () => agent?.destroy()); resolve(response); });
      req.once('error', error => { agent?.destroy(); reject(error); });
      req.end();
    });
  }
  async function fetchPage(raw, { signal } = {}) {
    const started = Date.now(), timeout = AbortSignal.timeout(timeoutMs);
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const proxyUrl = String(proxy() || '').trim();
    if (proxyUrl) {
      let valid = false; try { valid = ['http:', 'https:'].includes(new URL(proxyUrl).protocol); } catch {}
      if (!valid) throw fail('代理地址无效（kiroBridge.proxy 或 http.proxy），只支持 http:// 或 https:// 代理。');
    }
    let url = parseTarget(raw), redirects = 0;
    try {
      for (;;) {
        await precheck(url, Boolean(proxyUrl));
        const response = await requestOnce(url, combined, proxyUrl);
        const status = response.statusCode || 0;
        if ([301, 302, 303, 307, 308].includes(status) && response.headers.location) {
          response.resume();
          if (++redirects > MAX_REDIRECTS) throw fail(`重定向次数超过 ${MAX_REDIRECTS} 次。`);
          let next; try { next = new URL(response.headers.location, url).toString(); } catch { throw fail('重定向地址无效。'); }
          url = parseTarget(next); // every hop is validated again
          continue;
        }
        const contentType = String(response.headers['content-type'] || '');
        const { bytes, truncated } = await readBody(response, maxBytes);
        // Search-engine redirect pages (Sogou /link, 360 /link) send a tiny HTML page that jumps with
        // location.replace or a meta refresh. Follow it like an HTTP redirect so the model gets the target.
        const jump = bytes.length < 4096 ? scriptRedirect(bytes.toString('utf8')) : '';
        if (jump && status === 200) {
          if (++redirects > MAX_REDIRECTS) throw fail(`重定向次数超过 ${MAX_REDIRECTS} 次。`);
          let next; try { next = new URL(jump, url).toString(); } catch { throw fail('重定向地址无效。'); }
          url = parseTarget(next);
          continue;
        }
        return { url: url.toString(), statusCode: status, contentType, redirects, truncated, bytes: bytes.length,
          ms: Date.now() - started, content: render(bytes, contentType, truncated, maxBytes, url.toString()) };
      }
    } catch (error) {
      if (signal?.aborted) throw error;
      if (timeout.aborted) throw fail(`抓取超时（${Math.round(timeoutMs / 1000)} 秒内没有完成）。`);
      if (['EFETCH', 'EBLOCKED'].includes(error.code)) throw error;
      throw networkError(error);
    }
  }
  return { fetchPage, ...(cache ? { save: page => cache.save(page) } : {}) };
}

module.exports = { createFetcher, isPrivateAddress, htmlToText, decodeEntities, kindOf, TIMEOUT_MS, MAX_BYTES, MAX_REDIRECTS };
