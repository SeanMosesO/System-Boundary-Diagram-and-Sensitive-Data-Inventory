import { NextRequest, NextResponse } from 'next/server';
import Anthropic from '@anthropic-ai/sdk';
import { buildPriorAuthPrompt, PriorAuthDraftSchema } from '@/lib/server/prompt-builder';

const anthropic = new Anthropic({
  apiKey: process.env.ANTHROPIC_API_KEY, // Server-only secret
});

export async function POST(req: NextRequest) {
  // Verified upstream by middleware.ts via HttpOnly session cookie
  const clinicId = req.headers.get('x-clinic-id');
  const clinicianId = req.headers.get('x-clinician-id');
  if (!clinicId || !clinicianId) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const { encounterId, cptCode, rawClinicalNotes } = await req.json();

  // Fetch patient identifiers & pgvector payer chunks server-side (never sent to client)
  const patientIdentifiers = await fetchPatientIdentifiersFromPostgres(encounterId, clinicId);
  const payerPolicyChunks = await queryPgVectorPayerRules(cptCode, clinicId);

  const { systemPrompt, userMessage, auditMetadata } = buildPriorAuthPrompt({
    rawClinicalNotes,
    patientIdentifiers,
    cptCode,
    payerPolicyChunks,
  });

  // Record HIPAA minimum-necessary redaction audit log in PostgreSQL
  await writeHipaaAuditLog({
    clinicId,
    clinicianId,
    encounterId,
    action: 'MODEL_DRAFT_REQUEST',
    redactionCount: auditMetadata.redactionCount,
  });

  const encoder = new TextEncoder();

  const stream = new ReadableStream({
    async start(controller) {
      let fullJsonBuffer = '';

      const anthropicStream = await anthropic.messages.stream({
        model: 'claude-sonnet-4-20250514',
        max_tokens: 1500,
        system: systemPrompt,
        messages: [{ role: 'user', content: userMessage }],
      });

      for await (const event of anthropicStream) {
        if (event.type === 'content_block_delta' && event.delta.type === 'text_delta') {
          fullJsonBuffer += event.delta.text;
          controller.enqueue(
            encoder.encode(`data: ${JSON.stringify({ type: 'delta', text: event.delta.text })}\n\n`)
          );
        }
      }

      // Validate final structured output before signaling completion to client
      const parsed = PriorAuthDraftSchema.safeParse(JSON.parse(fullJsonBuffer));
      controller.enqueue(
        encoder.encode(
          `data: ${JSON.stringify({
            type: 'done',
            valid: parsed.success,
            draft: parsed.success ? parsed.data : null,
          })}\n\n`
        )
      );
      controller.close();
    },
  });

  return new Response(stream, {
    headers: {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-store, no-transform',
      Connection: 'keep-alive',
    },
  });
}

// Stubbed server data-layer helpers
async function fetchPatientIdentifiersFromPostgres(_encounterId: string, _clinicId: string): Promise<string[]> {
  return [];
}
async function queryPgVectorPayerRules(_cptCode: string, _clinicId: string) {
  return [{ id: 'POL-2026-01', text: 'Requires >= 6 weeks conservative physical therapy.' }];
}
async function writeHipaaAuditLog(_entry: Record<string, unknown>) {}