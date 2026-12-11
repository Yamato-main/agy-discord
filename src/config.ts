import { accessSync, constants, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';

export function loadConfig(env: NodeJS.ProcessEnv = process.env) {
  const ownerId = env.DISCORD_OWNER_ID!;
  if (!/^[1-9]\d{0,19}$/.test(ownerId ?? '') || BigInt(ownerId!) > 18446744073709551615n) {
    throw new Error('DISCORD_OWNER_ID must be a Discord user ID.');
  }
  const guildId = env.DISCORD_GUILD_ID || undefined;
  if (guildId && (!/^[1-9]\d{0,19}$/.test(guildId) || BigInt(guildId) > 18446744073709551615n)) {
    throw new Error('DISCORD_GUILD_ID must be a Discord server ID.');
  }
  function localPath(key: string, kind: string) {
    const value = env[key];
    if (!value || !isAbsolute(value)) throw new Error(`${key} must be an absolute path.`);
    try {
      const stat = statSync(value);
      if (!(kind === 'directory' ? stat.isDirectory() : stat.isFile())) throw new Error();
      if (key === 'AGY_EXECUTABLE') accessSync(value, constants.X_OK);
      return realpathSync(value);
    } catch { throw new Error(`${key} must name an accessible ${kind}.`); }
  }
  const workspace = localPath('AGY_WORKSPACE', 'directory');
  const agy = localPath('AGY_EXECUTABLE', 'executable file');
  if (Boolean(env.DISCORD_TOKEN) === Boolean(env.DISCORD_TOKEN_FILE)) {
    throw new Error('Supply exactly one of DISCORD_TOKEN_FILE or DISCORD_TOKEN locally.');
  }
  let token = env.DISCORD_TOKEN;
  let tokenFile;
  if (env.DISCORD_TOKEN_FILE) {
    const path = localPath('DISCORD_TOKEN_FILE', 'file');
    tokenFile = path;
    if (statSync(path).mode & 0o077) throw new Error('DISCORD_TOKEN_FILE must be owner-only (chmod 600).');
    try { token = readFileSync(path, 'utf8').trim(); }
    catch { throw new Error('DISCORD_TOKEN_FILE could not be read.'); }
  }
  if (!token || token.length > 512 || /\s/.test(token)) throw new Error('The local Discord token must be nonempty and contain no whitespace.');
  const stateDir = env.AGY_DISCORD_STATE_DIR ?? join(homedir(), '.local', 'state', 'agy-discord');
  if (!isAbsolute(stateDir)) throw new Error('AGY_DISCORD_STATE_DIR must be an absolute path.');
  return { ownerId, guildId, workspace, agy, stateDir, token, tokenFile };
}

export type Config = Omit<ReturnType<typeof loadConfig>, 'guildId' | 'tokenFile'> & { guildId?: string; tokenFile?: string };
