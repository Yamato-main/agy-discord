import type { Config } from './config.ts';
import type { DMChannel } from 'discord.js';
import { once } from 'node:events';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client, GatewayIntentBits, Partials, Events, ChannelType } from 'discord.js';
import { loadConfig } from './config.ts';
import { State } from './state.ts';
import { Native } from './native.ts';
import { Conversation } from './conversation.ts';
import { messageOptions } from './output.ts';
import { Staging } from './attachments.ts';
import { startDiscordMcp } from './discord-mcp.ts';
import { createPermissionPolicy, ownedDiscordCall } from './permissions.ts';

export async function startApplication(config: Config, { discord, log = text => console.error(text) }: {discord?: Client; log?: (text: string) => void} = {}) {
  const state = new State(config);
  const bot = discord ?? new Client({
    intents: [GatewayIntentBits.DirectMessages, ...(config.guildId ? [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent] : [])], partials: [Partials.Channel],
    allowedMentions: { parse: [], repliedUser: false }, rest: { retries: 0, timeout: 15000 },
  });
  let dm: DMChannel | undefined, native: Native | undefined, conversation: Conversation | undefined, stopPromise: Promise<void> | undefined, stopping = false, stage = 'Discord login';
  let mcp: Awaited<ReturnType<typeof startDiscordMcp>> | undefined;
  let sweepTimer: ReturnType<typeof setInterval> | undefined;
  const startup = new AbortController();
  const notice = async (text: string) => {
    if (!dm) return false;
    try { await dm.send(messageOptions(text)); return true; }
    catch { log('Owner DM status delivery failed.'); return false; }
  };
  const signal = () => { void stop('Application stopping. Submitted work may have an uncertain outcome; it will not be retried.'); };
  process.once('SIGINT', signal); process.once('SIGTERM', signal);
  function stop(reason = 'Application stopped.', failed = false) {
    return stopPromise ??= (async () => {
      stopping = true; clearInterval(sweepTimer); startup.abort(); conversation?.stop();
      if (failed) process.exitCode = 1;
      log(reason);
      void notice(reason);
      let clean = true;
      const closeMcp = mcp?.close().catch(() => {
        clean = false; process.exitCode = 1; log('Discord MCP cleanup could not be verified. The application lock is retained.');
      });
      try { await native?.close(); }
      catch { clean = false; process.exitCode = 1; log('Owned Agy process cleanup could not be verified. The application lock is retained.'); }
      await closeMcp;
      await conversation?.idle();
      try { await bot.destroy(); }
      catch { log('Discord shutdown reported an error.'); }
      finally {
        state.close({ keepLock: !clean });
        process.removeListener('SIGINT', signal); process.removeListener('SIGTERM', signal);
      }
      log(clean ? 'Stopped; tracked Agy processes cleaned up.' : 'Stopped with an unresolved process cleanup failure.');
    })();
  }
  bot.on(Events.Error, () => log('Discord reported a connection error.'));
  bot.on(Events.ShardDisconnect, () => {
    if (!stopping) { log('Discord Gateway disconnected; waiting for SDK reconnect.'); void notice('Discord connection interrupted. Previously submitted Agy input will not be replayed.'); }
  });
  bot.on(Events.ShardResume, () => { if (!stopping) void notice('Discord reconnected. Existing message IDs remain deduplicated.'); });
  bot.on(Events.Invalidated, () => { void stop('Discord session invalidated. Restart the application; no input will be replayed.', true); });
  try {
    const ready = once(bot, Events.ClientReady, { signal: startup.signal });
    await Promise.all([bot.login(config.token), ready]);
    if (stopping) throw new Error('Startup interrupted.');
    if (!bot.user?.bot) throw new Error('A Discord bot account is required.');
    stage = 'ledger bot binding'; state.bindBot(bot.user.id);
    stage = 'owner DM setup'; dm = await bot.users.createDM(config.ownerId);
    if (stopping) throw new Error('Startup interrupted.');
    if (dm.type !== ChannelType.DM || dm.recipient?.id !== config.ownerId) throw new Error('Owner DM validation failed.');
    if (!await notice('Starting Agy. Wait for the ready message before sending a task.')) {
      throw new Error('Owner DM delivery failed.');
    }
    if (stopping) throw new Error('Startup interrupted.');
    stage = 'attachment staging';
    const staging = new Staging(config.workspace);
    staging.sweep();
    sweepTimer = setInterval(() => {
      try { staging.sweep(); } catch { log('Attachment staging sweep failed.'); }
    }, 60 * 60 * 1000);
    sweepTimer.unref();
    stage = 'Discord MCP startup';
    native = new Native(config, state, {
      onText: text => conversation?.onText(text), onPermission: () => conversation?.onPermission(),
      requestPermission: params => conversation?.requestPermission(params) ?? 'deny',
      requestIdlePermission: params => {
        const call = ownedDiscordCall(params);
        return call && mcp?.authorize(call.name, call.input) ? 'allow' : 'deny';
      },
      onLoss: () => { void stop('Agy connection lost. Submitted input has an uncertain outcome and will not be retried.', true); },
    });
    conversation = new Conversation({ ownerId: config.ownerId, guildId: config.guildId, botId: bot.user.id, state, native, staging,
      permissionPolicy: createPermissionPolicy(config, (name, args) => mcp?.authorize(name, args) === true),
      onFatal: () => { void stop('Conversation stopped after an uncertain submission or delivery failure. Restart to resume the saved session.', true); } });
    mcp = await startDiscordMcp({ config, state, ownerDM: dm, discord: bot, log,
      currentTurn: () => conversation?.currentToolTurn(), trackProcesses: () => { native?.process?.track(); } });
    if (stopping) { await mcp.close(); throw new Error('Startup interrupted.'); }
    stage = 'Agy startup';
    await native.start([mcp.descriptor]);
    if (stopping) throw new Error('Startup interrupted.');
    bot.on(Events.MessageCreate, message => { void conversation!.accept(message); });
    if (state.recovered && await notice(`${state.recovered} earlier input(s) have incomplete or uncertain outcomes. None were replayed.`)) {
      if (!stopping) state.acknowledgeRecovery();
    }
    if (stopping) throw new Error('Startup interrupted.');
    stage = 'owner DM ready notice';
    if (!await notice(`Ready for owner text DMs. ${state.sessionId ? 'Resumed the saved Agy conversation.' : 'A new Agy conversation will be created on first use.'} Routine owner tool requests are approved once; protected paths and unavailable Discord actions are rejected. Native Agy retains its normal host access.`)) {
      throw new Error('Owner DM delivery failed.');
    }
    if (stopping) throw new Error('Startup interrupted.');
    log('Ready for owner DMs.');
    return { state, native, conversation, stop };
  } catch (error) {
    // SDK errors can include request data. Only our own native/binding errors reach the owner.
    const detail = stage === 'Discord login' && config.guildId && (error as Error).message === 'Used disallowed intents' ?
      ' Enable Message Content Intent for this bot in the Discord Developer Portal before enabling guild routing.' :
      stage === 'Agy startup' || stage === 'ledger bot binding' ? ' ' + (error as Error).message : '';
    const message = `Startup failed during ${stage}.${detail}`;
    await stop(message);
    throw new Error(message);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { await startApplication(loadConfig()); }
  catch (error) { console.error((error as Error).message); process.exitCode = 1; }
}
