import os from 'node:os';
import path from 'node:path';

import { SkillsProvider } from '@/modules/providers/shared/skills/skills.provider.js';
import type { ProviderSkill, ProviderSkillListOptions, ProviderSkillSource } from '@/shared/types.js';
import { readObjectRecord, readOptionalString, resolveConfiguredCliExecutable, runProviderCliCommand } from '@/shared/index.js';

/** Commands agy 1.6.1 handles itself; replaced by the list a live ACP session reports. */
let builtInCommands: Array<{ name: string; description: string }> = [
  { name: 'goal', description: 'Run until the specified goal is completely finished.' },
  { name: 'compact', description: 'Compact the conversation now (summarize history to free up the context window).' },
  { name: 'plan', description: 'Plan carefully before executing a task.' },
  { name: 'grill-me', description: 'Interview me to align on a plan.' },
  { name: 'schedule', description: 'Run an instruction on a recurring schedule or as a one-time timer.' },
  { name: 'browser', description: 'Invoke a browser agent for web tasks.' },
  { name: 'learn', description: 'Reflect on recent successes or corrections to capture reusable skills or rules.' },
  { name: 'teamwork', description: 'Invoke a team of agents to autonomously tackle large projects.' },
  { name: 'boost', description: 'Invoke the Boost multi-agent orchestrator for complex tasks.' },
  { name: 'swarm', description: '(Preview & Quota Heavy) Run a swarm: several agents working in parallel on one task.' },
  { name: 'usage', description: 'Show session token usage and account quota' },
];

/**
 * Used by the Antigravity ACP turn to keep the composer's command menu in step
 * with the commands the installed CLI announces (`available_commands_update`).
 */
export function rememberAntigravityCommands(commands: unknown): void {
  if (!Array.isArray(commands)) return;
  const listed = commands.flatMap((entry) => {
    const command = readObjectRecord(entry);
    const name = readOptionalString(command?.name);
    return name ? [{ name, description: readOptionalString(command?.description) ?? '' }] : [];
  });
  if (listed.length) builtInCommands = listed;
}

/** Antigravity skill filesystem adapter used by shared skill routes. */
export class AntigravitySkillsProvider extends SkillsProvider {
  /** Initializes the shared skill adapter with the Antigravity provider id. */
  constructor() {
    super('antigravity');
  }

  /**
   * Skills on disk, then the commands agy runs itself (`/goal`, `/compact`, …).
   * Both go to agy as typed text; a skill on disk wins a name both share.
   */
  async listSkills(options?: ProviderSkillListOptions): Promise<ProviderSkill[]> {
    const skills = await super.listSkills(options);
    const taken = new Set(skills.map((skill) => skill.command));
    return [...skills, ...builtInCommands.flatMap(({ name, description }) => taken.has(`/${name}`) ? [] : [{
      provider: 'antigravity' as const, name, description, command: `/${name}`, scope: 'system' as const, sourcePath: 'agy built-in command',
    }])];
  }

  /** Returns workspace and user AGY skill discovery roots. */
  protected async getSkillSources(workspacePath: string): Promise<ProviderSkillSource[]> {
    const pluginSources: ProviderSkillSource[] = [];
    // Native discovery owns enabled state and install paths; never infer it
    // from leftover plugin folders. Unsupported older CLIs keep standalone skills.
    const result = await runProviderCliCommand(
      resolveConfiguredCliExecutable(process.env.AGY_CLI_PATH, 'agy'),
      ['plugin', 'list', '--json'], { timeoutMs: 5000, cwd: workspacePath },
    );
    if (result.exitCode === 0 && !result.error) {
      try {
        const plugins: unknown = JSON.parse(result.stdout);
        if (Array.isArray(plugins)) for (const entry of plugins) {
          const plugin = readObjectRecord(entry);
          const root = readOptionalString(plugin?.path);
          const name = readOptionalString(plugin?.name);
          if (plugin?.enabled !== true || !root || !path.isAbsolute(root) || !name) continue;
          pluginSources.push({ scope: 'plugin', rootDir: path.join(root, 'skills'),
            commandPrefix: '/', recursive: true, pluginName: name, pluginId: name });
        }
      } catch { /* Malformed discovery cannot hide standalone skills. */ }
    }
    return [
      ...pluginSources,
      {
        scope: 'project',
        rootDir: path.join(workspacePath, '.agents', 'skills'),
        commandPrefix: '/',
      },
      { scope: 'user', rootDir: path.join(os.homedir(), '.gemini', 'config', 'skills'), commandPrefix: '/' },
      { scope: 'user', rootDir: path.join(os.homedir(), '.gemini', 'skills'), commandPrefix: '/' },
      {
        scope: 'user',
        rootDir: path.join(os.homedir(), '.gemini', 'antigravity-cli', 'skills'),
        commandPrefix: '/',
      },
    ];
  }

  /** Returns the user-level root used by global skill installation. */
  protected async getGlobalSkillSource(): Promise<ProviderSkillSource> {
    return {
      scope: 'user',
      rootDir: path.join(os.homedir(), '.gemini', 'antigravity-cli', 'skills'),
      commandPrefix: '/',
    };
  }
}
