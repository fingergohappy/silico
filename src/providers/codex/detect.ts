/** Codex CLI 前台进程识别（排除 codex-code-mode 子进程与无 tty 的后台 app-server）。 */
import { makeDetector } from '../detect-foreground.ts';

export const detectCodex = makeDetector({
  providerId: 'codex',
  label: 'Codex',
  comm: /^codex(?:-(?:linux|darwin|aarch64|x86_64|arm64|macos|cli).*)?$/i,
  args: /(?:^|[/\s])codex(?:\.js)?(?:\s|$)|@openai\/codex/i,
});
