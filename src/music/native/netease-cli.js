import { createHash } from 'node:crypto';
import { readFile, realpath, stat } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';

const packageName = '@music163/ncm-cli';
// dist/index.js from the integrity-verified npm release of @music163/ncm-cli@0.1.7.
const entryDigest = '0d586c070cbe90a60132056a42ae8fd565b73294353faf4842cd10f9e634bb88';
const modulePaths = createRequire(import.meta.url).resolve.paths(packageName) || [];

export async function verifiedNcmEntry(candidate, discovered = true) {
  const root = path.resolve(path.dirname(candidate), '..');
  if (candidate !== path.join(root, 'dist', 'index.js')) return null;
  try {
    const manifest = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
    if (manifest.name !== packageName || manifest.version !== '0.1.7') return null;
    const canonicalRoot = await realpath(root);
    const entry = await realpath(candidate);
    if (entry !== path.join(canonicalRoot, 'dist', 'index.js') || !(await stat(entry)).isFile()) return null;
    if (discovered) {
      if (manifest.bin?.['ncm-cli'] !== 'dist/index.js') return null;
      const hash = createHash('sha256').update(await readFile(entry)).digest('hex');
      if (hash !== entryDigest) return null;
    }
    // Retain administrator-configured paths, including a symlinked npm prefix.
    return candidate;
  } catch { return null; }
}

export async function findNcmCli(env) {
  const configured = env.BILISONGBOX_NCM_CLI;
  if (configured && configured !== 'auto') {
    return path.isAbsolute(configured) ? verifiedNcmEntry(path.normalize(configured), false) : null;
  }
  const roots = new Set(modulePaths);
  const prefixes = [env.npm_config_prefix, env.NPM_CONFIG_PREFIX, path.dirname(process.execPath),
    path.resolve(path.dirname(process.execPath), '..')];
  if (process.platform === 'win32') {
    if (env.APPDATA) prefixes.push(path.join(env.APPDATA, 'npm'));
    for (const dir of (env.Path || env.PATH || '').split(path.delimiter)) {
      if (path.isAbsolute(dir) && !dir.startsWith('\\\\')) prefixes.push(dir);
    }
  } else {
    prefixes.push('/usr/local', '/opt/homebrew');
    for (const bin of (env.PATH || '').split(path.delimiter)) {
      if (path.isAbsolute(bin) && path.basename(bin) === 'bin') prefixes.push(path.dirname(bin));
    }
  }
  for (const prefix of prefixes) {
    if (!prefix || !path.isAbsolute(prefix)) continue;
    roots.add(path.join(prefix, process.platform === 'win32' ? 'node_modules' : 'lib/node_modules'));
  }
  for (const root of roots) {
    const entry = await verifiedNcmEntry(path.join(root, packageName, 'dist', 'index.js'));
    if (entry) return entry;
  }
  return null;
}

export function ncmProcessEnv(env, profileDir) {
  const child = Object.fromEntries(Object.entries(env)
    .filter(([key]) => !/^(?:BILISONGBOX_|BILI_|QQMUSIC_API_KEY$|NODE_OPTIONS$|NODE_PATH$)/iu.test(key)));
  // Auto-discovery validates the exact CLI digest. Do not change the process
  // configuration for a separately managed external CLI.
  if (profileDir || !env.BILISONGBOX_NCM_CLI || env.BILISONGBOX_NCM_CLI === 'auto')
    child.NODE_OPTIONS = '--import=' + new URL('./ncm-startup.mjs', import.meta.url).href;
  if (profileDir) {
    // The CLI uses os.homedir() for credentials, tokens and its device file. Its own
    // background authorization process must inherit this same isolated user profile.
    Object.assign(child, {HOME:profileDir, USERPROFILE:profileDir, XDG_CONFIG_HOME:path.join(profileDir,'.config'),
      APPDATA:path.join(profileDir,'AppData','Roaming'), LOCALAPPDATA:path.join(profileDir,'AppData','Local')});
  }
  return child;
}
