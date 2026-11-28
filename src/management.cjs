'use strict';
const { AccountVault, parseAccounts } = require('./accounts.cjs');

async function importAccounts(payload, { vault, store, log = () => {}, refresh = () => {} }) {
  if (typeof payload.text !== 'string') throw new Error('请先粘贴完整的账号 JSON。');
  const parsed = parseAccounts(payload.text), unique = [...new Map(parsed.map(account => [account.id, account])).values()];
  const existing = new Set((await vault.list()).map(account => account.id));
  await vault.import(payload.text);
  const checks = store.get('accountChecks', {}); for (const account of unique) delete checks[account.id];
  await store.update('accountChecks', checks);
  const updated = unique.filter(account => existing.has(account.id)).length;
  log('accounts_imported', { count: unique.length, updated }); refresh();
  return { count: unique.length, added: unique.length - updated, updated };
}
async function snapshot({ vault, store, version, cursorVersion, enabled, serverError, connectionOperation = '', needsRestore = false }) {
  const accounts = await vault.list(), catalogs = store.get('catalogs', {}), checks = store.get('accountChecks', {});
  let active; try { active = await vault.active(); } catch {}
  return {
    version, cursorVersion, enabled, serverError, connectionOperation, needsRestore,
    accounts: accounts.map(account => ({ id: account.id, label: AccountVault.label(account), email: account.email,
      provider: /^github$/i.test(account.provider) ? 'GitHub' : account.provider, active: active?.id === account.id,
      modelCount: catalogs[account.id]?.models?.length || 0, check: checks[account.id] })),
    models: active ? catalogs[active.id]?.models || [] : [],
  };
}
module.exports = { importAccounts, snapshot };
