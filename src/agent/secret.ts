/** Text that looks like a credential. Extraction drops such candidates. */
export function looksLikeSecret(text: string): boolean {
  return [
    /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
    /\b(?:sk|pk|rk)-[A-Za-z0-9_-]{16,}/,
    /\b(?:ghp|gho|ghs|ghu|github_pat|xox[abpr]|glpat)[-_][A-Za-z0-9_-]{16,}/,
    /\bAKIA[0-9A-Z]{16}\b/,
    /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\./,
    /(?:password|passwd|密码|口令|token|api[ _-]?key|secret)\s*[:=：是为]\s*\S{6,}/i,
  ].some((re) => re.test(text)) || /\b(?=[A-Za-z]*\d)(?=\d*[A-Za-z])[A-Za-z0-9]{32,}\b/.test(text);
}
