export interface ReplyMessage { edit(options: ReturnType<typeof messageOptions>): Promise<unknown> }
export interface ReplyChannel { send(options: ReturnType<typeof messageOptions>): Promise<ReplyMessage> }
export const messageOptions = (content: string) => ({ content, allowedMentions: { parse: [] as never[], repliedUser: false } });

export function splitText(text: string, limit = 2000) { return parts(text, 0, limit).map(part => part.content); }

function parts(text: string, offset = 0, limit = 2000) {
  const transitions: { start: number; end: number; fence: {marker: string; header: string} | undefined }[] = [];
  let fence: { marker: string; header: string } | undefined;
  for (const match of text.matchAll(/^ {0,3}(`{3,}|~{3,})([^\n]*)(?:\n|$)/gm)) {
    const [, marker, info] = match as typeof match & [string, string, string];
    if (!fence && marker.length * 2 + info.length + 2 < limit - 16 && !(marker[0] === '`' && info.includes('`'))) {
      fence = { marker, header: marker + info };
    } else if (fence && marker[0] === fence.marker[0] && marker.length >= fence.marker.length && !info.trim()) {
      fence = undefined;
    } else continue;
    transitions.push({ start: match.index, end: match.index + match[0].length, fence });
  }
  const stateAt = (end: number) => transitions.findLast(t => t.end <= end)?.fence;
  const chunks = [];
  let start = offset;
  while (start < text.length) {
    const open = stateAt(start);
    const prefix = open ? open.header + '\n' : '';
    let end = Math.min(text.length, start + limit - prefix.length);
    let suffix;
    for (;;) {
      const splitFence = transitions.find(t => t.start < end && t.end > end && t.start > start);
      if (splitFence) end = splitFence.start;
      if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1]!)) end--;
      const current = stateAt(end);
      suffix = current ? '\n' + current.marker : '';
      if (prefix.length + end - start + suffix.length <= limit) break;
      end -= prefix.length + end - start + suffix.length - limit;
    }
    if (end < text.length) {
      const newline = text.lastIndexOf('\n', end - 1) + 1;
      if (newline > start) end = newline;
      const current = stateAt(end);
      suffix = current ? '\n' + current.marker : '';
    }
    if (end <= start) throw new Error('Cannot split this response safely.');
    chunks.push({ content: prefix + text.slice(start, end) + suffix, end });
    start = end;
  }
  return chunks;
}

export class TextStream {
  declare channel: ReplyChannel; declare intervalMs: number; declare text: string;
  declare messages: {message: ReplyMessage; content: string}[]; declare committed: number; declare offset: number;
  declare finished?: boolean; declare error?: unknown; declare dirty?: boolean;
  declare running?: Promise<void>; declare timer?: ReturnType<typeof setTimeout>;
  constructor(channel: ReplyChannel, intervalMs = 1250) {
    this.channel = channel;
    this.intervalMs = intervalMs;
    this.text = '';
    this.messages = [];
    this.committed = 0; this.offset = 0;
  }
  append(text: string) {
    if (this.finished || this.error) return;
    this.text += text;
    this.dirty = true;
    if (!this.running && !this.timer && this.text.trim()) {
      if (!this.messages.length) this.flush();
      else this.schedule();
    }
  }
  schedule() {
    if (!this.finished && !this.timer) this.timer = setTimeout(() => { this.timer = undefined; this.flush(); }, this.intervalMs);
  }
  flush() {
    this.dirty = false;
    const snapshot = this.text;
    this.running = this.publish(snapshot).catch(error => { this.error = error; }).finally(() => {
      this.running = undefined;
      if (this.dirty && !this.error) this.schedule();
    });
  }
  async publish(text: string) {
    const chunks = parts(text, this.offset);
    for (let i = 0; i < chunks.length; i++) {
      const content = chunks[i]!.content.trim() ? chunks[i]!.content : '\u200B';
      const previous = this.messages[this.committed + i];
      if (!previous) this.messages.push({ message: await this.channel.send(messageOptions(content)), content });
      else if (previous.content !== content) {
        await previous.message.edit(messageOptions(content)); previous.content = content;
      }
    }
    if (chunks.length > 1) this.offset = chunks.at(-2)!.end;
    this.committed = Math.max(0, this.messages.length - 1);
  }
  async finish() {
    this.finished = true;
    clearTimeout(this.timer); this.timer = undefined;
    await this.running;
    if (this.dirty && !this.error && this.text.trim()) { this.flush(); await this.running; }
    if (this.error) throw this.error;
  }
}
