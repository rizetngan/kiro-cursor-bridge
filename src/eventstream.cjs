'use strict';
const table = Uint32Array.from({ length: 256 }, (_, n) => {
  for (let k = 0; k < 8; k++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1;
  return n >>> 0;
});
function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = table[(crc ^ byte) & 255] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}
function decodeHeaders(bytes) {
  const result = {}; let at = 0;
  while (at < bytes.length) {
    const length = bytes[at++];
    if (at + length + 1 > bytes.length) throw new Error('Kiro 事件头截断。');
    const name = bytes.subarray(at, at + length).toString('utf8'); at += length;
    const type = bytes[at++]; let value, size = 0;
    if (type === 0 || type === 1) value = type === 0;
    else if (type >= 2 && type <= 5) size = [0, 0, 1, 2, 4, 8][type];
    else if (type === 6 || type === 7) {
      if (at + 2 > bytes.length) throw new Error('Kiro 事件头长度无效。');
      size = bytes.readUInt16BE(at); at += 2;
      value = type === 7 ? bytes.subarray(at, at + size).toString('utf8') : bytes.subarray(at, at + size);
    } else if (type === 8) size = 8;
    else if (type === 9) size = 16;
    else throw new Error('Kiro 事件头类型不支持。');
    if (at + size > bytes.length) throw new Error('Kiro 事件头数据截断。');
    result[name] = value; at += size;
  }
  return result;
}
async function* decodeEventStream(source) {
  let pending = Buffer.alloc(0);
  for await (const chunk of source) {
    pending = pending.length ? Buffer.concat([pending, chunk]) : Buffer.from(chunk);
    while (pending.length >= 12) {
      const length = pending.readUInt32BE(0), headerLength = pending.readUInt32BE(4);
      if (length < 16 || length > 16 * 1024 * 1024 || headerLength > length - 16) throw new Error('Kiro 事件帧长度无效。');
      if (crc32(pending.subarray(0, 8)) !== pending.readUInt32BE(8)) throw new Error('Kiro 事件前导校验失败。');
      if (pending.length < length) break;
      const frame = pending.subarray(0, length); pending = pending.subarray(length);
      if (crc32(frame.subarray(0, -4)) !== frame.readUInt32BE(length - 4)) throw new Error('Kiro 事件完整性校验失败。');
      const headers = decodeHeaders(frame.subarray(12, 12 + headerLength));
      let payload;
      try { payload = JSON.parse(frame.subarray(12 + headerLength, -4).toString('utf8') || '{}'); }
      catch { throw new Error('Kiro 事件内容不是有效 JSON。'); }
      if (headers[':message-type'] === 'exception' || headers[':message-type'] === 'error') {
        const type = String(headers[':exception-type'] || headers[':error-code'] || 'UpstreamError').replace(/[^\w.-]/g, '').slice(0, 100);
        throw new Error(`Kiro 流内错误：${type}。请检查账号权限、额度或请求上下文。`);
      }
      yield { type: headers[':event-type'] || '', payload };
    }
  }
  if (pending.length) throw new Error('Kiro 事件流提前结束，请重试。');
}
module.exports = { crc32, decodeHeaders, decodeEventStream };
