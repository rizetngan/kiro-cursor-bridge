'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const { randomBytes } = require('node:crypto');
const { spawn } = require('node:child_process');
const { digest } = require('./accounts.cjs');

const isPermissionError = error => ['EPERM', 'EACCES', 'EROFS'].includes(error?.code);

async function atomicReplace(file, bytes, expectedHash) {
  const temporary = file + '.kiro-' + randomBytes(6).toString('hex') + '.tmp';
  const stat = await fs.stat(file);
  try {
    await fs.writeFile(temporary, bytes, { mode: stat.mode });
    if (digest(await fs.readFile(file)) !== expectedHash) throw new Error('Cursor 文件在替换前发生变化，未继续写入。');
    try { await fs.rename(temporary, file); }
    catch (error) {
      if (process.platform !== 'win32' || !isPermissionError(error) || (stat.mode & 0o200)) throw error;
      // Windows chmod's owner-write bit maps to the file's ReadOnly attribute.
      // This is the reference's retry, scoped to this file; it does not alter ACLs.
      if (digest(await fs.readFile(file)) !== expectedHash) throw new Error('Cursor 文件在替换前发生变化，未继续写入。');
      await fs.chmod(file, stat.mode | 0o200);
      try {
        if (digest(await fs.readFile(file)) !== expectedHash) throw new Error('Cursor 文件在替换前发生变化，未继续写入。');
        await fs.rename(temporary, file);
      } catch (retryError) {
        try { await fs.chmod(file, stat.mode); } catch { retryError.restoreRequired = true; }
        throw retryError;
      }
    }
  }
  catch (error) {
    await fs.chmod(temporary, stat.mode | 0o200).catch(() => {});
    await fs.unlink(temporary).catch(() => {}); throw error;
  }
}

async function checkWritable(files) {
  // Atomic replacement needs directory permissions, not an r+ handle to the
  // destination. Probe the actual directory operation; fs.access ignores ACLs.
  const directories = new Set();
  for (const file of files) {
    const currentHash = digest(await fs.readFile(file.target));
    if (currentHash === file.afterHash) continue;
    if (currentHash !== file.beforeHash) throw new Error('Cursor 文件已发生变化，未继续写入。请重新启用接入。');
    directories.add(path.dirname(file.target));
  }
  for (const folder of directories) {
    const probe = path.join(folder, '.kiro-write-check-' + randomBytes(8).toString('hex'));
    let handle;
    try { handle = await fs.open(probe, 'wx'); await handle.close(); handle = undefined; }
    finally { await handle?.close().catch(() => {}); await fs.unlink(probe).catch(() => {}); }
  }
}

async function commitLocal(files) {
  const applied = [];
  try {
    for (const file of files) {
      const currentHash = digest(await fs.readFile(file.target));
      if (currentHash === file.afterHash) continue;
      if (currentHash !== file.beforeHash) throw new Error('Cursor 文件在写入前发生变化，已停止。');
      const bytes = await fs.readFile(file.afterPath);
      if (digest(bytes) !== file.afterHash) throw new Error('适配文件校验失败，未写入 Cursor。');
      applied.push(file); await atomicReplace(file.target, bytes, file.beforeHash);
      if (digest(await fs.readFile(file.target)) !== file.afterHash) throw new Error('接入文件写后校验失败。');
    }
  } catch (error) {
    for (const file of applied.reverse()) {
      try {
        const currentHash = digest(await fs.readFile(file.target));
        if (currentHash === file.afterHash) {
          const bytes = await fs.readFile(file.beforePath);
          if (digest(bytes) !== file.beforeHash) throw new Error('恢复备份校验失败。');
          await atomicReplace(file.target, bytes, file.afterHash);
        } else if (currentHash !== file.beforeHash) error.restoreRequired = true;
      } catch { error.restoreRequired = true; }
    }
    throw error;
  }
}

async function matchesAfter(files) {
  for (const file of files) {
    try { if (digest(await fs.readFile(file.target)) !== file.afterHash) return false; }
    catch { return false; }
  }
  return true;
}

// 提权进程的 -EncodedCommand 参数受 Windows 命令行 32767 字符硬上限约束，本扩展规定 28000。
// 0.3.1 及更早把整份文件清单嵌进命令行，长度随路径与文件数增长，会触发"路径过长"。
// 0.3.2 起清单写入扩展存储目录的事务文件，命令行只携带该文件路径与其 SHA-256：
// writer 读取字节后先校验哈希、再解析同一份字节，防篡改保证与内嵌清单相同，
// 命令行长度则固定为模板长度，与安装路径无关。模板编码前仍去注释/缩进/空行。
const MAX_ENCODED_COMMAND = 28000;
function writerRequest(template, request) {
  if (!request || typeof request.path !== 'string' || !path.isAbsolute(request.path)) throw new Error('提权请求文件路径无效。');
  if (!/^[a-f0-9]{64}$/.test(String(request.hash))) throw new Error('提权请求摘要无效。');
  const code = template.replace(/^\s*#.*$/gm, '').replace(/^[ \t]+/gm, '').replace(/\n{2,}/g, '\n')
    .replace('__KIRO_BRIDGE_REQUEST_PATH_BASE64__', Buffer.from(request.path, 'utf8').toString('base64'))
    .replace('__KIRO_BRIDGE_REQUEST_SHA256__', request.hash);
  return Buffer.from(code, 'utf16le').toString('base64');
}

// Write the manifest next to the transaction files; only its path and digest go on the command line.
async function prepareRequest(manifest, transactionPath) {
  const bytes = Buffer.from(JSON.stringify(manifest), 'utf8');
  const file = path.join(path.resolve(transactionPath), 'privileged-request.json');
  await fs.writeFile(file, bytes, { mode: 0o600 });
  return { path: file, hash: digest(bytes), bytes: bytes.length };
}

// 清单里的文件路径一律相对化，减小编码体积；writer 端 Combine 回绝对路径。
function relativeManifest({ appRoot, storagePath, transactionPath, files, operation }) {
  const slash = value => value.split(path.sep).join('/');
  return { schema: 1, operation, appRoot: path.resolve(appRoot), storagePath: path.resolve(storagePath),
    files: files.map(file => ({ ...file,
      target: slash(path.relative(appRoot, file.target)),
      beforePath: slash(path.relative(storagePath, file.beforePath)),
      afterPath: slash(path.relative(storagePath, file.afterPath)) })),
    resultPath: slash(path.relative(storagePath, path.join(transactionPath, 'privileged-result.json'))) };
}

async function launchElevated(manifest, transactionPath, onEvent = () => {}) {
  const [template, launcher] = await Promise.all([
    fs.readFile(path.join(__dirname, 'privileged-write.ps1'), 'utf8'),
    fs.readFile(path.join(__dirname, 'privileged-launch.ps1'), 'utf8'),
  ]);
  const request = await prepareRequest(manifest, transactionPath);
  const encoded = writerRequest(template, request);
  onEvent('write_request_prepared', { encodedLength: encoded.length, limit: MAX_ENCODED_COMMAND, manifestBytes: request.bytes,
    requestPathLength: request.path.length, files: manifest.files.length });
  if (encoded.length > MAX_ENCODED_COMMAND) throw new Error(`提权写入请求过大（${encoded.length}/${MAX_ENCODED_COMMAND}），无法提交系统授权。请把 Kiro Bridge 日志发给开发者。`);
  // -Command - parses stdin as interactive statements. In 0.2.1 its multiline
  // try/catch could exit 0 without ever running Start-Process. Encode the small
  // launcher as one complete command; it reads the larger writer as data only.
  // The elevated request still embeds code, approved paths and target digests.
  const launcherCommand = Buffer.from(launcher, 'utf16le').toString('base64');
  const executable = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  return new Promise(resolve => {
    const started = Date.now();
    const child = spawn(executable, ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', launcherCommand], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '', stderr = '', spawnErrorCode, inputErrorCode;
    // Only our small protocol is decoded below. Raw PowerShell output can echo
    // command contents, so neither raw stream nor exception messages are logged.
    child.stdout.on('data', chunk => { stdout = (stdout + chunk.toString('utf8')).slice(0, 8192); });
    child.stderr.on('data', chunk => { stderr = (stderr + chunk.toString('utf8')).slice(0, 8192); });
    child.once('error', error => { spawnErrorCode = error.code || 'SPAWN_FAILED'; });
    child.once('close', (exitCode, signal) => {
      const stages = [...stdout.matchAll(/KCB_STAGE:(launcher_started|authorization_requested|writer_exited)/g)];
      const report = /KCB_ERROR:([A-Za-z0-9+/=]+)/.exec(stderr);
      let failure;
      try { failure = JSON.parse(Buffer.from(report?.[1] || '', 'base64').toString('utf8')); } catch {}
      resolve({ exitCode, signal, durationMs: Date.now() - started, launcherPhase: stages.at(-1)?.[1] || 'not_started',
        spawnErrorCode, inputErrorCode, stderrSeen: Boolean(stderr),
        errorPhase: ['read_request', 'authorization', 'writer_exit'].includes(failure?.phase) ? failure.phase : undefined,
        errorType: typeof failure?.errorType === 'string' && /^[\w.]{1,160}$/.test(failure.errorType) ? failure.errorType : undefined,
        hresult: Number.isInteger(failure?.hresult) ? failure.hresult : undefined,
        nativeErrorCode: Number.isInteger(failure?.nativeErrorCode) ? failure.nativeErrorCode : undefined });
    });
    child.stdin.on('error', error => { inputErrorCode = error.code || 'INPUT_FAILED'; });
    child.stdin.end(encoded, 'ascii');
  });
}

async function applyFiles({ appRoot, storagePath, transactionPath, files, operation, allowElevation = false, onProgress = () => {}, onEvent = () => {} }) {
  const approved = new Set([
    path.resolve(appRoot, 'out', 'vs', 'workbench', 'workbench.desktop.main.js'),
    path.resolve(appRoot, 'out', 'vs', 'workbench', 'workbench.glass.main.js'), path.resolve(appRoot, 'product.json'),
  ].map(file => process.platform === 'win32' ? file.toLowerCase() : file));
  if (!files.length || files.length > 3) throw new Error('接入事务文件列表不正确。');
  for (const file of files) {
    const target = path.resolve(file.target), key = process.platform === 'win32' ? target.toLowerCase() : target;
    if (!approved.has(key)) throw new Error('接入事务包含未授权的目标文件。');
    for (const kind of ['before', 'after']) {
      const source = path.resolve(file[kind + 'Path']);
      if (!source.startsWith(path.resolve(storagePath) + path.sep)) throw new Error('接入事务来源不在扩展存储目录中。');
      if (digest(await fs.readFile(source)) !== file[kind + 'Hash']) throw new Error('接入事务文件校验失败。');
    }
  }
  let previousFailure;
  try {
    onProgress('检查写入权限…'); await checkWritable(files);
    onProgress(operation === 'restore' ? '恢复原始文件…' : '写入接入适配…');
    await commitLocal(files); onEvent('write_complete', { operation, mode: 'normal' }); return { permissionMode: 'normal' };
  } catch (error) {
    previousFailure = error;
    if (!isPermissionError(error)) throw error;
    if (process.platform !== 'win32' || !allowElevation || error.code === 'EROFS') {
      const failure = new Error(error.restoreRequired ? '安装目录拒绝写入，部分文件需要恢复。请关闭接入并恢复原文件。' : 'Cursor 安装目录没有写入权限，接入尚未启用。请使用可写的安装目录后重试。');
      failure.code = error.code; throw failure;
    }
  }
  onProgress('等待系统授权…'); onEvent('write_authorization_requested', { operation, files: files.length });
  const manifest = relativeManifest({ appRoot, storagePath, transactionPath, files, operation });
  const launch = await launchElevated(manifest, transactionPath, onEvent);
  onEvent('write_authorization_returned', { operation, ...launch });
  if (launch.exitCode === 1223 || launch.nativeErrorCode === 1223) {
    const error = new Error(previousFailure?.restoreRequired ? '已取消系统授权，部分接入文件仍需恢复。请点击关闭并恢复。' : '已取消系统授权，接入尚未完成。需要时可重新点击启用接入。');
    error.code = 'EUCANCELLED'; error.restoreRequired = Boolean(previousFailure?.restoreRequired); throw error;
  }
  if (await matchesAfter(files)) { onProgress('文件校验完成'); onEvent('write_complete', { operation, mode: 'elevated' }); return { permissionMode: 'elevated' }; }
  let result; try { result = JSON.parse(await fs.readFile(manifest.resultPath, 'utf8')); } catch {}
  const pendingChanges = await Promise.all(files.map(async file => {
    if (file.beforeHash === file.afterHash) return false;
    try { return digest(await fs.readFile(file.target)) !== file.beforeHash; } catch { return true; }
  }));
  const restoreRequired = pendingChanges.some(Boolean) || result?.state === 'restore_required' || Boolean(previousFailure?.restoreRequired);
  onEvent('privileged_write_failed', { operation, reportPresent: Boolean(result), state: result?.state, errorType: result?.errorType,
    hresult: result?.hresult, phase: result?.phase, step: result?.step, file: result?.file, restoreRequired });
  const exitLabel = launch.exitCode === null ? '未返回' : String(launch.exitCode);
  const accessDenied = Number.isInteger(result?.hresult) && (result.hresult & 0xffff) === 5;
  const error = new Error(restoreRequired
    ? '文件写入未完成，部分文件仍需恢复。请点击关闭并恢复，再允许本次系统授权。'
    : launch.spawnErrorCode ? `无法启动系统授权助手（${launch.spawnErrorCode}）。请确认 Windows PowerShell 可用。`
      : !result ? `授权助手未返回写入结果（退出码 ${exitLabel}）。请打开 Kiro Bridge 日志查看启动阶段。`
        : accessDenied ? '系统授权后仍无权写入 Cursor 安装目录。请以管理员身份打开 Cursor 后重试。'
          : result.phase === 'validate' ? '授权助手未完成文件校验，接入尚未启用。请查看日志后重试。'
            : result.state === 'rolled_back' ? '授权写入未完成，已撤销本次修改。请查看日志后重试。'
              : `授权写入未完成（退出码 ${exitLabel}）。请查看日志后重试。`);
  error.code = 'EPRIVILEGEDWRITE'; error.restoreRequired = restoreRequired; throw error;
}

module.exports = { applyFiles, isPermissionError, writerRequest, prepareRequest, relativeManifest, MAX_ENCODED_COMMAND };
