'use strict';
const { createHash, randomBytes, createCipheriv, createDecipheriv } = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');

const ACCOUNT_KEY = 'kiroBridge.accounts.v1';
const ACTIVE_KEY = 'kiroBridge.active.v1';
const KEY_KEY = 'kiroBridge.historyKey.v1';
const digest = value => createHash('sha256').update(value).digest('hex');

function parseAccounts(text) {
  let value;
  try { value = JSON.parse(text); } catch { throw new Error('JSON 格式不正确，请粘贴完整的账号对象或数组。'); }
  const items = Array.isArray(value) ? value : [value];
  if (!items.length || items.length > 100) throw new Error('一次可导入 1–100 个账号。');
  return items.map((item, i) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new Error(`第 ${i + 1} 项不是账号对象。`);
    for (const key of ['accessToken', 'refreshToken']) {
      if (typeof item[key] !== 'string' || !item[key].trim() || item[key].length > 20000) {
        throw new Error(`第 ${i + 1} 项缺少有效的 ${key}。`);
      }
    }
    const email = typeof item.email === 'string' ? item.email.trim().slice(0, 254) : '';
    const profileArn = typeof item.profileArn === 'string' ? item.profileArn.trim() : '';
    if (profileArn && !/^arn:aws(?:-[a-z]+)?:codewhisperer:[a-z0-9-]+:\d+:profile\/[\w-]+$/.test(profileArn)) {
      throw new Error(`第 ${i + 1} 项的 profileArn 格式不正确。`);
    }
    const provider = String(item.provider || 'Github').slice(0, 50);
    const account = {
      id: digest(email ? email.toLowerCase() + '\0' + provider.toLowerCase() : item.refreshToken).slice(0, 24),
      email, provider, profileArn,
      accessToken: item.accessToken.trim(), refreshToken: item.refreshToken.trim(),
      expiresAt: normalizeExpiry(item.expiresAt || item.expires_at || item.expiration),
    };
    for (const key of ['clientId', 'clientSecret', 'region', 'authMethod']) {
      if (typeof item[key] === 'string') account[key] = item[key].trim();
    }
    return account;
  });
}

function normalizeExpiry(value) {
  if (!value) return 0;
  if (typeof value === 'number') return value < 1e11 ? value * 1000 : value;
  return Date.parse(value) || 0;
}

class AccountVault {
  constructor(secrets) { this.secrets = secrets; this.serial = Promise.resolve(); }
  async list() {
    try { return JSON.parse(await this.secrets.get(ACCOUNT_KEY) || '[]'); }
    catch { throw new Error('账号密钥库无法读取。请重新导入账号，不要手动改写密钥文件。'); }
  }
  mutate(callback) {
    const op = this.serial.then(async () => {
      const items = await this.list();
      const result = await callback(items);
      await this.secrets.store(ACCOUNT_KEY, JSON.stringify(items));
      return result;
    });
    this.serial = op.catch(() => {});
    return op;
  }
  async import(text) {
    const imported = parseAccounts(text);
    await this.mutate(items => {
      for (const account of imported) {
        const index = items.findIndex(item => item.id === account.id);
        if (index < 0) items.push(account); else items[index] = account;
      }
    });
    if (!await this.secrets.get(ACTIVE_KEY)) await this.select(imported[0].id);
    return imported.length;
  }
  async select(id) {
    if (!(await this.list()).some(item => item.id === id)) throw new Error('账号不存在。');
    await this.secrets.store(ACTIVE_KEY, id);
  }
  async active() {
    const id = await this.secrets.get(ACTIVE_KEY);
    const items = await this.list();
    const result = items.find(item => item.id === id) || items[0];
    if (!result) throw new Error('请先导入自己的 Kiro 账号凭据。');
    return result;
  }
  async update(account) {
    await this.mutate(items => {
      const index = items.findIndex(item => item.id === account.id);
      if (index < 0) throw new Error('该账号已被删除。');
      items[index] = account;
    });
  }
  async remove(id) {
    await this.mutate(items => {
      const index = items.findIndex(item => item.id === id);
      if (index >= 0) items.splice(index, 1);
    });
    if (await this.secrets.get(ACTIVE_KEY) === id) {
      const first = (await this.list())[0];
      if (first) await this.secrets.store(ACTIVE_KEY, first.id); else await this.secrets.delete(ACTIVE_KEY);
    }
  }
  static label(account) { return account.email || `${account.provider} · ${account.id.slice(0, 8)}`; }
}

class EncryptedHistory {
  constructor(folder, key) { this.folder = folder; this.key = key; }
  static async create(folder, secrets) {
    let key = await secrets.get(KEY_KEY);
    if (!key) { key = randomBytes(32).toString('base64'); await secrets.store(KEY_KEY, key); }
    return new EncryptedHistory(folder, Buffer.from(key, 'base64'));
  }
  file(id) { return path.join(this.folder, digest(id.split('/')[0]), digest(id) + '.bin'); }
  async get(id) {
    let bytes;
    try { bytes = await fs.readFile(this.file(id)); }
    catch (error) { if (error.code === 'ENOENT') return []; throw error; }
    const decipher = createDecipheriv('aes-256-gcm', this.key, bytes.subarray(0, 12));
    decipher.setAuthTag(bytes.subarray(12, 28));
    return JSON.parse(Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString('utf8'));
  }
  async set(id, messages) {
    await fs.mkdir(path.dirname(this.file(id)), { recursive: true });
    const iv = randomBytes(12), cipher = createCipheriv('aes-256-gcm', this.key, iv);
    const encrypted = Buffer.concat([cipher.update(JSON.stringify(messages), 'utf8'), cipher.final()]);
    const file = this.file(id), temp = file + '.' + randomBytes(6).toString('hex') + '.tmp';
    await fs.writeFile(temp, Buffer.concat([iv, cipher.getAuthTag(), encrypted]), { mode: 0o600 });
    await fs.rename(temp, file);
  }
  async removeAccount(id) {
    const root = path.resolve(this.folder), target = path.resolve(root, digest(id));
    if (!target.startsWith(root + path.sep)) throw new Error('Invalid history path');
    await fs.rm(target, { recursive: true, force: true });
  }
}

module.exports = { AccountVault, EncryptedHistory, parseAccounts, normalizeExpiry, digest };
