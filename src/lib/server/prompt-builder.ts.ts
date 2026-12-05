import 'server-only';
import { z } from 'zod';
import { scrubClinicalText } from './phi-redactor';

export const PriorAuthDraftSchema = z.object({
  cptCode: z.string(),
  icd10Codes: z.array(z.string()),
  medicalNecessitySummary: z.string(),
  policyCriteriaMet: z.array(
    z.object({
      criterionId: z.string(),
      met: z.boolean(),
      supportingClinicalEvidence: z.string(),
    })
  ),
  missingDocumentationFlags: z.array(z.string()),
});

export type PriorAuthDraft = z.infer<typeof PriorAuthDraftSchema>;

const SYSTEM_PROMPT = `
You are a clinical prior-authorization drafting assistant for outpatient providers.
Rules:
1. Rely strictly on the de-identified clinical summary and retrieved payer policy chunks provided.
2. Never invent clinical findings, lab values, or prior therapies not present in the source notes.
3. Flag any unmet payer criterion under "missingDocumentationFlags" so the clinician can attach supporting records before submission.
4. Output valid JSON matching the requested schema only.
`.trim();

export function buildPriorAuthPrompt(params: {
  rawClinicalNotes: string;
  patientIdentifiers: string[];
  cptCode: string;
  payerPolicyChunks: Array<{ id: string; text: string }>;
}) {
  const { redactedText, redactionCount, entityTypesDetected } = scrubClinicalText(
    params.rawClinicalNotes,
    params.patientIdentifiers
  );

  const policyContext = params.payerPolicyChunks
    .map((chunk) => `[Policy ${chunk.id}]: ${chunk.text}`)
    .join('\n\n');

  const userMessage = `
Target Procedure (CPT): ${params.cptCode}

### De-identified Clinical Summary
${redactedText}

### Retrieved Payer Medical Necessity Criteria
${policyContext}
`.trim();

  return {
    systemPrompt: SYSTEM_PROMPT,
    userMessage,
    auditMetadata: {
      redactionCount,
      entityTypesDetected,
    },
  };
}