import type { Config } from './config.ts';
import type { Stats } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import { constants, lstatSync, realpathSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { attachmentName } from './context.ts';

export const FILE_LIMIT = 20 * 1024 * 1024;
export const REQUEST_LIMIT = 25 * 1024 * 1024;

export class FileError extends Error {
  readonly code: 'file_denied' | 'file_unavailable' | 'file_changed' | 'outside_workspace' | 'file_too_large';
  constructor(code: FileError['code']) { super(code); this.code = code; }
}

export function envFilePaths(args = process.execArgv) {
  return args.flatMap((arg, i) => {
    const flag = /^(--env-file(?:-if-exists)?)(?:=(.*))?$/.exec(arg);
    const path = flag && (flag[2] ?? args[i + 1]);
    return path ? [resolve(path)] : [];
  });
}

function inside(root: string, path: string) {
  const difference = relative(root, path);
  return difference !== '..' && !difference.startsWith('..' + sep) && !isAbsolute(difference);
}

function canonical(path: string): string {
  try { return realpathSync.native(path); }
  catch (error) {
    if (!['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '') || dirname(path) === path) throw error;
    return join(canonical(dirname(path)), basename(path));
  }
}

interface Inspection {
  supplied: string;
  path: string;
  name: string;
  stat: Stats;
  toGuild: boolean;
  limit: number;
}

function matches(a: Stats, b: Stats) {
  return b.isFile() && b.nlink === 1 && a.dev === b.dev && a.ino === b.ino &&
    a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
}

export class FileDisclosure {
  private readonly workspace: string;
  private readonly privatePaths: string[];
  private readonly home: string;

  constructor(config: Pick<Config, 'workspace' | 'stateDir' | 'tokenFile'>, configFiles = envFilePaths(), home = homedir()) {
    this.workspace = realpathSync.native(config.workspace);
    this.home = home;
    const paths = [config.stateDir, ...configFiles, ...['.ssh', '.gnupg', '.aws', '.gemini'].map(name => join(home, name))];
    if (config.tokenFile) paths.push(config.tokenFile);
    // Retain both spellings so a later change to a symlink cannot remove the original protection.
    this.privatePaths = [...new Set(paths.flatMap(path => [resolve(path), canonical(resolve(path))]))];
  }

  private denyPrivate(path: string) {
    if (path.split(sep).some(part => /^\.env/i.test(part))) throw new FileError('file_denied');
    const folded = resolve(path).toLowerCase();
    if (this.privatePaths.some(root => inside(root.toLowerCase(), folded) ||
        inside(canonical(root).toLowerCase(), folded))) throw new FileError('file_denied');
  }

  inspect(supplied: string, toGuild: boolean, limit = FILE_LIMIT): Inspection {
    const expanded = supplied.startsWith('~/') ? `${this.home}/${supplied.slice(2)}` : supplied;
    const absolute = isAbsolute(expanded) ? expanded : `${this.workspace}/${expanded}`;
    try {
      this.denyPrivate(absolute);
      const path = realpathSync.native(absolute);
      this.denyPrivate(path);
      if (toGuild && !inside(this.workspace, path)) throw new FileError('outside_workspace');
      const stat = lstatSync(path);
      if (!stat.isFile() || stat.nlink !== 1) throw new FileError('file_denied');
      // The one-file multipart request has only a short filename, fixed fields and headers.
      if (stat.size > limit || stat.size + 4096 > REQUEST_LIMIT) throw new FileError('file_too_large');
      return { supplied, path, stat, toGuild, limit, name: attachmentName(basename(absolute)) };
    } catch (error) {
      if (error instanceof FileError) throw error;
      throw new FileError('file_unavailable');
    }
  }

  recheck(file: Inspection) {
    let current: Inspection;
    try { current = this.inspect(file.supplied, file.toGuild, file.limit); }
    catch (error) {
      if (error instanceof FileError && error.code !== 'file_unavailable') throw error;
      throw new FileError('file_changed');
    }
    if (current.path !== file.path || !matches(file.stat, current.stat)) throw new FileError('file_changed');
  }

  async open(file: Inspection) {
    this.recheck(file);
    let handle: FileHandle | undefined;
    try {
      handle = await open(file.path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      if (!matches(file.stat, await handle.stat())) throw new FileError('file_changed');
      this.recheck(file);
      return handle;
    } catch (error) {
      await handle?.close();
      if (error instanceof FileError) throw error;
      throw new FileError('file_changed');
    }
  }

  async read(file: Inspection, handle: FileHandle) {
    const bytes = Buffer.alloc(file.stat.size);
    for (let offset = 0; offset < bytes.length;) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) throw new FileError('file_changed');
      offset += bytesRead;
    }
    if (!matches(file.stat, await handle.stat())) throw new FileError('file_changed');
    return bytes;
  }
}
