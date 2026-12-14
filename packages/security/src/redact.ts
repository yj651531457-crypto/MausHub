const SECRET_TEXT_PATTERNS: RegExp[] = [
  /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi,
  /\bsk-[A-Za-z0-9_-]{12,}/g,
  /\bbak_[A-Za-z0-9_]{12,}/g,
  /\bcfut_[A-Za-z0-9_]{12,}/g,
  /\btvly-[A-Za-z0-9_-]{12,}/g,
  /\bfc-[a-f0-9]{16,}/g,
  /\bibk_[A-Za-z0-9]{12,}/g,
  /\bAIza[A-Za-z0-9_-]{16,}/g,
  /\bghp_[A-Za-z0-9]{16,}/g,
];

const SENSITIVE_KEY_RE = /(key|token|secret|password|authorization|cookie|credential|private)/i;

export function redactString(text: string): string {
  let out = text;
  for (const pattern of SECRET_TEXT_PATTERNS) {
    pattern.lastIndex = 0;
    out = out.replace(pattern, (m) => {
      if (m.toLowerCase().startsWith('bearer ')) {
        return 'Bearer [REDACTED]';
      }
      return '[REDACTED]';
    });
  }
  return out;
}

export function redactSecrets<T>(value: T, depth = 0): T {
  if (depth > 8 || value === null || value === undefined) {
    return value;
  }
  if (typeof value === 'string') {
    return redactString(value) as T;
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactSecrets(item, depth + 1)) as T;
  }
  if (typeof value === 'object') {
    if (value instanceof Error) {
      return {
        name: value.name,
        message: redactString(value.message),
      } as T;
    }
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_KEY_RE.test(k) && typeof v === 'string' && v.length > 0) {
        out[k] = '[REDACTED]';
      } else {
        out[k] = redactSecrets(v, depth + 1);
      }
    }
    return out as T;
  }
  return value;
}
