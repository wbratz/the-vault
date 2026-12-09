/**
 * Which pages the agent may append to without asking. Decided by the page's `type` against `authority:` in vault.yaml:
 * - `auto`: a pure addition is applied and recorded in applied.md (reference, runbook, concept pages by default).
 * - `silent`: nothing is added. A decision record is a point in time; one source is an anecdote, not a change to it.
 * - `never`: only a person edits it (plans).
 * A page whose type is in none of them, or that has `amend: off` in its frontmatter, is not touched either.
 * Changes to what a page already says are never made here: a fact that disagrees with a page is written dated beside
 * the old claim and listed in log.md.
 * @param {any} config @param {string|null} type @param {Record<string, any>} [data] frontmatter
 * @returns {'apply'|null}
 */
export function laneAction(config, type, data = {}) {
  if (!type) return null;
  if (String(data.amend || '').toLowerCase() === 'off') return null;
  const a = config.authority || {};
  if ((a.never || []).includes(type) || (a.silent || []).includes(type)) return null;
  return (a.auto || []).includes(type) ? 'apply' : null;
}
