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

export class CompletionVerifier {
  verify(_platformId: string, rawEvidence: unknown): VerificationResult {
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

    return {
      ok: missingCriteria.length === 0,
      missingCriteria,
    };
  }
}
