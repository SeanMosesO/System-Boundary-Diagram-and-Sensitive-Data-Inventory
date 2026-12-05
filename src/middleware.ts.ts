import { NextResponse, type NextRequest } from 'next/server';
import { clerkMiddleware, createRouteMatcher } from '@clerk/nextjs/server';
import { Ratelimit } from '@upstash/ratelimit';
import { Redis } from '@upstash/redis';

const ALLOWED_CLINIC_ROLES = new Set(['clinician', 'admin', 'intake_coordinator']);

const isProtectedApiRoute = createRouteMatcher([
  '/api/intake(.*)',
  '/api/prior-auth(.*)',
]);

const isProtectedPageRoute = createRouteMatcher([
  '/intake(.*)',
  '/prior-auth(.*)',
  '/dashboard(.*)',
]);

// Server-only Upstash Redis client and sliding-window limiter per clinic tenant
const redis = Redis.fromEnv();

const clinicRateLimiter = new Ratelimit({
  redis,
  limiter: Ratelimit.slidingWindow(60, '1 m'),
  prefix: 'medledger:ratelimit:clinic',
  analytics: true,
});

interface ClinicSessionClaims {
  clinic_id?: string;
  clinic_role?: string;
  org_id?: string;
  org_role?: string;
}

export default clerkMiddleware(async (auth, req: NextRequest) => {
  const isApi = isProtectedApiRoute(req);
  const isPage = isProtectedPageRoute(req);

  if (!isApi && !isPage) {
    return NextResponse.next();
  }

  const session = await auth();

  if (!session.userId) {
    if (isApi) {
      return NextResponse.json({ error: 'Unauthorized: active session required' }, { status: 401 });
    }
    return session.redirectToSignIn({ returnBackUrl: req.url });
  }

  // Extract tenant and role from Clerk session claims
  const claims = (session.sessionClaims ?? {}) as ClinicSessionClaims;
  const clinicId = claims.clinic_id ?? claims.org_id ?? '';
  const rawRole = (claims.clinic_role ?? claims.org_role ?? '').replace(/^org:/, '');

  if (!clinicId) {
    return isApi
      ? NextResponse.json({ error: 'Forbidden: missing clinic tenant assignment' }, { status: 403 })
      : NextResponse.redirect(new URL('/onboarding/select-clinic', req.url));
  }

  if (!ALLOWED_CLINIC_ROLES.has(rawRole)) {
    return isApi
      ? NextResponse.json({ error: 'Forbidden: insufficient clinical role' }, { status: 403 })
      : NextResponse.redirect(new URL('/unauthorized', req.url));
  }

  // Enforce per-clinic rate limits on protected API routes (fail-closed on Redis errors)
  let rateLimitHeaders: Record<string, string> = {};

  if (isApi) {
    try {
      const { success, limit, remaining, reset } = await clinicRateLimiter.limit(clinicId);
      rateLimitHeaders = {
        'X-RateLimit-Limit': String(limit),
        'X-RateLimit-Remaining': String(Math.max(0, remaining)),
        'X-RateLimit-Reset': String(reset),
      };

      if (!success) {
        const retryAfterSeconds = Math.max(1, Math.ceil((reset - Date.now()) / 1000));
        return NextResponse.json(
          { error: 'Too Many Requests: clinic rate limit exceeded' },
          {
            status: 429,
            headers: {
              ...rateLimitHeaders,
              'Retry-After': String(retryAfterSeconds),
            },
          }
        );
      }
    } catch {
      return NextResponse.json(
        { error: 'Service Unavailable: rate limiter check failed' },
        { status: 503 }
      );
    }
  }

  // Strip any spoofed incoming identity headers and inject verified context
  const requestHeaders = new Headers(req.headers);
  requestHeaders.delete('x-clinic-id');
  requestHeaders.delete('x-clinician-id');
  requestHeaders.delete('x-user-role');

  requestHeaders.set('x-clinic-id', clinicId);
  requestHeaders.set('x-clinician-id', session.userId);
  requestHeaders.set('x-user-role', rawRole);

  const response = NextResponse.next({
    request: {
      headers: requestHeaders,
    },
  });

  for (const [key, value] of Object.entries(rateLimitHeaders)) {
    response.headers.set(key, value);
  }

  return response;
});

export const config = {
  matcher: [
    // Skip Next.js internals and static assets
    '/((?!_next|[^?]*\\.(?:html?|css|js(?!on)|jpe?g|webp|png|gif|svg|ttf|woff2?|ico|csv|docx?|xlsx?|zip|webmanifest)).*)',
    '/(api|trpc)(.*)',
  ],
};