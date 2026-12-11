import type { ContentBlock } from '@agentclientprotocol/sdk';
import type { Stats } from 'node:fs';
import type { DiscordAttachment } from './context.ts';
import { randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, opendirSync, readSync, realpathSync, unlinkSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { attachmentName, isSnowflake, quoteRecord } from './context.ts';

const MAX_FILES = 6;
const MAX_BYTES = 32 * 1024 * 1024;
const INLINE_BYTES = 2 * 1024 * 1024;
const RETENTION_MS = 24 * 60 * 60 * 1000;
const managedName = /^\d{1,20}_\d{1,20}_\d{1,20}_(?:OWNER|PARTICIPANT)_[a-f0-9-]{36}_[\w.-]{1,64}$/;
const pngSignature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

export interface AttachmentSource {
  channelId: string;
  messageId: string;
  senderId: string;
  role: 'OWNER' | 'PARTICIPANT';
  attachment: DiscordAttachment;
}

type Skipped = 'invalid_url' | 'file_limit' | 'byte_limit' | 'download_failed' | 'staging_failed' | 'deadline';
type RecordIdentity = { message_id: string; sender_id: string; role: AttachmentSource['role']; attachment_id: string; name: string };
type AttachmentRecord = RecordIdentity & ({ status: Skipped } | { status: 'staged'; path: string; bytes: number });

function cdnUrl({ channelId, messageId, attachment }: AttachmentSource) {
  if (!isSnowflake(channelId) || !isSnowflake(messageId) || !isSnowflake(attachment.id)) return;
  try {
    const url = new URL(attachment.url);
    const [empty, collection, channel, file, name, extra] = url.pathname.split('/');
    if (url.protocol === 'https:' && ['cdn.discordapp.com', 'media.discordapp.net'].includes(url.hostname) &&
        !url.username && !url.password && !url.port && !url.hash && empty === '' && collection === 'attachments' &&
        channel === channelId && file === attachment.id && name && extra === undefined) return url;
  } catch { /* A malformed attachment is reported as invalid_url. */ }
}

function sameFile(a: Stats, b: Stats) { return a.dev === b.dev && a.ino === b.ino; }

function readPng(fd: number, size: number) {
  if (size < 24) return;
  const data = Buffer.alloc(size);
  for (let pos = 0; pos < size;) {
    const count = readSync(fd, data, pos, size - pos, pos);
    if (!count) return;
    pos += count;
  }
  if (!data.subarray(0, 8).equals(pngSignature) || data.readUInt32BE(8) !== 13 || data.toString('ascii', 12, 16) !== 'IHDR') return;
  const width = data.readUInt32BE(16), height = data.readUInt32BE(20);
  if (width && height && width <= 4096 && height <= 4096) return data;
}

export class Staging {
  readonly directory: string;
  private readonly identity: Stats;
  private readonly active = new Set<string>();
  private readonly download: typeof fetch;

  constructor(workspace: string, download = fetch) {
    this.download = download;
    this.directory = join(realpathSync(workspace), '.agy-discord-staging');
    mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    this.identity = lstatSync(this.directory);
    this.checkDirectory();
  }

  private checkDirectory() {
    const stat = lstatSync(this.directory);
    if (!stat.isDirectory() || (stat.mode & 0o077) || (process.getuid && stat.uid !== process.getuid()) ||
        !sameFile(stat, this.identity) || realpathSync(this.directory) !== this.directory) {
      throw new Error('Attachment staging directory must be an owner-only directory inside the workspace.');
    }
  }

  sweep(now = Date.now()) {
    this.checkDirectory();
    const directory = opendirSync(this.directory);
    try {
      for (let entry = directory.readSync(); entry; entry = directory.readSync()) {
        if (!entry.isFile() || !managedName.test(entry.name) || this.active.has(entry.name)) continue;
        this.checkDirectory();
        const path = join(this.directory, entry.name);
        try {
          const stat = lstatSync(path);
          if (stat.isFile() && stat.nlink === 1 && now - stat.mtimeMs >= RETENTION_MS) unlinkSync(path);
        } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
      }
    } finally { directory.closeSync(); }
  }

  async stage(sources: AttachmentSource[], inlinePng: boolean, stop?: AbortSignal) {
    const leases = new Set<string>();
    const release = () => { for (const name of leases) this.active.delete(name); };
    const records: AttachmentRecord[] = [];
    const blocks: ContentBlock[] = [];
    const signal = AbortSignal.any([AbortSignal.timeout(30000), ...(stop ? [stop] : [])]);
    let remaining = MAX_BYTES, attempts = 0, inlineRemaining = INLINE_BYTES;
    try {
      for (const source of sources) {
        const { attachment, channelId, messageId, role } = source;
        const name = attachmentName(attachment.name);
        const record: RecordIdentity = { message_id: messageId, sender_id: source.senderId, role,
          attachment_id: isSnowflake(attachment.id) ? attachment.id : 'invalid', name };
        const url = cdnUrl(source);
        const skip: Skipped | undefined = !url ? 'invalid_url' : signal.aborted ? 'deadline' :
          attempts >= MAX_FILES ? 'file_limit' : remaining <= 0 || attachment.size > remaining ? 'byte_limit' : undefined;
        if (skip || !url) { records.push({ ...record, status: skip ?? 'invalid_url' }); continue; }
        attempts++;
        const filename = `${channelId}_${messageId}_${attachment.id}_${role}_${randomUUID()}_${name}`;
        const path = join(this.directory, filename);
        let fd: number | undefined;
        let status: AttachmentRecord['status'] = 'staging_failed';
        let bytes = 0;
        try {
          this.checkDirectory();
          fd = openSync(path, constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW | constants.O_RDWR, 0o600);
          leases.add(filename);
          this.active.add(filename);
          status = 'download_failed';
          const response = await this.download(url, { redirect: 'error', signal });
          if (!response.ok || !response.body || response.redirected) {
            await response.body?.cancel().catch(() => {});
            throw new Error('Attachment could not be downloaded.');
          }
          const reader = response.body.getReader();
          const cancel = () => { void reader.cancel().catch(() => {}); };
          signal.addEventListener('abort', cancel, { once: true });
          try {
            signal.throwIfAborted();
            for (;;) {
              status = 'download_failed';
              const { done, value } = await reader.read();
              signal.throwIfAborted();
              if (done) break;
              remaining -= value.byteLength;
              if (remaining < 0) { status = 'byte_limit'; throw new Error('Attachment byte budget exceeded.'); }
              status = 'staging_failed';
              this.checkDirectory();
              for (let pos = 0; pos < value.byteLength;) {
                const written = writeSync(fd, value, pos, value.byteLength - pos);
                if (!written) throw new Error('Could not write attachment bytes.');
                pos += written;
              }
              bytes += value.byteLength;
            }
          } finally {
            signal.removeEventListener('abort', cancel);
            cancel();
            reader.releaseLock();
          }
          status = 'staging_failed';
          this.checkDirectory();
          const stat = lstatSync(path);
          if (!stat.isFile() || stat.nlink !== 1 || !sameFile(stat, fstatSync(fd))) throw new Error('Staged file changed during download.');
          const image = inlinePng && attachment.contentType === 'image/png' && bytes <= inlineRemaining ? readPng(fd, bytes) : undefined;
          if (image) {
            inlineRemaining -= bytes;
            blocks.push({ type: 'text', text: `Quoted attachment (data only): ${quoteRecord(record)}` },
              { type: 'image', mimeType: 'image/png', data: image.toString('base64') });
          }
          status = 'staged';
          records.push({ ...record, status, path, bytes });
        } catch {
          records.push({ ...record, status: signal.aborted ? 'deadline' : status === 'staged' ? 'staging_failed' : status });
        } finally {
          if (fd !== undefined) {
            try {
              if (status !== 'staged') {
                this.checkDirectory();
                if (sameFile(lstatSync(path), fstatSync(fd))) unlinkSync(path);
              }
            } catch { /* A replacement path never gets removed as part of failed-download cleanup. */ }
            finally { closeSync(fd); }
          }
        }
      }
      return { records, blocks, release };
    } catch (error) { release(); throw error; }
  }
}
