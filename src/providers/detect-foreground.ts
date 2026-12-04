/**
 * 基于进程树的三道前台门槛识别（供各 Provider 复用）。
 *
 * 1. 非挂起（stat 不以 T/t 开头，排除 Ctrl-Z 挂后台）
 * 2. 控制终端匹配 pane 的 tty（排除嵌套终端）
 * 3. 位于前台进程组（stat 含 '+'）
 */
import type { ProcNode } from '../infra/process-tree.ts';
import type { DetectContext, DetectResult } from './types.ts';

export type AgentSignature = {
  providerId: string;
  label: string;
  comm: RegExp;
  args: RegExp;
};

const WRAPPER_COMM = /^(node|nodejs|bun|deno|python3?|bash|sh|\d+\.\d+\.\d+(?:[-+.\w]*)?)$/;
const BARE_SHELL_COMM = /^-?(bash|zsh|fish|sh|dash|ksh|tcsh|csh|nu|pwsh)$/;

const COMM_BASE = 0.95;
const ARGS_BASE = 0.92;
const DEPTH_PENALTY = 0.05;
const MIN_CLAIM = 0.55;

function isStopped(stat: string | undefined): boolean {
  return !!stat && (stat[0] === 'T' || stat[0] === 't');
}

function inForegroundGroup(stat: string | undefined): boolean {
  return !stat || stat.includes('+');
}

function onPaneTty(procTty: string | undefined, paneTty: string | undefined): boolean {
  if (!procTty || !paneTty) return true;
  if (procTty === '?') return false;
  const norm = (t: string) => t.replace(/^\/dev\//, '');
  return norm(procTty) === norm(paneTty);
}

function depthOf(byPid: Map<number, ProcNode>, pid: number, panePid: number): number {
  let depth = 0;
  let cur = pid;
  while (cur !== panePid && depth < 50) {
    const node = byPid.get(cur);
    if (!node || node.ppid === cur) break;
    cur = node.ppid;
    depth++;
  }
  return depth;
}

export function detectForegroundAgent(
  ctx: DetectContext,
  sig: AgentSignature,
): DetectResult | null {
  const fg = (ctx.fgCommand || '').trim();

  if (!ctx.processTree.length) {
    return sig.comm.test(fg)
      ? { providerId: sig.providerId, confidence: 0.9, label: sig.label }
      : null;
  }

  const byPid = new Map(ctx.processTree.map((p) => [p.pid, p]));
  let best: DetectResult | null = null;

  for (const p of ctx.processTree) {
    const commHit = sig.comm.test(p.comm);
    const argsHit = !commHit && WRAPPER_COMM.test(p.comm) && sig.args.test(p.args);
    if (!commHit && !argsHit) continue;
    if (isStopped(p.stat)) continue;
    if (!onPaneTty(p.tty, ctx.paneTty)) continue;
    if (!inForegroundGroup(p.stat)) continue;

    const base = commHit ? COMM_BASE : ARGS_BASE;
    const depth = depthOf(byPid, p.pid, ctx.panePid);
    const confidence = Math.max(MIN_CLAIM, base - depth * DEPTH_PENALTY);
    if (!best || confidence > best.confidence) {
      best = { providerId: sig.providerId, confidence, label: sig.label, pid: p.pid };
    }
  }
  return best;
}

export function makeDetector(sig: AgentSignature): (ctx: DetectContext) => DetectResult | null {
  return (ctx) => detectForegroundAgent(ctx, sig);
}

/** 兜底防误注入守卫：判断 pane 当前是否已经退回裸 shell。 */
export function isBareShell(fgCommand: string, tree: ProcNode[], paneTty: string): boolean {
  const fg = fgCommand.trim();
  if (!BARE_SHELL_COMM.test(fg)) return false;
  // 若进程树里还有非 shell 的前台作业占着同一 tty（如短时状态延迟），则不算裸 shell
  for (const p of tree) {
    if (isStopped(p.stat)) continue;
    if (!onPaneTty(p.tty, paneTty)) continue;
    if (!inForegroundGroup(p.stat)) continue;
    if (!BARE_SHELL_COMM.test(p.comm)) return false;
  }
  return true;
}
