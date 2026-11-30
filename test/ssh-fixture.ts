import ssh2, { type Connection, type SFTPWrapper, type Attributes } from 'ssh2';
import { spawn, execFile, type ChildProcess } from 'node:child_process';
import { constants, type Stats } from 'node:fs';
import { promisify } from 'node:util';
import { mkdtemp, mkdir, readFile, writeFile, rm, realpath, stat, lstat, open, chmod, utimes, readdir, type FileHandle } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { isInside } from '../src/coders/rules.js';
import { createServer } from 'node:http';
import type { Writable } from 'node:stream';

const exec = promisify(execFile);
const { Server, utils } = ssh2;
const attributes = (info: Stats): Attributes => ({ mode: info.mode, size: info.size, uid: info.uid, gid: info.gid,
  atime: Math.floor(info.atimeMs / 1000), mtime: Math.floor(info.mtimeMs / 1000) });
/** `flagsToString` only matches the exact flag sets Node emits, but OpenSSH's scp opens with WRITE|CREAT (no TRUNC). */
function openMode(flags: number): number | undefined {
  const { READ, WRITE, APPEND, CREAT, TRUNC, EXCL } = utils.sftp.OPEN_MODE;
  const read = (flags & READ) !== 0, write = (flags & WRITE) !== 0;
  if (!read && !write) return undefined;
  let mode = read && write ? constants.O_RDWR : write ? constants.O_WRONLY : constants.O_RDONLY;
  if (flags & APPEND) mode |= constants.O_APPEND;
  if (flags & CREAT) mode |= constants.O_CREAT;
  if (flags & TRUNC) mode |= constants.O_TRUNC;
  if (flags & EXCL) mode |= constants.O_EXCL;
  return mode;
}

/** Test-only loopback SSH/SFTP. Production code invokes native ssh/scp and never imports this module. */
export async function sshFixture() {
  const root = await mkdtemp(join(tmpdir(), 'nexus-ssh-fixture-'));
  const remoteRoot = join(root, 'application'); await mkdir(remoteRoot);
  await exec('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', join(root, 'host')]);
  await exec('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', join(root, 'user')]);
  const userKey = utils.parseKey(await readFile(join(root, 'user.pub')));
  if (userKey instanceof Error || Array.isArray(userKey)) throw new Error('Fixture key generation failed');
  const commands: string[] = [], uploads: string[] = [], errors: string[] = [];
  const protocols = new Set<string>();
  const connections = new Set<Connection>(), processes = new Set<ChildProcess>(), handles = new Set<FileHandle>();
  let dropContaining: string | undefined;
  const checkedPath = (path: string) => {
    const absolute = path.startsWith('/') ? resolve(path) : resolve(remoteRoot, path);
    if (!isInside(remoteRoot, absolute)) throw new Error('Fixture path escaped');
    return absolute;
  };
  const sftp = (stream: SFTPWrapper) => {
    protocols.add('sftp');
    let nextHandle = 1;
    const files = new Map<number, FileHandle>();
    const fail = (id: number, error: unknown) => stream.status(id, (error as NodeJS.ErrnoException).code === 'ENOENT' ? 2 : 4);
    const handleOf = (handle: Buffer) => { const file = handle.length === 4 ? files.get(handle.readUInt32BE()) : undefined;
      if (!file) throw new Error('Invalid SFTP handle'); return file; };
    stream.on('REALPATH', (id: number, path: string) => { void realpath(checkedPath(path)).then(async path => stream.name(id, [{ filename: path, longname: path, attrs: attributes(await stat(path)) }])).catch(error => fail(id, error)); });
    for (const method of ['STAT', 'LSTAT']) stream.on(method, (id: number, path: string) => {
      void (method === 'STAT' ? stat(checkedPath(path)) : lstat(checkedPath(path))).then(info => stream.attrs(id, attributes(info)), error => fail(id, error));
    });
    stream.on('OPEN', (id: number, path: string, flags: number, attrs: Attributes) => {
      const mode = openMode(flags);
      if (mode === undefined) { stream.status(id, 4); return; }
      void open(checkedPath(path), mode, attrs.mode ?? 0o644).then(file => {
        const ordinal = nextHandle++; files.set(ordinal, file); handles.add(file); uploads.push(path);
        const handle = Buffer.alloc(4); handle.writeUInt32BE(ordinal); stream.handle(id, handle);
      }, error => fail(id, error));
    });
    stream.on('WRITE', (id: number, handle: Buffer, offset: number, data: Buffer) => {
      void handleOf(handle).write(data, 0, data.length, offset).then(() => stream.status(id, 0), error => fail(id, error));
    });
    stream.on('READ', (id: number, handle: Buffer, offset: number, length: number) => {
      const buffer = Buffer.alloc(Math.min(length, 64 * 1024));
      void handleOf(handle).read(buffer, 0, buffer.length, offset).then(({ bytesRead }) => bytesRead ? stream.data(id, buffer.subarray(0, bytesRead)) : stream.status(id, 1), error => fail(id, error));
    });
    stream.on('CLOSE', (id: number, handle: Buffer) => {
      const file = handleOf(handle); files.delete(handle.readUInt32BE()); handles.delete(file);
      void file.close().then(() => stream.status(id, 0), error => fail(id, error));
    });
    stream.on('FSTAT', (id: number, handle: Buffer) => { void handleOf(handle).stat().then(info => stream.attrs(id, attributes(info)), error => fail(id, error)); });
    const change = async (path: string, attrs: Attributes) => {
      if (attrs.mode !== undefined) await chmod(path, attrs.mode);
      if (attrs.atime !== undefined && attrs.mtime !== undefined) await utimes(path, attrs.atime, attrs.mtime);
    };
    stream.on('SETSTAT', (id: number, path: string, attrs: Attributes) => { void change(checkedPath(path), attrs).then(() => stream.status(id, 0), error => fail(id, error)); });
    stream.on('FSETSTAT', (id: number, handle: Buffer, attrs: Attributes) => {
      const file = handleOf(handle);
      void (async () => { if (attrs.mode !== undefined) await file.chmod(attrs.mode); if (attrs.atime !== undefined && attrs.mtime !== undefined) await file.utimes(attrs.atime, attrs.mtime); })()
        .then(() => stream.status(id, 0), error => fail(id, error));
    });
    stream.on('EXTENDED', (id: number) => stream.status(id, 8));
    stream.on('error', (error: Error) => errors.push(String(error)));
    // OpenSSH's scp (which uses the sftp subsystem since 9.0) fails the transfer when the channel
    // closes without an exit status. `SFTPWrapper.end()` only half-closes, and ssh2 offers no
    // server API for a status on a subsystem channel, so send it on the underlying protocol.
    stream.on('end', () => {
      const channel = stream as unknown as { outgoing: { id: number; state: string }; _protocol: { exitStatus(id: number, status: number): void } };
      if (channel.outgoing.state === 'open') channel._protocol.exitStatus(channel.outgoing.id, 0);
      stream.end();
    });
    stream.on('close', () => { for (const file of files.values()) { handles.delete(file); void file.close().catch(() => {}); } files.clear(); });
  };
  const server = new Server({ hostKeys: [await readFile(join(root, 'host'))] }, connection => {
    connections.add(connection);
    connection.on('authentication', context => {
      if (context.method === 'publickey' && context.username === 'nexus-fixture' && context.key.data.equals(userKey.getPublicSSH())
        && (!context.signature || !!context.blob && userKey.verify(context.blob, context.signature, context.hashAlgo) === true)) context.accept();
      else context.reject();
    });
    connection.on('ready', () => connection.on('session', accept => {
      const session = accept();
      session.on('sftp', accept => sftp(accept()));
      session.on('exec', (accept, _reject, info) => {
        commands.push(info.command); const stream = accept();
        const child = spawn('/bin/sh', ['-c', info.command], { cwd: remoteRoot, env: { PATH: process.env.PATH, LANG: 'C.UTF-8' }, detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
        processes.add(child); stream.pipe(child.stdin!); child.stdout!.pipe(stream, { end: false }); child.stderr!.pipe(stream.stderr as Writable, { end: false });
        const kill = () => { if (child.exitCode === null && child.signalCode === null) try { process.kill(-child.pid!, 'SIGTERM'); } catch {} };
        stream.on('close', kill);
        child.on('error', error => errors.push(String(error)));
        child.on('close', code => { void (async () => {
          processes.delete(child);
          if (/^scp\b/.test(info.command) && / -[a-z]*t[a-z]*(?: |$)/.test(info.command) && code === 0) {
            protocols.add('scp');
            const destination = checkedPath(info.command.split(/\s+/).at(-1)!.replace(/^['"]|['"]$/g, ''));
            const uploaded = async (path: string): Promise<void> => {
              const info = await lstat(path);
              if (info.isFile()) { if (!uploads.includes(path)) uploads.push(path); }
              else if (info.isDirectory()) for (const entry of await readdir(path)) if (!entry.startsWith('.nexus')) await uploaded(join(path, entry));
            };
            await uploaded(destination);
          }
          if (dropContaining && info.command.includes(dropContaining)) { dropContaining = undefined; connection.end(); stream.destroy(); return; }
          if (!stream.destroyed) { stream.exit(code ?? 255); stream.end(); }
        })().catch(error => { errors.push(String(error)); if (!stream.destroyed) { stream.exit(255); stream.end(); } }); });
      });
    }));
    connection.on('error', error => errors.push(String(error)));
    connection.on('close', () => connections.delete(connection));
  });
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', () => resolve()); });
  const address = server.address(); if (!address || typeof address === 'string') throw new Error('Fixture SSH address missing');
  const hostPublic = (await readFile(join(root, 'host.pub'), 'utf8')).trim().split(' ').slice(0, 2).join(' ');
  const knownHosts = join(root, 'known_hosts'), configFile = join(root, 'config');
  await writeFile(knownHosts, `[127.0.0.1]:${address.port} ${hostPublic}\n`, { mode: 0o600 });
  await writeFile(configFile, `Host nexus-deploy-fixture\n  HostName 127.0.0.1\n  Port ${address.port}\n  User nexus-fixture\n  IdentityFile ${join(root, 'user')}\n  IdentitiesOnly yes\n  IdentityAgent none\n  UserKnownHostsFile ${knownHosts}\n`, { mode: 0o600 });
  // Like an existing nginx site: start.sh publishes the selected bytes into its public directory.
  const web = createServer(async (_request, response) => {
    const content = await readFile(join(remoteRoot, 'public', 'index.html')).catch(() => undefined);
    response.writeHead(content ? 200 : 503, { 'Content-Type': 'text/html; charset=utf-8' }); response.end(content ?? 'No application published');
  });
  await new Promise<void>(resolve => web.listen(0, '127.0.0.1', () => resolve()));
  const webAddress = web.address(); if (!webAddress || typeof webAddress === 'string') throw new Error('Fixture web address missing');
  return { root, remoteRoot, configFile, port: address.port, commands, uploads, errors, protocols, healthUrl: `http://127.0.0.1:${webAddress.port}/`,
    dropAfter: (marker: string) => { dropContaining = marker; },
    async close() {
      for (const connection of connections) connection.end();
      for (const child of processes) try { process.kill(-child.pid!, 'SIGTERM'); } catch {}
      await Promise.allSettled([...processes].map(child => new Promise<void>(resolve => child.once('close', () => resolve()))));
      await Promise.allSettled([...handles].map(file => file.close()));
      await new Promise<void>(resolve => server.close(() => resolve()));
      await new Promise<void>(resolve => web.close(() => resolve()));
      await rm(root, { recursive: true, force: true });
    } };
}
