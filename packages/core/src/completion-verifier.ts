import { CompletionEvidenceSchema, type CompletionEvidence } from '@maushub/contracts';

export interface VerificationResult {
  ok: boolean;
  missingCriteria: string[];
}

const REQUIRED_FLAGS: readonly (keyof Omit<CompletionEvidence, 'verifiedAt'>)[] = [
  'nativeSessionMatches',
  'turnPromptAccepted',
  'newReplyNodeDetected',
  'generationEnded',
  'noPendingApproval',
  'stabilityVerified',
  'completionMarkerDetected',
  'attachmentsCollected',
];

export interface VerificationContext {
  expectedTaskId?: string;
  expectedNativeSessionId?: string;
}

export class CompletionVerifier {
  verify(
    _platformId: string,
    rawEvidence: unknown,
    context?: VerificationContext,
  ): VerificationResult {
    const parsed = CompletionEvidenceSchema.safeParse(rawEvidence);
    if (!parsed.success) {
      return {
        ok: false,
        missingCriteria: ['invalid_evidence_schema'],
      };
    }

    const evidence = parsed.data;
    const missingCriteria: string[] = [];

    for (const flag of REQUIRED_FLAGS) {
      if (evidence[flag] !== true) {
        missingCriteria.push(flag);
      }
    }

    if (context?.expectedTaskId && evidence.taskId && evidence.taskId !== context.expectedTaskId) {
      missingCriteria.push('taskId_mismatch');
    }

    if (
      context?.expectedNativeSessionId &&
      evidence.nativeSessionId &&
      evidence.nativeSessionId !== context.expectedNativeSessionId
    ) {
      missingCriteria.push('nativeSessionId_mismatch');
    }

    if (
      evidence.observedSessionId &&
      evidence.nativeSessionId &&
      evidence.observedSessionId !== evidence.nativeSessionId
    ) {
      missingCriteria.push('observedSessionId_mismatch');
    }

    return {
      ok: missingCriteria.length === 0,
      missingCriteria,
    };
  }
}
