import { computeRetryAtIso } from './scheduleMath.js';

export interface DeliveryFailurePlan {
  nextRetryAt: string | null;
  incrementAttempt: boolean;
  permanent: boolean;
}

export function planDeliveryFailure(
  input: {
    statusCode: number | null;
    retryable: boolean;
    retryAfterSeconds: number | null;
  },
  currentAttempts: number,
  maxAttempts: number = 5,
  now: Date = new Date()
): DeliveryFailurePlan {
  if (input.statusCode === 429) {
    return {
      nextRetryAt: computeRetryAtIso(
        currentAttempts,
        input.retryAfterSeconds && input.retryAfterSeconds > 0
          ? input.retryAfterSeconds
          : 60,
        now
      ),
      incrementAttempt: false,
      permanent: false,
    };
  }
  const permanent =
    input.statusCode === 400 || input.statusCode === 403 || !input.retryable;
  return {
    nextRetryAt:
      !permanent && currentAttempts + 1 < maxAttempts
        ? computeRetryAtIso(currentAttempts, null, now)
        : null,
    incrementAttempt: true,
    permanent,
  };
}
