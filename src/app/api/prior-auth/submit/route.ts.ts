import { NextRequest, NextResponse } from 'next/server';
import { S3Client, GetObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import { Redis } from '@upstash/redis';
import { z } from 'zod';
import { PriorAuthDraftSchema } from '@/lib/server/prompt-builder';

const SUBMIT_ALLOWED_ROLES = new Set(['clinician', 'admin']);

const SubmitPriorAuthBodySchema = z.object({
  encounterId: z.string().min(1),
  payerId: z.string().min(1),
  referralPdfS3Key: z.string().min(1).optional(),
  approvedDraft: PriorAuthDraftSchema,
});

const redis = Redis.fromEnv();

const s3 = new S3Client({
  region: process.env.AWS_REGION!,
  credentials: {
    accessKeyId: process.env.AWS_ACCESS_KEY_ID!,
    secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY!,
  },
});

const VAULT_BUCKET = process.env.AWS_S3_PHI_VAULT_BUCKET!;

export async function POST(req: NextRequest) {
  // 1. Verify upstream middleware tenant & role headers
  const clinicId = req.headers.get('x-clinic-id');
  const clinicianId = req.headers.get('x-clinician-id');
  const userRole = req.headers.get('x-user-role') ?? '';
  const idempotencyKey = req.headers.get('x-idempotency-key');

  if (!clinicId || !clinicianId) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  if (!SUBMIT_ALLOWED_ROLES.has(userRole)) {
    return NextResponse.json(
      { error: 'Forbidden: only clinicians or clinic admins may submit prior authorizations' },
      { status: 403 }
    );
  }

  if (!idempotencyKey || idempotencyKey.length < 12) {
    return NextResponse.json(
      { error: 'Bad Request: missing or invalid X-Idempotency-Key header' },
      { status: 400 }
    );
  }

  const parsedBody = SubmitPriorAuthBodySchema.safeParse(await req.json());
  if (!parsedBody.success) {
    return NextResponse.json(
      { error: 'Invalid prior-authorization payload', details: parsedBody.error.flatten() },
      { status: 422 }
    );
  }

  const { encounterId, payerId, referralPdfS3Key, approvedDraft } = parsedBody.data;
  const redisLockKey = `medledger:idempotency:pa:${clinicId}:${idempotencyKey}`;

  // 2. Check or acquire idempotency lock in Upstash Redis (24h TTL)
  const existingReceipt = await redis.get<{ submissionId: string; status: string }>(redisLockKey);
  if (existingReceipt) {
    return NextResponse.json(
      { duplicate: true, ...existingReceipt },
      { status: 200 }
    );
  }

  const acquired = await redis.set(
    redisLockKey,
    { submissionId: 'PENDING', status: 'PROCESSING' },
    { nx: true, ex: 86400 }
  );

  if (!acquired) {
    return NextResponse.json(
      { error: 'Conflict: prior-authorization submission already in progress' },
      { status: 409 }
    );
  }

  try {
    // 3. Enforce tenant prefix on S3 referral PDF key and fetch attachment server-side
    let referralBase64: string | undefined;
    if (referralPdfS3Key) {
      const expectedPrefix = `clinics/${clinicId}/referrals/`;
      if (!referralPdfS3Key.startsWith(expectedPrefix)) {
        await redis.del(redisLockKey);
        return NextResponse.json(
          { error: 'Forbidden: attachment key outside clinic S3 namespace' },
          { status: 403 }
        );
      }

      const s3Obj = await s3.send(
        new GetObjectCommand({
          Bucket: VAULT_BUCKET,
          Key: referralPdfS3Key,
        })
      );
      const bytes = await s3Obj.Body?.transformToByteArray();
      if (bytes) {
        referralBase64 = Buffer.from(bytes).toString('base64');
      }
    }

    // 4. Dispatch approved PA packet to Athenahealth / Payer gateway
    const gatewayRes = await fetch(`${process.env.EHR_GATEWAY_BASE_URL}/fhir/r4/Claim/$submit`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${process.env.EHR_GATEWAY_API_TOKEN}`,
        'Content-Type': 'application/fhir+json',
        'X-Clinic-Tenant': clinicId,
        'X-Idempotency-Key': idempotencyKey,
      },
      body: JSON.stringify({
        resourceType: 'Claim',
        use: 'preauthorization',
        status: 'active',
        encounterId,
        payerId,
        draft: approvedDraft,
        supportingAttachmentBase64: referralBase64,
      }),
    });

    if (!gatewayRes.ok) {
      await redis.del(redisLockKey);
      return NextResponse.json(
        { error: 'Upstream EHR/Payer submission failed' },
        { status: 502 }
      );
    }

    const gatewayPayload = (await gatewayRes.json()) as {
      claimResponseId: string;
      disposition: string;
    };

    // 5. Store encrypted submission receipt in AWS S3 (SSE-KMS)
    const receiptKey = `clinics/${clinicId}/receipts/${encounterId}/${gatewayPayload.claimResponseId}.json`;
    await s3.send(
      new PutObjectCommand({
        Bucket: VAULT_BUCKET,
        Key: receiptKey,
        Body: JSON.stringify({
          submissionId: gatewayPayload.claimResponseId,
          clinicId,
          clinicianId,
          encounterId,
          payerId,
          disposition: gatewayPayload.disposition,
          submittedAt: new Date().toISOString(),
        }),
        ContentType: 'application/json',
        ServerSideEncryption: 'aws:kms',
      })
    );

    // 6. Persist final receipt in Redis idempotency cache & log HIPAA audit record
    const receiptSummary = {
      submissionId: gatewayPayload.claimResponseId,
      status: gatewayPayload.disposition,
    };

    await redis.set(redisLockKey, receiptSummary, { ex: 86400 });
    await persistSubmissionAuditRecord({
      clinicId,
      clinicianId,
      encounterId,
      submissionId: gatewayPayload.claimResponseId,
      receiptS3Key: receiptKey,
    });

    return NextResponse.json(
      { duplicate: false, ...receiptSummary },
      { status: 201 }
    );
  } catch (err) {
    await redis.del(redisLockKey);
    throw err;
  }
}

async function persistSubmissionAuditRecord(_record: Record<string, unknown>) {
  // Prisma PostgreSQL insert into EncounterSubmission & HipaaAuditLog
}