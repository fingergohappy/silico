/**
 * Codex CLI 模型与思考强度适配器：
 *  - 读取 `<codexHome>/models_cache.json` 获取当前账号可见模型与各自支持的 reasoning effort；
 *  - 读取 `<codexHome>/config.toml` 顶层 `model` / `model_reasoning_effort` 作为默认兜底；
 *  - 从 Codex 终端底栏（如 `GPT-6.3-Astra high · Context 64% left · weekly 68% left`）或 rollout JSONL 识别当前状态；
 *  - 构造经 Codex 0.177.4 实测的 `/model <slug> --reasoning=<level>` 与 `/model --reasoning=<level>` 热切换命令。
 */
import { closeSync, existsSync, openSync, readFileSync, readSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { ModelFamilyOption, ModelStateSnapshot } from '../types.ts';
import { codexHomeDirFromEnv, codexHomeFromTranscript } from './config-dir.ts';

// eslint-disable-next-line no-control-regex
const ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;

export const VALID_CODEX_EFFORTS = [
  'none',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
  'ultra',
  'persistent',
] as const;

const VALID_EFFORT_SET = new Set<string>(VALID_CODEX_EFFORTS);
const DEFAULT_EFFORTS = ['low', 'medium', 'high', 'xhigh'] as const;
const EFFORT_TOKEN_RE = '(none|minimal|low|medium|high|xhigh|max|ultra|persistent)';
const MODEL_CHANGED_RE = new RegExp(
  `Model changed to\\s+([A-Za-z0-9][A-Za-z0-9 ._-]*?)(?:\\s+(?:\\(?${EFFORT_TOKEN_RE}\\)?))?(?:\\s+for this conversation\\.?)?$`,
  'i',
);
const GENERIC_MODEL_SEG_RE = new RegExp(
  `^((?:gpt|o[134]|codex)[a-z0-9._-]*(?:\\s+[a-z0-9._-]+){0,2}?)(?:\\s+${EFFORT_TOKEN_RE}|\\s*\\/\\s*${EFFORT_TOKEN_RE}|\\s*\\(${EFFORT_TOKEN_RE}\\))?$`,
  'i',
);

type RawCachedModel = {
  slug?: unknown;
  display_name?: unknown;
  description?: unknown;
  default_reasoning_level?: unknown;
  supported_reasoning_levels?: unknown;
  visibility?: unknown;
  priority?: unknown;
};

function resolveCodexHome(env: NodeJS.ProcessEnv = process.env, transcriptPath?: string): string {
  return codexHomeFromTranscript(transcriptPath) ?? codexHomeDirFromEnv(env);
}

/** 轻量解析 config.toml 顶层（首个 `[section]` 之前）的 `model` 与 `model_reasoning_effort`。 */
export function readCodexConfigDefaults(
  env: NodeJS.ProcessEnv = process.env,
  transcriptPath?: string,
): { model?: string; reasoningEffort?: string } {
  const path = join(resolveCodexHome(env, transcriptPath), 'config.toml');
  if (!existsSync(path)) return {};
  try {
    const raw = readFileSync(path, 'utf8');
    let model: string | undefined;
    let reasoningEffort: string | undefined;
    for (const rawLine of raw.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      if (line.startsWith('[')) break; // 离开顶层 table
      const eq = line.indexOf('=');
      if (eq <= 0) continue;
      const key = line.slice(0, eq).trim();
      let val = line.slice(eq + 1).trim();
      const commentIdx = val.search(/\s+#/);
      if (commentIdx >= 0) val = val.slice(0, commentIdx).trim();
      const quoted = /^(['"])(.*)\1$/.exec(val);
      const cleanVal = (quoted ? quoted[2]! : val).trim();
      if (!cleanVal) continue;
      if (key === 'model') model = cleanVal;
      else if (key === 'model_reasoning_effort' && VALID_EFFORT_SET.has(cleanVal.toLowerCase())) {
        reasoningEffort = cleanVal.toLowerCase();
      }
    }
    return { ...(model ? { model } : {}), ...(reasoningEffort ? { reasoningEffort } : {}) };
  } catch {
    return {};
  }
}

export function listCodexModelFamilies(
  env: NodeJS.ProcessEnv = process.env,
  transcriptPath?: string,
  defaults?: { model?: string; reasoningEffort?: string },
): ModelFamilyOption[] {
  const path = join(resolveCodexHome(env, transcriptPath), 'models_cache.json');
  if (existsSync(path)) {
    try {
      const parsed = JSON.parse(readFileSync(path, 'utf8')) as { models?: unknown };
      const allRaw = Array.isArray(parsed.models) ? (parsed.models as RawCachedModel[]) : [];
      const listed = allRaw.filter((m) => m?.visibility === 'list');
      const source = listed.length ? listed : allRaw;
      const sorted = [...source]
        .filter((m) => typeof m?.slug === 'string' && m.slug.trim().length > 0)
        .sort((a, b) => {
          const pa = typeof a.priority === 'number' ? a.priority : 999;
          const pb = typeof b.priority === 'number' ? b.priority : 999;
          return pa - pb;
        });

      const families: ModelFamilyOption[] = [];
      const seen = new Set<string>();
      for (const m of sorted) {
        const slug = (m.slug as string).trim();
        const key = slug.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);

        const label =
          typeof m.display_name === 'string' && m.display_name.trim()
            ? m.display_name.trim()
            : slug;

        const efforts: string[] = [];
        if (Array.isArray(m.supported_reasoning_levels)) {
          for (const item of m.supported_reasoning_levels) {
            const eff =
              typeof item === 'string'
                ? item.trim().toLowerCase()
                : item && typeof item === 'object' && typeof (item as Record<string, unknown>).effort === 'string'
                  ? ((item as Record<string, unknown>).effort as string).trim().toLowerCase()
                  : '';
            if (eff && VALID_EFFORT_SET.has(eff) && !efforts.includes(eff)) {
              efforts.push(eff);
            }
          }
        }
        const finalEfforts = efforts.length ? efforts : [...DEFAULT_EFFORTS];
        const rawDefault =
          typeof m.default_reasoning_level === 'string'
            ? m.default_reasoning_level.trim().toLowerCase()
            : undefined;
        const defaultEffort =
          rawDefault && finalEfforts.includes(rawDefault)
            ? rawDefault
            : finalEfforts.includes('medium')
              ? 'medium'
              : finalEfforts.includes('high')
                ? 'high'
                : finalEfforts[0];
        const desc =
          typeof m.description === 'string' && m.description.trim()
            ? m.description.trim().slice(0, 100)
            : `档位：${finalEfforts.join(' / ')}`.slice(0, 100);

        families.push({
          id: slug,
          label,
          description: desc,
          efforts: finalEfforts,
          ...(defaultEffort ? { defaultEffort } : {}),
        });
      }
      if (families.length) return families;
    } catch {
      /* 缓存文件损坏时回退 config.toml */
    }
  }

  const cfg = defaults ?? readCodexConfigDefaults(env, transcriptPath);
  if (cfg.model) {
    return [
      {
        id: cfg.model,
        label: cfg.model,
        description: '来自 config.toml 默认模型',
        efforts: [...DEFAULT_EFFORTS],
        defaultEffort: cfg.reasoningEffort ?? 'medium',
      },
    ];
  }
  return [];
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function matchFamilyByQuery(
  query: string,
  families: readonly ModelFamilyOption[],
): ModelFamilyOption | undefined {
  const q = query.trim().toLowerCase();
  if (!q) return undefined;
  return families.find((f) => f.id.toLowerCase() === q || f.label.toLowerCase() === q);
}

export function detectCodexModelFromScreen(
  screenTail: string,
  families: readonly ModelFamilyOption[],
): {
  currentModelLabel?: string;
  currentFamilyId?: string;
  currentModelId?: string;
  currentEffort?: string;
} | null {
  const lines = screenTail
    .replace(ANSI_RE, '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .reverse();

  // 按 label / id 长度降序，避免短名称抢先误命中
  const candidates = [...families]
    .flatMap((f) => [
      { key: f.label, family: f },
      ...(f.id.toLowerCase() !== f.label.toLowerCase() ? [{ key: f.id, family: f }] : []),
    ])
    .sort((a, b) => b.key.length - a.key.length);

  for (const line of lines.slice(0, 16)) {
    const changed = MODEL_CHANGED_RE.exec(line);
    if (changed?.[1]) {
      const modelToken = changed[1].trim();
      const eff = changed[2]?.toLowerCase();
      const fam = matchFamilyByQuery(modelToken, families);
      return {
        currentModelLabel: fam?.label ?? modelToken,
        currentFamilyId: fam?.id,
        currentModelId: fam?.id ?? modelToken,
        ...(eff ? { currentEffort: eff } : {}),
      };
    }

    const segs = line.split(/[·|│]/).map((s) => s.trim()).filter(Boolean);
    const looksLikeStatusLine =
      segs.length >= 2 || /\b(?:Context|weekly|5h)\b/i.test(line);

    for (const seg of segs) {
      for (const { key, family } of candidates) {
        const re = new RegExp(
          `^${escapeRegExp(key)}(?:\\s+${EFFORT_TOKEN_RE}|\\s*\\/\\s*${EFFORT_TOKEN_RE}|\\s*\\(${EFFORT_TOKEN_RE}\\))?$`,
          'i',
        );
        const m = re.exec(seg);
        if (m) {
          const eff = (m[1] || m[2] || m[3])?.toLowerCase();
          return {
            currentModelLabel: family.label,
            currentFamilyId: family.id,
            currentModelId: family.id,
            ...(eff ? { currentEffort: eff } : {}),
          };
        }
      }

      if (looksLikeStatusLine) {
        const gen = GENERIC_MODEL_SEG_RE.exec(seg);
        if (gen?.[1]) {
          const modelName = gen[1].trim();
          const eff = (gen[2] || gen[3] || gen[4])?.toLowerCase();
          const fam = matchFamilyByQuery(modelName, families);
          return {
            currentModelLabel: fam?.label ?? modelName,
            currentFamilyId: fam?.id,
            currentModelId: fam?.id ?? modelName,
            ...(eff ? { currentEffort: eff } : {}),
          };
        }
      }
    }
  }

  return null;
}

export function readLastCodexModelFromTranscript(
  transcriptPath?: string,
): { model?: string; effort?: string } {
  if (!transcriptPath || !existsSync(transcriptPath)) return {};
  try {
    const size = statSync(transcriptPath).size;
    if (!size) return {};
    const readLen = Math.min(size, 65536);
    const buf = Buffer.alloc(readLen);
    const fd = openSync(transcriptPath, 'r');
    try {
      readSync(fd, buf, 0, readLen, size - readLen);
    } finally {
      closeSync(fd);
    }
    const text = buf.toString('utf8');
    let model: string | undefined;
    let effort: string | undefined;

    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      let rec: Record<string, unknown>;
      try {
        rec = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue;
      }
      const p = rec.payload as Record<string, unknown> | undefined;
      if (!p || typeof p !== 'object') continue;

      if (rec.type === 'turn_context') {
        if (typeof p.model === 'string' && p.model.trim()) model = p.model.trim();
        const rawEff =
          typeof p.effort === 'string'
            ? p.effort
            : typeof p.reasoning_effort === 'string'
              ? p.reasoning_effort
              : undefined;
        if (rawEff && VALID_EFFORT_SET.has(rawEff.toLowerCase())) {
          effort = rawEff.toLowerCase();
        }
      } else if (rec.type === 'event_msg' && p.type === 'thread_settings_applied') {
        const ts = p.thread_settings as Record<string, unknown> | undefined;
        if (ts) {
          if (typeof ts.model === 'string' && ts.model.trim()) model = ts.model.trim();
          if (typeof ts.reasoning_effort === 'string' && VALID_EFFORT_SET.has(ts.reasoning_effort.toLowerCase())) {
            effort = ts.reasoning_effort.toLowerCase();
          }
        }
      } else if (rec.type === 'response_item' && p.type === 'configuration_update') {
        const reasoning = p.reasoning as Record<string, unknown> | undefined;
        if (
          typeof reasoning?.effort === 'string' &&
          VALID_EFFORT_SET.has(reasoning.effort.toLowerCase())
        ) {
          effort = reasoning.effort.toLowerCase();
        }
      } else if (rec.type === 'token_usage_record') {
        if (typeof p.model === 'string' && p.model.trim()) model = p.model.trim();
      }
    }

    return { ...(model ? { model } : {}), ...(effort ? { effort } : {}) };
  } catch {
    return {};
  }
}

export async function inspectCodexModelState(ctx: {
  paneId: string;
  screenTail: string;
  transcriptPath?: string;
  env?: NodeJS.ProcessEnv;
}): Promise<ModelStateSnapshot> {
  const defaults = readCodexConfigDefaults(ctx.env, ctx.transcriptPath);
  const families = listCodexModelFamilies(ctx.env, ctx.transcriptPath, defaults);

  const fromScreen = detectCodexModelFromScreen(ctx.screenTail, families);
  const fromTranscript =
    !fromScreen?.currentModelLabel || !fromScreen?.currentEffort
      ? readLastCodexModelFromTranscript(ctx.transcriptPath)
      : {};

  let currentFamilyId = fromScreen?.currentFamilyId;
  let currentModelLabel = fromScreen?.currentModelLabel;
  let currentModelId = fromScreen?.currentModelId;
  let currentEffort = fromScreen?.currentEffort;

  if (!currentModelLabel) {
    const fallbackModel = fromTranscript.model ?? defaults.model;
    if (fallbackModel) {
      const fam = matchFamilyByQuery(fallbackModel, families);
      currentFamilyId = fam?.id;
      currentModelId = fam?.id ?? fallbackModel;
      currentModelLabel = fam?.label ?? fallbackModel;
    }
  }

  if (!currentEffort) {
    currentEffort = fromTranscript.effort ?? defaults.reasoningEffort;
  }

  const matchedFamily = currentFamilyId
    ? families.find((f) => f.id === currentFamilyId)
    : undefined;
  const availableEfforts = matchedFamily?.efforts ?? [...DEFAULT_EFFORTS];

  return {
    currentModelLabel,
    currentFamilyId,
    currentModelId,
    currentEffort,
    models: families,
    availableEfforts,
    supportsModelSwitch: families.length > 0,
    supportsEffortSwitch: availableEfforts.length > 0,
  };
}

export function buildCodexSwitchModelCommand(args: {
  family: ModelFamilyOption;
  effort?: string;
}): string | null {
  const slug = args.family.id.trim();
  if (!slug) return null;
  const eff = args.effort?.trim().toLowerCase();
  if (eff && VALID_EFFORT_SET.has(eff) && args.family.efforts.includes(eff)) {
    return `/model ${slug} --reasoning=${eff}`;
  }
  return `/model ${slug}`;
}

export function buildCodexSwitchEffortCommand(effort: string): string | null {
  const clean = effort.trim().toLowerCase();
  if (!VALID_EFFORT_SET.has(clean)) return null;
  return `/model --reasoning=${clean}`;
}
