import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';

export function permissionResponse(options, decision) {
  const kind = decision === 'allow' ? 'allow_once' : decision === 'deny' ? 'reject_once' : undefined;
  const option = kind && options?.find(o => o.kind === kind && o.optionId);
  if (!option || options.filter(o => o.optionId === option.optionId).length !== 1) {
    return { outcome: { outcome: 'cancelled' } };
  }
  return { outcome: { outcome: 'selected', optionId: option.optionId } };
}

function realPath(path) {
  try { return realpathSync(path); }
  catch (error) {
    if (error.code === 'ENAMETOOLONG') return path;
    if (!['ENOENT', 'ENOTDIR'].includes(error.code) || dirname(path) === path) throw error;
    return join(realPath(dirname(path)), basename(path));
  }
}

export function createPermissionPolicy(config) {
  const envFiles = process.execArgv.flatMap((arg, i, args) =>
    arg.startsWith('--env-file=') ? [arg.slice(11)] : arg === '--env-file' ? [args[i + 1]] : []);
  const protectedPaths = [config.stateDir, config.tokenFile, ...envFiles,
    ...['.ssh', '.gnupg', '.aws'].map(name => join(homedir(), name))].filter(Boolean).map(path => realPath(resolve(path)));
  return request => {
    const tool = request?.toolCall;
    if (!tool || typeof tool.name !== 'string' || !tool.name ||
        !tool.rawInput || typeof tool.rawInput !== 'object' || Array.isArray(tool.rawInput)) return 'deny';
    const encoded = JSON.stringify(tool.rawInput);
    if (encoded.length > 65536 || (config.token && encoded.includes(config.token))) return 'deny';
    let name = tool.name;
    if (name === 'call_mcp_tool') {
      const { ServerName, ToolName, Arguments } = tool.rawInput;
      if (typeof ServerName !== 'string' || !ServerName || typeof ToolName !== 'string' || !ToolName ||
          !Arguments || typeof Arguments !== 'object' || Array.isArray(Arguments)) return 'deny';
      name = ToolName;
    }
    // These tools need their own exact-target approval/disclosure handlers before exposure.
    if (/(^|_)discord_(kick_member|add_emoji|send_file)$/.test(name)) return 'deny';
    // A completion message mentioning a path is not a request to open that path.
    if (/(^|_)discord_dm_owner$/.test(name)) return 'allow';
    const values = [tool.rawInput];
    while (values.length) {
      const value = values.pop();
      if (value && typeof value === 'object') { values.push(...Object.values(value)); continue; }
      if (typeof value !== 'string') continue;
      if (/(^|[\s/\\'"=])\.(?:env[^\s/\\'";]*|ssh|gnupg|aws)(?=$|[\s/\\'";])/i.test(value)) return 'deny';
      // Command inspection is best effort; interpreters and computed paths are not sandboxed.
      const paths = [value, ...value.matchAll(/'([^']*)'|"([^"]*)"|([^\s=;|<>()[\]{}]+)/g)].map(part =>
        typeof part === 'string' ? part : part[1] ?? part[2] ?? part[3]);
      for (let path of paths) {
        path = path.replace(/^(?:~|\$HOME|\$\{HOME\})(?=\/)/, homedir());
        if (!isAbsolute(path)) path = resolve(config.workspace, path);
        const actual = realPath(path);
        if (actual.split(sep).some(part => part.startsWith('.env')) ||
            protectedPaths.some(root => actual === root || actual.startsWith(root + sep))) return 'deny';
      }
    }
    return 'allow';
  };
}
