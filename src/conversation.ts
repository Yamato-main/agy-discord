import type { Message, User } from 'discord.js';
import type { State } from './state.ts';
import type { Native } from './native.ts';
import type { PermissionPolicy } from './permissions.ts';
import type { RequestPermissionRequest } from '@agentclientprotocol/sdk';
import type { ReplyChannel } from './output.ts';
export interface ReferencedMessage extends Pick<Message, 'id' | 'channelId' | 'guildId'> { partial?: boolean; author?: Pick<User, 'id' | 'bot'>; webhookId?: string | null }
export interface InputChannel extends ReplyChannel { type: number; messages?: { cache: { get(id: string): ReferencedMessage | undefined }; fetch(options: {message: string; cache: boolean}): Promise<ReferencedMessage | undefined> } }
export interface OwnerMessage extends Pick<Message, 'id' | 'channelId' | 'guildId' | 'content'> { type?: number; channel: InputChannel; author?: Pick<User, 'id' | 'bot'>; webhookId?: string | null; mentions?: {users?: {has(id: string): boolean}}; reference?: {type?: number; messageId?: string; channelId?: string; guildId?: string} | null; attachments?: {size: number} }
interface Input { id: string; guildId: string | null; channelId: string; content: string; channel: InputChannel; hasAttachments: boolean; reference?: {messageId: string} | false; replyVerified?: boolean }
interface ConversationOptions { ownerId: string; guildId?: string; botId?: string; state: State; native: { prompt(text: string): Promise<unknown> }; permissionPolicy?: PermissionPolicy; onFatal?: () => void }
import { ChannelType, MessageType, MessageReferenceType } from 'discord.js';
import { TextStream, messageOptions } from './output.ts';

export function isOwnerDM(message: OwnerMessage, ownerId: string) {
  return message.guildId === null && message.channel?.type === ChannelType.DM &&
    message.author?.id === ownerId && !message.author.bot && !message.webhookId;
}

export class Conversation {
  declare ownerId: string; declare guildId?: string; declare botId?: string; declare state: State;
  declare native: { prompt(text: string): Promise<unknown> }; declare permissionPolicy: PermissionPolicy; declare onFatal: () => void;
  declare tail: Promise<unknown>; declare stopped?: boolean; declare active?: {output: TextStream; permissionDenied: boolean};
  constructor({ ownerId, guildId, botId, state, native, permissionPolicy = () => 'deny', onFatal = () => {} }: ConversationOptions) {
    Object.assign(this, { ownerId, guildId, botId, state, native, permissionPolicy, onFatal });
    this.tail = Promise.resolve();
  }
  accept(message: OwnerMessage) {
    const serverInput = Boolean(this.guildId && this.botId && message.guildId === this.guildId &&
      message.author?.id === this.ownerId && !message.author.bot && !message.webhookId &&
      [ChannelType.GuildText, ChannelType.GuildAnnouncement, ChannelType.PublicThread, ChannelType.PrivateThread, ChannelType.AnnouncementThread].includes(message.channel?.type));
    const mentioned = serverInput && message.mentions?.users?.has(this.botId!) && new RegExp(`<@!?${this.botId}>`).test(message.content);
    const reference = message.reference;
    const reply = serverInput && message.type === MessageType.Reply && reference &&
      (reference.type === undefined || reference.type === MessageReferenceType.Default) &&
      /^\d+$/.test(reference.messageId ?? '') && reference.channelId === message.channelId &&
      (reference.guildId === undefined || reference.guildId === message.guildId);
    if (this.stopped || !(isOwnerDM(message, this.ownerId) || mentioned || reply)) return Promise.resolve(false);
    if (!/^\d+$/.test(message.id) || !/^\d+$/.test(message.channelId)) return Promise.resolve(false);
    try { if (!this.state.claim(message.id, message.channelId)) return Promise.resolve(false); }
    catch { this.stop(); this.onFatal(); return Promise.resolve(false); }
    const input: Input = { id: message.id, guildId: message.guildId, channelId: message.channelId, content: message.content,
      channel: message.channel, hasAttachments: Boolean(message.attachments?.size),
      reference: reply && !mentioned ? { messageId: reference!.messageId! } : undefined };
    const cached = input.reference && message.channel.messages?.cache.get((input.reference as {messageId: string}).messageId);
    if (cached && !cached.partial) input.replyVerified = this.isBotReference(cached, input);
    const task = this.tail.then(() => this.run(input));
    this.tail = task.catch(() => { this.stop(); this.onFatal(); });
    return this.tail;
  }
  isBotReference(target: ReferencedMessage | undefined, input: Input) {
    return Boolean(target && !target.partial && target.id === (input.reference as {messageId: string}).messageId &&
      target.channelId === input.channelId && target.guildId === input.guildId &&
      target.author?.id === this.botId && target.author!.bot && !target.webhookId);
  }
  async replyToBot(input: Input) {
    if (input.replyVerified !== undefined) return input.replyVerified;
    let timer;
    try {
      const target = await Promise.race([
        input.channel.messages!.fetch({ message: (input.reference as {messageId: string}).messageId, cache: false }),
        new Promise<ReferencedMessage | undefined>(resolve => { timer = setTimeout(() => resolve(undefined), 15000); timer.unref(); }),
      ]);
      return this.isBotReference(target, input);
    } catch { return false; }
    finally { clearTimeout(timer); }
  }
  async run(message: Input) {
    if (this.stopped) { this.state.setStatus(message.id, 'interrupted'); return; }
    // Resolve inside the existing queue so a later input cannot overtake this reply.
    if (message.reference && (!await this.replyToBot(message) || this.stopped)) {
      this.state.setStatus(message.id, 'interrupted'); return;
    }
    const { id, content, channel } = message;
    if (!content?.trim() || content.length > 4000 || message.hasAttachments) {
      this.state.setStatus(id, 'interrupted');
      await channel.send(messageOptions('This milestone accepts text-only messages up to 4,000 characters. Send the text again without attachments.'));
      return;
    }
    const output = new TextStream(channel);
    this.active = { output, permissionDenied: false };
    let completed = false;
    try {
      // Persist before the RPC write. An error from this point cannot justify a second submission.
      this.state.setStatus(id, 'submitted');
      await this.native.prompt(`Audience: ${message.guildId ? 'a shared Discord server channel; other members can read the reply. Do not disclose private DM content unless the owner explicitly requests it here.' : "the configured owner's one-to-one Discord DM."}\nOrigin: ${JSON.stringify({ channel_id: message.channelId, guild_id: message.guildId, message_id: id })}\n\nOwner message:\n${content}`);
      completed = true;
      if (this.active.permissionDenied) output.append('\n\nThe requested operation could not proceed with this adapter\'s approval: its permission request was rejected.');
      if (!output.text.trim()) output.append('Agy finished without visible assistant text.');
      await output.finish();
      this.state.setStatus(id, 'completed');
    } catch {
      this.state.setStatus(id, completed ? 'delivery_failed' : 'uncertain');
      this.stop();
      await output.finish().catch(() => {});
      await channel.send(messageOptions(completed ?
        'Agy completed, but Discord delivery could not be confirmed. The input and response will not be retried.' :
        'The Agy connection was interrupted. This input has an uncertain outcome and will not be retried. Restart the application to resume the saved conversation.')).catch(() => {});
      this.onFatal();
    } finally { this.active = undefined; }
  }
  onText(text: string) { this.active?.output.append(text); }
  requestPermission(params: RequestPermissionRequest) { return !this.stopped && this.active ? this.permissionPolicy(params) : 'deny'; }
  onPermission() { if (this.active) this.active.permissionDenied = true; }
  stop() { this.stopped = true; }
  idle() { return this.tail; }
}
