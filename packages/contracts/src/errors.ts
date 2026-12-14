import { z } from 'zod';

export const ErrorCategorySchema = z.enum([
  'AUTH_EXPIRED',
  'MODEL_UNAVAILABLE',
  'QUOTA_EXCEEDED',
  'NETWORK_ERROR',
  'SESSION_DRIFT',
  'CONFIRMATION_REQUIRED',
  'PLATFORM_BUSY',
  'UPSTREAM_INCOMPATIBLE',
  'CANCELLED',
  'INTERNAL_ERROR',
]);
export type ErrorCategory = z.infer<typeof ErrorCategorySchema>;

export interface MausHubErrorOptions {
  category: ErrorCategory;
  component: string;
  message: string;
  retryable?: boolean;
  requiresHuman?: boolean;
  details?: Record<string, unknown>;
  cause?: unknown;
}

export class MausHubError extends Error {
  public readonly category: ErrorCategory;
  public readonly component: string;
  public readonly retryable: boolean;
  public readonly requiresHuman: boolean;
  public readonly details?: Record<string, unknown>;

  constructor(options: MausHubErrorOptions) {
    super(options.message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'MausHubError';
    this.category = options.category;
    this.component = options.component;
    this.retryable = options.retryable ?? false;
    this.requiresHuman = options.requiresHuman ?? false;
    this.details = options.details;
  }
}

export function classifyUpstreamError(
  statusCode: number | null,
  bodyText: string,
  component: string,
): MausHubError {
  const lower = bodyText.toLowerCase();

  if (
    statusCode === 401 ||
    statusCode === 403 ||
    /\b(unauthorized|login|sign[- ]?in|auth|expired|cookie|captcha|slider)\b/i.test(lower)
  ) {
    return new MausHubError({
      category: 'AUTH_EXPIRED',
      component,
      message: bodyText || `Authentication expired or required (HTTP ${statusCode ?? 'unknown'})`,
      retryable: false,
      requiresHuman: true,
      details: { statusCode },
    });
  }

  if (
    statusCode === 404 ||
    /\b(model\s+not\s+found|unknown\s+model|unsupported\s+model|model_unavailable|model\s+rejected)\b/i.test(
      lower,
    )
  ) {
    return new MausHubError({
      category: 'MODEL_UNAVAILABLE',
      component,
      message: bodyText || `Model unavailable (HTTP ${statusCode ?? 'unknown'})`,
      retryable: false,
      requiresHuman: false,
      details: { statusCode },
    });
  }

  if (
    statusCode === 429 ||
    /\b(quota|rate\s*limit|too\s+many\s+requests|insufficient_quota)\b/i.test(lower)
  ) {
    return new MausHubError({
      category: 'QUOTA_EXCEEDED',
      component,
      message: bodyText || `Quota or rate limit exceeded (HTTP ${statusCode ?? 'unknown'})`,
      retryable: true,
      requiresHuman: false,
      details: { statusCode },
    });
  }

  if (statusCode === 409 || /\b(busy|conflict|in\s+progress|already\s+running)\b/i.test(lower)) {
    return new MausHubError({
      category: 'PLATFORM_BUSY',
      component,
      message: bodyText || `Platform busy (HTTP ${statusCode ?? 'unknown'})`,
      retryable: true,
      requiresHuman: false,
      details: { statusCode },
    });
  }

  if (
    statusCode === 502 ||
    statusCode === 503 ||
    statusCode === 504 ||
    statusCode === null ||
    /\b(econnrefused|econnreset|etimedout|fetch\s+failed|network|socket|timeout)\b/i.test(lower)
  ) {
    return new MausHubError({
      category: 'NETWORK_ERROR',
      component,
      message: bodyText || `Network or upstream gateway error (HTTP ${statusCode ?? 'none'})`,
      retryable: true,
      requiresHuman: false,
      details: { statusCode },
    });
  }

  return new MausHubError({
    category: 'INTERNAL_ERROR',
    component,
    message: bodyText || `Upstream error (HTTP ${statusCode})`,
    retryable: false,
    requiresHuman: false,
    details: { statusCode },
  });
}
