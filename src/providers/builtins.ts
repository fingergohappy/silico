/**
 * 内置 Provider 注册入口。
 *
 * 以后新增 Codex / Pi / OpenCode 等 Agent，只需在 src/providers/<id>/ 实现 AgentProvider，
 * 再在此处补一行 registerProvider(...) 即可，无需改动 core/、transports/、cli 或 setup。
 */
import { agyProvider } from './agy/index.ts';
import { claudeProvider } from './claude/index.ts';
import { codexProvider } from './codex/index.ts';
import { registerProvider } from './registry.ts';

export function registerBuiltinProviders(): void {
  registerProvider(claudeProvider);
  registerProvider(agyProvider);
  registerProvider(codexProvider);
}
