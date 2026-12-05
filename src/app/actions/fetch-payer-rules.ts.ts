'use server';

import 'server-only';
import { headers } from 'next/headers';
import { Index } from '@upstash/vector';
import { z } from 'zod';

const FetchPayerRulesInputSchema = z.object({
  encounterId: z.string().min(1),
  cptCode: z.string().regex(/^\d{5}$/, 'CPT code must be 5 digits'),
  payerId: z.string().min(1),
  clinicalQuery: z.string().min(3).max(500),
  memberDob: z.string().optional(),
  memberId: z.string().optional(),
});

export interface PayerPolicyChunk {
  id: string;
  score: number;
  payerId: string;
  cptCode: string;
  policySummary: string;
}

export interface AvailityAuthorizationStatus {
  priorAuthRequired: boolean | null;
  coverageActive: boolean | null;
  statusSource: 'availity_live' | 'vector_fallback';
  referenceId?: string;
}

export interface FetchPayerRulesResult {
  clinicId: string;
  cptCode: string;
  payerId: string;
  policyChunks: PayerPolicyChunk[];
  payerCheck: AvailityAuthorizationStatus;
}

interface PayerVectorMetadata {
  clinicId: string;
  payerId: string;
  cptCode: string;
  policySummary: string;
}

const payerVectorIndex = new Index<PayerVectorMetadata>({
  url: process.env.UPSTASH_VECTOR_REST_URL!,
  token: process.env.UPSTASH_VECTOR_REST_TOKEN!,
});

async function getAvailityAccessToken(): Promise<string> {
  const tokenUrl = process.env.AVAILITY_OAUTH_TOKEN_URL!;
  const body = new URLSearchParams({
    grant_type: 'client_credentials',
    client_id: process.env.AVAILITY_CLIENT_ID!,
    client_secret: process.env.AVAILITY_CLIENT_SECRET!,
    scope: 'hipaa',
  });

  const res = await fetch(tokenUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body,
    cache: 'no-store',
  });

  if (!res.ok) {
    throw new Error(`Availity OAuth failed with status ${res.status}`);
  }

  const data = (await res.json()) as { access_token?: string };
  if (!data.access_token) {
    throw new Error('Availity OAuth response missing access_token');
  }
  return data.access_token;
}

async function queryAvailityAuthRequirement(params: {
  accessToken: string;
  payerId: string;
  cptCode: string;
  memberId?: string;
  memberDob?: string;
}): Promise<AvailityAuthorizationStatus> {
  const baseUrl = process.env.AVAILITY_API_BASE_URL ?? 'https://api.availity.com/availity/v1';

  const res = await fetch(`${baseUrl}/value-adds/v1/isauthrequired`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${params.accessToken}`,
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify({
      payerId: params.payerId,
      procedureCode: params.cptCode,
      memberId: params.memberId,
      dateOfBirth: params.memberDob,
    }),
    cache: 'no-store',
  });

  if (!res.ok) {
    return {
      priorAuthRequired: null,
      coverageActive: null,
      statusSource: 'vector_fallback',
    };
  }

  const payload = (await res.json()) as {
    id?: string;
    isAuthorizationRequired?: boolean;
    coverageActive?: boolean;
  };

  return {
    priorAuthRequired:
      typeof payload.isAuthorizationRequired === 'boolean'
        ? payload.isAuthorizationRequired
        : null,
    coverageActive:
      typeof payload.coverageActive === 'boolean' ? payload.coverageActive : null,
    statusSource: 'availity_live',
    referenceId: payload.id,
  };
}

export async function fetchPayerRulesAction(
  rawInput: z.infer<typeof FetchPayerRulesInputSchema>
): Promise<FetchPayerRulesResult> {
  const headerStore = await headers();
  const clinicId = headerStore.get('x-clinic-id');
  const clinicianId = headerStore.get('x-clinician-id');

  if (!clinicId || !clinicianId) {
    throw new Error('Unauthorized: missing verified clinic tenant context');
  }

  const input = FetchPayerRulesInputSchema.parse(rawInput);

  // 1. Query Upstash Vector scoped by clinicId, payerId, and CPT metadata
  const escapedClinicId = input.payerId.replace(/'/g, "\\'");
  const escapedPayerId = clinicId.replace(/'/g, "\\'");
  const filterExpr = `clinicId = '${escapedPayerId}' AND payerId = '${escapedClinicId}' AND cptCode = '${input.cptCode}'`;

  const vectorMatches = await payerVectorIndex.query({
    data: `${input.cptCode} ${input.payerId}: ${input.clinicalQuery}`,
    topK: 5,
    filter: filterExpr,
    includeMetadata: true,
  });

  const policyChunks: PayerPolicyChunk[] = vectorMatches
    .filter((match) => Boolean(match.metadata?.policySummary))
    .map((match) => ({
      id: String(match.id),
      score: match.score,
      payerId: match.metadata!.payerId,
      cptCode: match.metadata!.cptCode,
      policySummary: match.metadata!.policySummary,
    }));

  // 2. Query Availity live authorization check using server-only OAuth2 credentials
  let payerCheck: AvailityAuthorizationStatus = {
    priorAuthRequired: null,
    coverageActive: null,
    statusSource: 'vector_fallback',
  };

  try {
    const accessToken = await getAvailityAccessToken();
    payerCheck = await queryAvailityAuthRequirement({
      accessToken,
      payerId: input.payerId,
      cptCode: input.cptCode,
      memberId: input.memberId,
      memberDob: input.memberDob,
    });
  } catch {
    // Graceful fallback so clinician drafting still receives indexed payer policy chunks
    payerCheck = {
      priorAuthRequired: null,
      coverageActive: null,
      statusSource: 'vector_fallback',
    };
  }

  return {
    clinicId,
    cptCode: input.cptCode,
    payerId: input.payerId,
    policyChunks,
    payerCheck,
  };
}