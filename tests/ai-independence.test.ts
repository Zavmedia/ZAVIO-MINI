import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Architecture guard: the AI provider may only be imported from src/ai/.
 * Control, scheduling, reminders, notifications, approvals and automations
 * must keep working when the AI API is down, so they must not depend on it.
 */
const AI_IMPORTS = /from\s+['"](@google\/genai|@google\/generative-ai|openai|@anthropic-ai\/sdk)['"]|from\s+['"][./]*ai\//;
const ALLOWED_DIR = path.join('src', 'ai') + path.sep;

function files(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    return e.isDirectory() ? files(p) : p.endsWith('.ts') ? [p] : [];
  });
}

describe('AI independence', () => {
  it('no module outside src/ai imports an AI SDK or the ai module', () => {
    const offenders = files('src')
      .filter((f) => !f.startsWith(ALLOWED_DIR))
      .filter((f) => AI_IMPORTS.test(fs.readFileSync(f, 'utf8')));
    // app.ts (composition root) is the only place allowed to wire AI in, as an optional fallback.
    expect(offenders.filter((f) => f !== path.join('src', 'app.ts'))).toEqual([]);
  });
});
