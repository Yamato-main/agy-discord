import { DatabaseSync } from 'node:sqlite';
import { chmodSync, closeSync, fstatSync, lstatSync, mkdirSync, openSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export type LedgerStatus = 'queued' | 'submitted' | 'completed' | 'uncertain' | 'interrupted' | 'delivery_failed';
export type DeliveryTool = 'discord_dm_owner' | 'discord_send_file';
type DeliveryOutcome = 'confirmed' | 'rejected' | 'uncertain';

export class State {
  declare lockPath: string; declare lock: number | undefined; declare lockInode: number; declare db: DatabaseSync;
  constructor({ stateDir, ownerId, workspace }: { stateDir: string; ownerId: string; workspace: string }) {
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    const dir = lstatSync(stateDir);
    if (!dir.isDirectory() || dir.mode & 0o077 || (process.getuid && dir.uid !== process.getuid())) {
      throw new Error('State directory must be an owner-only directory (mode 700).');
    }
    this.lockPath = join(stateDir, 'application.lock');
    try { this.lock = openSync(this.lockPath, 'wx', 0o600); }
    catch { throw new Error('State directory is locked. If a previous process crashed, verify it has stopped before removing application.lock.'); }
    this.lockInode = fstatSync(this.lock).ino;
    writeFileSync(this.lock, `${process.pid}\n`);
    try {
      const path = join(stateDir, 'bridge.sqlite');
      try { if (!lstatSync(path).isFile()) throw new Error('Ledger must be a regular file.'); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
      this.db = new DatabaseSync(path);
      chmodSync(path, 0o600);
      this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
        CREATE TABLE IF NOT EXISTS metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS inputs (id TEXT PRIMARY KEY, channel_id TEXT NOT NULL,
          status TEXT NOT NULL CHECK(status IN ('queued','submitted','completed','uncertain','interrupted','delivery_failed')));
        CREATE TABLE IF NOT EXISTS discord_deliveries (id INTEGER PRIMARY KEY, tool TEXT NOT NULL,
          channel_id TEXT NOT NULL, origin_message_id TEXT, discord_message_id TEXT,
          status TEXT NOT NULL CHECK(status IN ('submitted','confirmed','rejected','uncertain')));`);
      for (const [key, value] of [['owner_id', ownerId], ['workspace', workspace]] as const) {
        const saved = this.db.prepare('SELECT value FROM metadata WHERE key=?').get(key)?.value;
        if (saved !== undefined && saved !== value) throw new Error('Ledger owner/workspace binding differs from configuration.');
        this.db.prepare('INSERT OR IGNORE INTO metadata VALUES (?,?)').run(key, value);
      }
      this.db.exec('BEGIN IMMEDIATE');
      const recovered = this.db.prepare("UPDATE inputs SET status=CASE status WHEN 'queued' THEN 'interrupted' ELSE 'uncertain' END WHERE status IN ('queued','submitted')").run().changes;
      if (recovered) this.db.prepare("INSERT OR REPLACE INTO metadata VALUES ('recovery_notice',?)").run(String(this.recovered + (recovered as number)));
      this.db.exec("UPDATE discord_deliveries SET status='uncertain' WHERE status='submitted'; COMMIT");
    } catch (error) { this.close(); throw error; }
  }

  get sessionId() {
    const value = this.db.prepare("SELECT value FROM metadata WHERE key='session_id'").get()?.value as string | undefined;
    if (value !== undefined && !value.trim()) throw new Error('Saved native session ID is invalid.');
    return value;
  }
  bindBot(id: string) {
    const previous = this.db.prepare("SELECT value FROM metadata WHERE key='bot_id'").get()?.value;
    if (previous !== undefined && previous !== id) throw new Error('Ledger belongs to another Discord bot. Use a separate state directory for a new conversation.');
    this.db.prepare("INSERT OR IGNORE INTO metadata VALUES ('bot_id',?)").run(id);
  }
  get recovered() { return Number(this.db.prepare("SELECT value FROM metadata WHERE key='recovery_notice'").get()?.value ?? 0); }
  acknowledgeRecovery() { this.db.prepare("DELETE FROM metadata WHERE key='recovery_notice'").run(); }
  saveSession(id: string) {
    if (typeof id !== 'string' || !id.trim()) throw new Error('Native session ID is missing.');
    if (this.sessionId && this.sessionId !== id) throw new Error('Refusing to replace the saved native conversation.');
    this.db.prepare("INSERT OR IGNORE INTO metadata VALUES ('session_id',?)").run(id);
  }
  claim(id: string, channelId: string) {
    return this.db.prepare("INSERT OR IGNORE INTO inputs VALUES (?,?,'queued')").run(id, channelId).changes === 1;
  }
  setStatus(id: string, status: LedgerStatus) { this.db.prepare('UPDATE inputs SET status=? WHERE id=?').run(status, id); }
  status(id: string) { return this.db.prepare('SELECT status FROM inputs WHERE id=?').get(id)?.status as LedgerStatus | undefined; }
  beginDelivery(tool: DeliveryTool, channelId: string, originId?: string) {
    return this.db.prepare("INSERT INTO discord_deliveries (tool, channel_id, origin_message_id, status) VALUES (?,?,?,'submitted')")
      .run(tool, channelId, originId ?? null).lastInsertRowid;
  }
  finishDelivery(id: number | bigint, outcome: DeliveryOutcome, messageId?: string) {
    this.db.prepare("UPDATE discord_deliveries SET status=?, discord_message_id=? WHERE id=? AND status='submitted'")
      .run(outcome, messageId ?? null, id);
  }
  close({ keepLock = false } = {}) {
    this.db?.close(); this.db = undefined!;
    if (this.lock !== undefined) {
      closeSync(this.lock); this.lock = undefined;
      try { if (!keepLock && lstatSync(this.lockPath).ino === this.lockInode) unlinkSync(this.lockPath); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    }
  }
}
