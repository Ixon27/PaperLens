const USAGE = [
  /hit your [\w' -]*limit/i, // Claude: session/weekly/model/spend limits; Codex: "You've hit your usage limit"
  /usage[ _-]limit/i,
  /rate[ _-]limit/i,
  /\b429\b/,
  /too many requests/i,
  /credit balance is too low/i,
  /spend limit/i,
  /insufficient[ _-]quota/i,
  /quota (?:exceeded|reached)/i,
  /temporarily limiting requests/i,
];
const AUTH = [
  /not logged in/i,
  /run \/login/i,
  /login expired/i,
  /authentication required/i,
  /sign in again/i,
  /\b401\b/,
  /unauthori[sz]ed/i,
  /invalid api key/i,
  /oauth token (?:revoked|has expired)/i,
  /does not have access to claude/i,
  /codex login/i,
];

/** Classify a CLI failure message; null for everything else (timeouts, bad output, cancellation). */
export function classifyEngineFailure(message: string): 'usage' | 'auth' | null {
  if (USAGE.some((re) => re.test(message))) return 'usage';
  if (AUTH.some((re) => re.test(message))) return 'auth';
  return null;
}
