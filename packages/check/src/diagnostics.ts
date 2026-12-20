// Development-only diagnostics (e.g. logging a finished run's verdicts, which include page text).
// Only an explicit DEVELOPMENT environment type enables them: production, staging, and anything
// missing or unexpected are treated as "not development", so page text never reaches production logs.

export function diagnosticsEnabled(environmentType: unknown): boolean {
  return typeof environmentType === 'string' && environmentType.trim().toUpperCase() === 'DEVELOPMENT';
}
