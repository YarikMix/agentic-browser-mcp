import type {FileLocks, OwnershipFiles} from '../ownership/FileLocks.js';

export interface NativeAgentChromeOptions {
  platform: string;
  marker?: string;
  browserUrl?: string;
  wsEndpoint?: string;
  autoConnect?: boolean;
  viaCli?: boolean;
  daemon?: boolean;
}

export interface AgentChromeStartupOptions {
  system?: object;
  locks: Pick<FileLocks, 'tryAcquire'>;
  files: Pick<OwnershipFiles, 'directory' | 'read' | 'write'>;
  deadline: number;
  isAborted?: () => boolean;
  readinessMs?: number;
  pollMs?: number;
  probeOptions?: {browserUrl?: string};
  clock?: () => bigint;
}

export function isNativeAgentChrome(options: NativeAgentChromeOptions): boolean;
export function ensureAgentChrome(
  options: AgentChromeStartupOptions,
): Promise<string>;
