/**
 * Codex CLI 配置目录解析（支持 CODEX_HOME 环境变量，缺省 ~/.codex）。
 */
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';

function userHome(env: NodeJS.ProcessEnv): string {
  return env.HOME || homedir();
}

function expandTilde(p: string, home: string): string {
  if (p === '~') return home;
  if (p.startsWith('~/')) return join(home, p.slice(2));
  return p;
}

/** 当前环境或指定进程使用的 Codex 配置目录：CODEX_HOME 优先，缺省 ~/.codex。 */
export function codexHomeDirFromEnv(env: NodeJS.ProcessEnv = process.env): string {
  const home = userHome(env);
  const custom = env.CODEX_HOME?.trim();
  return custom ? resolve(expandTilde(custom, home)) : join(home, '.codex');
}

/** Codex rollout 会话根目录：<codexHome>/sessions。 */
export function codexSessionsRoot(env: NodeJS.ProcessEnv = process.env): string {
  return join(codexHomeDirFromEnv(env), 'sessions');
}

/**
 * 由 rollout 文件路径反推所属 Codex 配置目录：
 *   <codexHome>/sessions/YYYY/MM/DD/rollout-<ts>-<sessionId>.jsonl
 */
export function codexHomeFromTranscript(transcriptPath: string | undefined): string | undefined {
  if (!transcriptPath) return undefined;
  let cur = dirname(resolve(transcriptPath));
  for (let i = 0; i < 6; i++) {
    if (basename(cur) === 'sessions') return dirname(cur);
    const parent = dirname(cur);
    if (parent === cur) return undefined;
    cur = parent;
  }
  return undefined;
}

/** Codex 全局 skills 目录（setup 用于建 silico 软链）。 */
export function codexSkillDirs(env: NodeJS.ProcessEnv = process.env): string[] {
  return [join(codexHomeDirFromEnv(env), 'skills')];
}
