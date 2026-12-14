/**
 * Codex CLI 内置斜杠命令清单与本地 Skills / Prompts 扫描。
 *  - 内置命令直接由 Provider 提供；
 *  - Skills 扫描项目级与全局 `.codex/skills` / `.agents/skills`（使用 Codex 原生 `$skill` 语法）；
 *  - 自定义 Prompts 扫描 `<codexHome>/prompts/*.md`（使用 `/prompts:<name>` 语法）。
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import type { AgentSlashCommand } from '../types.ts';
import { codexHomeDirFromEnv, codexHomeFromTranscript } from './config-dir.ts';

export const CODEX_SLASH_COMMANDS: readonly AgentSlashCommand[] = [
  { command: '/compact', emoji: '🗜️', description: '压缩上下文，释放窗口空间', source: 'builtin' },
  { command: '/new', emoji: '✨', description: '开启新对话，清空当前上下文', source: 'builtin' },
  { command: '/plan', emoji: '📋', description: '切换到 Plan 规划模式', source: 'builtin' },
  { command: '/review', emoji: '🔍', description: '审查当前代码变更并查找问题', source: 'builtin' },
  { command: '/diff', emoji: '📝', description: '查看当前 Git diff（含未跟踪文件）', source: 'builtin' },
  { command: '/status', emoji: 'ℹ️', description: '查看当前会话配置与 Token 用量', source: 'builtin' },
  { command: '/permissions', emoji: '🔐', description: '调整 Codex 审批与权限模式', source: 'builtin' },
  { command: '/resume', emoji: '📂', description: '恢复历史会话', source: 'builtin' },
  { command: '/fork', emoji: '🌿', description: '从当前对话分叉新会话', source: 'builtin' },
  { command: '/ps', emoji: '⚙️', description: '查看后台终端与任务状态', source: 'builtin' },
  { command: '/fast', emoji: '⚡', description: '切换 Fast 极速档位', source: 'builtin' },
];

function extractFrontmatterDescription(filePath: string): string | undefined {
  try {
    const raw = readFileSync(filePath, 'utf8').slice(0, 2000);
    const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(raw);
    if (!fm) return undefined;
    const body = fm[1] ?? '';
    const lineMatch = /^description:\s*(.*)$/m.exec(body);
    if (!lineMatch) return undefined;
    let desc = (lineMatch[1] ?? '').trim();
    if (desc === '|' || desc === '>' || desc === '|-' || desc === '>-') {
      const idx = body.indexOf(lineMatch[0]) + lineMatch[0].length;
      const rest = body.slice(idx).split(/\r?\n/);
      const collected: string[] = [];
      for (const l of rest) {
        if (!l.trim()) continue;
        if (!/^[ \t]+/.test(l)) break;
        collected.push(l.trim());
        if (collected.join(' ').length >= 80) break;
      }
      desc = collected.join(' ');
    }
    desc = desc.replace(/^['"]|['"]$/g, '').replace(/\s+/g, ' ').trim();
    if (!desc) return undefined;
    return desc.length > 70 ? `${desc.slice(0, 69)}…` : desc;
  } catch {
    return undefined;
  }
}

function scanCodexSkillsDir(
  skillsRoot: string,
  out: AgentSlashCommand[],
  seen: Set<string>,
): void {
  if (!existsSync(skillsRoot)) return;
  let entries: string[];
  try {
    entries = readdirSync(skillsRoot).sort();
  } catch {
    return;
  }
  for (const name of entries) {
    if (name.startsWith('.')) continue; // 跳过 .system 等隐藏目录
    const skillFile = join(skillsRoot, name, 'SKILL.md');
    if (!existsSync(skillFile)) continue;
    const cmd = `$${name}`;
    const key = cmd.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const desc = extractFrontmatterDescription(skillFile);
    out.push({
      command: cmd,
      emoji: '🧩',
      ...(desc ? { description: desc } : { description: 'Codex Skill 快捷命令' }),
      source: 'discovered',
    });
  }
}

function scanCodexPromptsDir(
  promptsRoot: string,
  out: AgentSlashCommand[],
  seen: Set<string>,
): void {
  if (!existsSync(promptsRoot)) return;
  let entries: string[];
  try {
    entries = readdirSync(promptsRoot).sort();
  } catch {
    return;
  }
  for (const name of entries) {
    if (name.startsWith('.') || !name.endsWith('.md')) continue;
    const full = join(promptsRoot, name);
    try {
      if (!statSync(full).isFile()) continue;
    } catch {
      continue;
    }
    const stem = basename(name, '.md').trim();
    if (!stem || stem.toLowerCase() === 'readme') continue;
    const cmd = `/prompts:${stem}`;
    const key = cmd.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const desc = extractFrontmatterDescription(full);
    out.push({
      command: cmd,
      emoji: '🧩',
      ...(desc ? { description: desc } : { description: 'Codex 自定义 Prompt' }),
      source: 'discovered',
    });
  }
}

export function discoverCodexSlashCommands(ctx: {
  cwd?: string;
  transcriptPath?: string;
  env?: NodeJS.ProcessEnv;
}): AgentSlashCommand[] {
  const out: AgentSlashCommand[] = [];
  const seen = new Set<string>();
  const home = ctx.env?.HOME || homedir();
  const codexHome =
    codexHomeFromTranscript(ctx.transcriptPath) ?? codexHomeDirFromEnv(ctx.env);

  // 项目级优先，其次全局配置目录
  if (ctx.cwd) {
    scanCodexSkillsDir(join(ctx.cwd, '.codex', 'skills'), out, seen);
    scanCodexSkillsDir(join(ctx.cwd, '.agents', 'skills'), out, seen);
  }
  scanCodexSkillsDir(join(codexHome, 'skills'), out, seen);
  scanCodexSkillsDir(join(home, '.agents', 'skills'), out, seen);
  scanCodexPromptsDir(join(codexHome, 'prompts'), out, seen);
  return out;
}
