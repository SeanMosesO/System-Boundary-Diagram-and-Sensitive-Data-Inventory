# System Boundary Diagram and Sensitive Data Inventory

## (a) System Boundary Diagram

```mermaid
flowchart LR
    subgraph Client["Client (Browser)"]
        direction TB
        IntakeUI["Clinical Intake & Prior-Auth UI (React/Next.js)"]
        DraftState["Ephemeral Draft & Stream Renderer (Client State)"]
    end

    subgraph Server["Server (Next.js App Router)"]
        direction TB
        Middleware["Auth & Clinic Tenant Middleware (middleware.ts)"]
        StreamRoute["/api/intake/stream (SSE Route Handler)"]
        AuthRoute["/api/prior-auth/submit (Route Handler)"]
        PayerAction["fetchPayerRulesAction (Server Action)"]
    end

    subgraph Model["Model Layer"]
        direction TB
        PromptBuilder["De-identified Clinical Prompt Builder"]
        AnthropicAPI["Anthropic Messages API (Claude)"]
        SchemaParser["Structured Prior-Auth JSON & Stream Parser"]
    end

    subgraph Data["Data Layer"]
        direction TB
        Postgres["PostgreSQL via Prisma (Patients, Encounters, Audit Logs)"]
        PgVector["pgvector Store (Indexed Payer Policy Chunks)"]
        S3Vault["AWS S3 Bucket (Scanned Referral PDFs & Lab Reports)"]
        RedisCache["Upstash Redis (Rate Limits & Ephemeral Session Locks)"]
    end

    subgraph External["External Tools"]
        direction TB
        ClerkAuth["Clerk Auth (Clinician SSO & MFA)"]
        PayerAPI["Availity / Payer Eligibility & PA API"]
        EHRWebhook["Athenahealth FHIR Webhook & R4 API"]
    end

    %% Client <-> Server
    IntakeUI -->|"Clinician session cookie + intake draft payload"| Middleware
    Middleware -->|"Validated userId, clinicId & role claims"| StreamRoute
    DraftState -->|"Prior-auth submission request + idempotency key"| AuthRoute
    IntakeUI -->|"CPT/ICD-10 lookup request"| PayerAction
    StreamRoute -->|"Server-Sent Events (SSE) token stream & citation blocks"| DraftState

    %% Server <-> Data
    StreamRoute -->|"Read/write encounter record & HIPAA access audit log"| Postgres
    StreamRoute -->|"Check/increment per-clinic rate limit & stream lock"| RedisCache
    AuthRoute -->|"Fetch signed referral PDF & store PA submission receipt"| S3Vault
    PayerAction -->|"Query payer policy embeddings by CPT + insurer"| PgVector

    %% Server <-> Model
    StreamRoute -->|"Redacted clinical summary + retrieved policy excerpts"| PromptBuilder
    PromptBuilder -->|"System prompt, clinical context & tool/JSON schema"| AnthropicAPI
    AnthropicAPI -->|"Token stream & structured JSON draft"| SchemaParser
    SchemaParser -->|"Validated prior-auth draft + confidence flags"| StreamRoute

    %% Server <-> External
    Middleware -->|"Verify JWT & clinic membership"| ClerkAuth
    PayerAction -->|"Real-time benefit check & PA rule query"| PayerAPI
    AuthRoute -->|"Push approved PA packet & receive EHR encounter webhook"| EHRWebhook