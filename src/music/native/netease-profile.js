import { createPrivateKey } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { configureNcmApp, musicError } from '../desktop-catalog.js';

function keyForOfficialFile(input) {
  if (typeof input !== 'string' || !input.trim() || input.length > 16384) return null;
  const value = input.trim();
  const formats = value.startsWith('-----BEGIN ')
    ? [{key:value, format:'pem'}]
    : /^[a-z\d+/=\s]+$/iu.test(value)
      ? ['pkcs8','pkcs1'].map(type => ({key:Buffer.from(value,'base64'), format:'der', type})) : [];
  for (const format of formats) {
    try {
      const rsa = createPrivateKey(format);
      if (rsa.asymmetricKeyType === 'rsa') return rsa.export({type:'pkcs8', format:'der'}).toString('base64');
    } catch {}
  }
  return null;
}

export class NcmProfiles {
  constructor(db, options, transaction) {
    this.root = options.dataDir && path.resolve(options.dataDir, 'netease-accounts');
    this.options = options;
    this.transaction = transaction;
    db.exec('CREATE TABLE IF NOT EXISTS ncm_accounts(slot TEXT PRIMARY KEY, account TEXT NOT NULL UNIQUE, appId TEXT NOT NULL, keepSystem INTEGER NOT NULL DEFAULT 0)');
    if (!db.prepare('PRAGMA table_info(ncm_accounts)').all().some(row => row.name === 'keepSystem')) {
      db.exec('ALTER TABLE ncm_accounts ADD COLUMN keepSystem INTEGER NOT NULL DEFAULT 0');
    }
    this.read = db.prepare('SELECT account,appId,keepSystem FROM ncm_accounts WHERE slot=?');
    this.write = db.prepare('INSERT INTO ncm_accounts(slot,account,appId,keepSystem) VALUES(?,?,?,?) ON CONFLICT(slot) DO UPDATE SET account=excluded.account,appId=excluded.appId,keepSystem=excluded.keepSystem');
    this.remove = db.prepare('DELETE FROM ncm_accounts WHERE slot=?');
  }
  pending() { return this.read.get('pending'); }
  active() { return this.read.get('active'); }
  view() {
    const pending = this.pending(), selected = pending || this.active();
    return {profileCredentialsConfigured:!!selected, credentialAppId:selected?.appId || null, credentialsPending:!!pending};
  }
  directory(record) {
    if (!this.root || !/^account-[a-z\d]{6}$/iu.test(record.account))
      throw musicError('PROVIDER_UNAVAILABLE','点歌机的网易云账号目录记录无效');
    return path.join(this.root, record.account);
  }
  context(record, checkNcmLogin = false) {
    return record ? {...this.options, ncmProfileDir:this.directory(record), checkNcmLogin} : this.options;
  }
  searchContext() {
    const active = this.active();
    if (active) return this.context(active);
    const pending = this.pending();
    return pending && !pending.keepSystem ? this.context(pending, true) : this.options;
  }
  async discard(record) {
    if (record) await rm(this.directory(record), {recursive:true, force:true, maxRetries:3, retryDelay:80});
  }
  async stage(input, signal) {
    const appId = typeof input?.appId === 'string' && input.appId.trim();
    const key = keyForOfficialFile(input?.privateKey);
    if (!appId || !/^[a-z\d][a-z\d_-]{0,127}$/iu.test(appId) || !key) {
      throw musicError('INVALID_INPUT','请同时填写网易云开放平台的 App ID 和完整的 RSA 私钥，支持 PEM 或 Base64 格式',400);
    }
    if (!this.root) throw musicError('PROVIDER_UNAVAILABLE','保存私有目录凭据需要本机工作区的数据目录');
    signal?.throwIfAborted();
    await mkdir(this.root, {recursive:true, mode:0o700});
    const directory = await mkdtemp(path.join(this.root,'account-'));
    const record = {account:path.basename(directory), appId};
    const keyFile = path.join(directory,'private-key.txt');
    let replaced;
    try {
      try {
        await writeFile(keyFile, key, {mode:0o600, flag:'wx'});
        await configureNcmApp(this.context(record), appId, keyFile, signal);
      } finally { await rm(keyFile,{force:true}); }
      signal?.throwIfAborted();
      replaced = this.transaction(() => {
        const previous = this.pending();
        const keepSystem = previous?.keepSystem ?? Number(!!this.options.env.BILISONGBOX_NCM_CLI);
        this.write.run('pending',record.account,appId,keepSystem);
        return previous;
      });
    } catch (err) {
      await this.discard(record);
      throw err;
    }
    await this.discard(replaced);
    return {configured:true, appId, detail:'已保存网易云应用凭据。请完成目录授权，再测试查歌以启用这个账号'};
  }
  async promote(record) {
    const previous = this.transaction(() => {
      if (this.active()?.account === record.account) return null;
      if (this.pending()?.account !== record.account)
        throw musicError('ATTEMPT_CONFLICT','网易云凭据已经更新，请重新测试查歌',409);
      const old = this.active();
      this.remove.run('pending');
      this.write.run('active',record.account,record.appId,0);
      return old;
    });
    await this.discard(previous);
  }
}
