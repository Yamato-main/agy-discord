import type { Attachment, Message, User } from 'discord.js';
import { ChannelType } from 'discord.js';

export const guildTextChannels: readonly ChannelType[] = [ChannelType.GuildText, ChannelType.GuildAnnouncement,
  ChannelType.PublicThread, ChannelType.PrivateThread, ChannelType.AnnouncementThread];

export type DiscordAttachment = Pick<Attachment, 'id' | 'name' | 'url' | 'size' | 'contentType'>;
export interface ContextMessage extends Pick<Message, 'id' | 'channelId' | 'guildId'> {
  partial?: boolean;
  author?: Pick<User, 'id' | 'bot'> & Partial<Pick<User, 'displayName' | 'username'>>;
  member?: { displayName: string } | null;
  webhookId?: string | null;
  createdTimestamp?: number;
  content?: string;
  attachments?: { size: number; values(): IterableIterator<DiscordAttachment> };
}
export type Origin = Readonly<{ channel_id: string; guild_id: string | null; message_id: string }>;
export const HISTORY_LIMIT = 15;
const ROW_BYTES = 2000;

export function isSnowflake(value: string | undefined): value is string {
  return typeof value === 'string' && /^\d{1,20}$/.test(value);
}

export function isPriorMessage(message: ContextMessage | undefined, origin: Origin): message is ContextMessage {
  return Boolean(message && !message.partial && isSnowflake(message.id) &&
    message.channelId === origin.channel_id && message.guildId === origin.guild_id &&
    BigInt(message.id) < BigInt(origin.message_id) && isSnowflake(message.author?.id));
}

export function uniqueHistory(rows: Iterable<ContextMessage>, referenced: ContextMessage | undefined, origin: Origin) {
  const messages = new Map<string, ContextMessage>();
  let seen = 0;
  for (const row of rows) {
    if (seen++ >= HISTORY_LIMIT) break;
    if (isPriorMessage(row, origin)) messages.set(row.id, row);
  }
  if (isPriorMessage(referenced, origin) && !messages.has(referenced.id)) messages.set(referenced.id, referenced);
  return [...messages.values()].sort((a, b) => BigInt(a.id) < BigInt(b.id) ? -1 : 1);
}

export function attachmentName(name: string | null | undefined) {
  const basename = (name ?? '').split(/[/\\]/).at(-1) ?? '';
  return basename.replace(/[^A-Za-z0-9._-]/g, '_').replace(/^\.+/, '').slice(0, 64) || 'attachment';
}

// Each adapter record occupies one physical line. Escape delimiter characters and Unicode line/bidi controls in data.
export function quoteRecord(value: object) {
  return JSON.stringify(value).replace(/"(?:\\.|[^"\\])*"/g, token => token.replace(/[<>\[\]:\u0085\u2028-\u202e\u2066-\u2069]/g,
    char => '\\u' + char.charCodeAt(0).toString(16).padStart(4, '0')));
}

export function attachmentList(message: ContextMessage) {
  return [...(message.attachments?.values() ?? [])].map(({ id, name, url, size, contentType }) => ({ id, name, url, size, contentType }));
}

export function renderHistory(rows: ContextMessage[], ownerId: string, botId?: string) {
  return rows.map(message => {
    const sender = message.author!;
    const role = sender.bot && !message.webhookId && sender.id === botId ? 'ASSISTANT' :
      !sender.bot && !message.webhookId && sender.id === ownerId ? 'OWNER' : 'PARTICIPANT';
    const timestamp = message.createdTimestamp ?? Number((BigInt(message.id) >> 22n) + 1420070400000n);
    const record = {
      role, sender_id: sender.id, display_name: (message.member?.displayName ?? sender.displayName ?? sender.username ?? sender.id).slice(0, 64),
      timestamp: new Date(timestamp).toJSON(), message_id: message.id, text: '',
      attachments: attachmentList(message).slice(0, 10).map(file => ({ id: isSnowflake(file.id) ? file.id : 'invalid',
        name: attachmentName(file.name), size: file.size, mime_type: file.contentType?.match(/^[\w.+-]+\/[\w.+-]+$/)?.[0].slice(0, 48) ?? null })),
    };
    // Reserve room for all message records even when Discord metadata is unusually large.
    while (Buffer.byteLength(quoteRecord(record)) > ROW_BYTES - 6) record.attachments.pop();
    const content = message.content ?? '';
    const chars = Array.from(content.slice(0, ROW_BYTES));
    let low = 0, high = chars.length;
    while (low < high) {
      const mid = Math.ceil((low + high) / 2);
      const candidate = quoteRecord({ ...record, text: chars.slice(0, mid).join('') + '…' });
      if (Buffer.byteLength(candidate) <= ROW_BYTES) low = mid;
      else high = mid - 1;
    }
    const full = quoteRecord({ ...record, text: chars.join('') });
    if (content.length <= ROW_BYTES && Buffer.byteLength(full) <= ROW_BYTES) return full;
    return quoteRecord({ ...record, text: chars.slice(0, low).join('') + (content ? '…' : '') });
  }).join('\n');
}
