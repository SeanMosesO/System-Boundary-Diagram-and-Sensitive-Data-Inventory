import 'server-only';

export interface RedactionResult {
  redactedText: string;
  redactionCount: number;
  entityTypesDetected: string[];
}

const PHI_PATTERNS: Array<{ type: string; pattern: RegExp; token: string }> = [
  { type: 'SSN', pattern: /\b\d{3}-\d{2}-\d{4}\b/g, token: '[REDACTED_SSN]' },
  { type: 'MRN', pattern: /\b(?:MRN|Medical Record #?)\s*:?\s*[A-Z0-9-]{5,12}\b/gi, token: '[REDACTED_MRN]' },
  { type: 'DOB', pattern: /\b(?:DOB|Date of Birth)\s*:?\s*\d{1,2}[/-]\d{1,2}[/-]\d{2,4}\b/gi, token: '[REDACTED_DOB]' },
  { type: 'PHONE', pattern: /\b(?:\+?1[-.\s]?)?\(?\d{3}\)?[-.\s]\d{3}[-.\s]\d{4}\b/g, token: '[REDACTED_PHONE]' },
  { type: 'EMAIL', pattern: /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, token: '[REDACTED_EMAIL]' },
];

export function scrubClinicalText(
  rawText: string,
  knownPatientIdentifiers: string[] = []
): RedactionResult {
  let sanitized = rawText;
  let count = 0;
  const detected = new Set<string>();

  // 1. Strip known patient names/addresses fetched from server session context
  for (const identifier of knownPatientIdentifiers) {
    const trimmed = identifier.trim();
    if (trimmed.length < 2) continue;
    const escaped = trimmed.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const nameRegex = new RegExp(`\\b${escaped}\\b`, 'gi');
    sanitized = sanitized.replace(nameRegex, () => {
      count += 1;
      detected.add('PATIENT_IDENTIFIER');
      return '[REDACTED_PATIENT]';
    });
  }

  // 2. Apply HIPAA Safe Harbor regex patterns
  for (const { type, pattern, token } of PHI_PATTERNS) {
    sanitized = sanitized.replace(pattern, () => {
      count += 1;
      detected.add(type);
      return token;
    });
  }

  return {
    redactedText: sanitized,
    redactionCount: count,
    entityTypesDetected: Array.from(detected),
  };
}