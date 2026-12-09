import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// No test may start the background catch-up tick (it would run a real model against a real home).
process.env.VAULT_AUTO = 'off';

/** Make a throwaway vault from { 'relative/path': 'content' }. Returns its root. */
export function makeVault(files = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'the-vault-test-'));
  const all = { 'vault.yaml': 'types: [concept, decision, runbook]\n', ...files };
  for (const [p, content] of Object.entries(all)) {
    const full = path.join(root, p);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
  return root;
}

export function page(type, about, body = '# Title\n\ntext\n', extra = '') {
  return `---\ntype: ${type}\nabout: [${about}]\n${extra}---\n${body}`;
}

export const NOW = Date.parse('2026-12-08');
