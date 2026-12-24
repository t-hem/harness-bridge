// Claude Code specifics for this adapter's checks. The shared pieces come from harness-bridge/checkkit.
import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
export { fakeAnthropic, privateTmux, deliverAndWait, sleep } from "harness-bridge/checkkit";

/** An isolated CLAUDE_CONFIG_DIR that skips onboarding, the API key prompt and the trust dialog (hooks need trust). */
export function isolatedConfig(workdir) {
  const config = path.join(workdir, "claude-config");
  mkdirSync(config, { recursive: true, mode: 0o700 });
  const key = "sk-ant-fixture-" + randomUUID().replace(/-/g, "").slice(0, 20);
  writeFileSync(path.join(config, ".claude.json"), JSON.stringify({
    hasCompletedOnboarding: true,
    customApiKeyResponses: { approved: [key.slice(-20)], rejected: [] },
    projects: { [workdir]: { hasTrustDialogAccepted: true, hasCompletedProjectOnboarding: true } },
  }));
  return { config, key };
}

export function baseEnv(workdir, model, config, key) {
  return { PATH: process.env.PATH, HOME: process.env.HOME, TERM: "xterm-256color", XDG_RUNTIME_DIR: workdir,
    CLAUDE_CONFIG_DIR: config, ANTHROPIC_BASE_URL: model.origin, ANTHROPIC_API_KEY: key,
    DISABLE_TELEMETRY: "1", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", DISABLE_AUTOUPDATER: "1" };
}
