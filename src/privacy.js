// Apply the same credential heuristics on source input and extracted output.
export const SECRET = new RegExp(
  [
    'eyJ[\\w-]{10,}\\.[\\w-]{10,}',
    '\\b(?:gh[pousr]_|github_pat_)\\w{20,}',
    '\\bsk-[\\w-]{20,}|\\bxox[abprs]-[\\w-]{10,}',
    '\\bAKIA[0-9A-Z]{16}\\b|\\bAIza[\\w-]{35}|-----BEGIN [A-Z ]*PRIVATE KEY',
    '\\bBearer\\s+[\\w.~+/=-]{20,}|(?:Account|SharedAccess)Key=[^\\s;]{8,}',
    '://[^\\s/:@]+:[^\\s/@]+@',
  ].join('|') + '|(?:password|passwd|pwd|secret|api[_-]?key|token|access[_-]?key)[\'"]?\\s*[=:]\\s*[\'"]?[^\\s\'"]{6,}',
  'i'
);

export const hasSecret = (value) => SECRET.test(typeof value === 'string' ? value : JSON.stringify(value) || '');
