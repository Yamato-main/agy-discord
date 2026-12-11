import type { DeliveryTool } from './state.ts';
import { envFilePaths } from './file-disclosure.ts';
import type { Config } from './config.ts';
import type { PermissionOption, RequestPermissionRequest, RequestPermissionResponse } from '@agentclientprotocol/sdk';
export const DISCORD_MCP_NAME = 'discord';
export type PermissionVerdict = 'allow' | 'deny';
export type PermissionPolicy = (request: RequestPermissionRequest) => PermissionVerdict;

import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';

export function permissionResponse(options: PermissionOption[] | undefined, decision: PermissionVerdict | undefined): RequestPermissionResponse {
  const kind = decision === 'allow' ? 'allow_once' : decision === 'deny' ? 'reject_once' : undefined;
  const option = kind && options?.find(o => o.kind === kind && o.optionId);
  if (!option || options!.filter(o => o.optionId === option.optionId).length !== 1) {
    return { outcome: { outcome: 'cancelled' } };
  }
  return { outcome: { outcome: 'selected', optionId: option.optionId } };
}

function realPath(path: string): string {
  try { return realpathSync(path); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENAMETOOLONG') return path;
    if (!['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code!) || dirname(path) === path) throw error;
    return join(realPath(dirname(path)), basename(path));
  }
}

export function ownedDiscordCall(request: RequestPermissionRequest) {
  const tool = request?.toolCall as RequestPermissionRequest['toolCall'] & { name?: string };
  if (!tool || !tool.rawInput || typeof tool.rawInput !== 'object' || Array.isArray(tool.rawInput)) return;
  let name: unknown, args: unknown = tool.rawInput;
  if (tool.name === 'call_mcp_tool') {
    const { ServerName, ToolName, Arguments } = tool.rawInput as Record<string, unknown>;
    if (ServerName !== DISCORD_MCP_NAME) return;
    name = ToolName;
    args = Arguments;
  } else if (tool.name?.startsWith(`mcp_${DISCORD_MCP_NAME}_`)) {
    name = tool.name.slice(`mcp_${DISCORD_MCP_NAME}_`.length);
  }
  if ((name !== 'discord_send_file' && name !== 'discord_dm_owner') || !args || typeof args !== 'object' || Array.isArray(args)) return;
  const { toolSummary: _summary, ...input } = args as Record<string, unknown>;
  return { name: name as DeliveryTool, input };
}

export function createPermissionPolicy(config: Pick<Config, 'workspace' | 'stateDir'> & Partial<Pick<Config, 'tokenFile' | 'token'>>,
  authorizeDiscord?: (name: DeliveryTool, args: unknown) => boolean): PermissionPolicy {
  const envFiles = envFilePaths();
  const protectedPaths = [config.stateDir, config.tokenFile, ...envFiles,
    ...['.ssh', '.gnupg', '.aws'].map(name => join(homedir(), name))].filter(Boolean).map(path => realPath(resolve(path!)));
  return request => {
    const tool = request?.toolCall as RequestPermissionRequest['toolCall'] & { name?: string };
    if (!tool || typeof tool.name !== 'string' || !tool.name ||
        !tool.rawInput || typeof tool.rawInput !== 'object' || Array.isArray(tool.rawInput)) return 'deny';
    const encoded = JSON.stringify(tool.rawInput);
    if (encoded.length > 65536 || (config.token && encoded.includes(config.token))) return 'deny';
    const owned = ownedDiscordCall(request);
    if (owned) return authorizeDiscord?.(owned.name, owned.input) ? 'allow' : 'deny';
    let name = tool.name;
    if (name === 'call_mcp_tool') {
      const { ServerName, ToolName, Arguments } = tool.rawInput as Record<string, unknown>;
      if (typeof ServerName !== 'string' || !ServerName || typeof ToolName !== 'string' || !ToolName ||
          !Arguments || typeof Arguments !== 'object' || Array.isArray(Arguments)) return 'deny';
      name = ToolName;
    }
    // These tools need their own exact-target approval/disclosure handlers before exposure.
    if (/(^|_)discord_(kick_member|add_emoji|send_file|reply)$/.test(name)) return 'deny';
    // A completion message mentioning a path is not a request to open that path.
    if (/(^|_)discord_dm_owner$/.test(name)) return 'allow';
    const values: unknown[] = [tool.rawInput];
    while (values.length) {
      const value = values.pop();
      if (value && typeof value === 'object') { values.push(...Object.values(value)); continue; }
      if (typeof value !== 'string') continue;
      if (/(^|[\s/\\'"=])\.(?:env[^\s/\\'";]*|ssh|gnupg|aws)(?=$|[\s/\\'";])/i.test(value)) return 'deny';
      // Command inspection is best effort; interpreters and computed paths are not sandboxed.
      const paths = [value, ...value.matchAll(/'([^']*)'|"([^"]*)"|([^\s=;|<>()[\]{}]+)/g)].map(part =>
        typeof part === 'string' ? part : (part[1] ?? part[2] ?? part[3])!);
      for (let path of paths as string[]) {
        path = path.replace(/^(?:~|\$HOME|\$\{HOME\})(?=\/)/, homedir());
        if (!isAbsolute(path!)) path = resolve(config.workspace, path);
        const actual = realPath(path);
        if (actual.split(sep).some(part => part.startsWith('.env')) ||
            protectedPaths.some(root => actual === root || actual.startsWith(root + sep))) return 'deny';
      }
    }
    return 'allow';
  };
}
