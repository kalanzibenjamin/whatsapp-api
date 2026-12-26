# Clareon WhatsApp Service

Clareon is a one-session WhatsApp service for a backend-owned frontend. It keeps the existing WhatsApp verification and legacy bot functions, but it does not serve a user interface.

The recommended architecture is:

```text
Other-site frontend
  -> Your backend
  -> Clareon WhatsApp service
  -> One linked WhatsApp number

Clareon WhatsApp service
  -> Verification callback
  -> Your backend
```

Your frontend should call only your backend. Your backend should validate users and proxy approved requests to Clareon.

## What Clareon provides

- One persistent WhatsApp session
- Pairing-code linking for a number added by your frontend
- WhatsApp status and feature configuration APIs
- Backend-created phone verification requests
- Verification callbacks to your backend
- Existing commands and automation, controlled by feature switches

Clareon does not provide:

- A browser UI
- Public verification pages
- Multiple WhatsApp sessions
- Direct frontend access to WhatsApp credentials

## Presence behavior

The linked number starts in WhatsApp's unavailable/offline presence state. It does not advertise `available` simply because the socket is connected.

When a command is received, including a command sent by the linked account itself, Clareon sends `available`, waits five seconds, and then returns the account to `unavailable`.

When a message matches an active verification request, Clareon also sends `available`, waits five seconds, and returns to `unavailable`.

This applies only to incoming command messages:

- Normal messages do not mark the account available
- Verification messages do not change presence
- Status updates do not change presence
- Verification messages mark the account available
- Commands sent by the linked account itself mark the account available

The account can still briefly appear active while a command is being handled. This is the only intentional active-presence window.

## Environment variables

### Clareon service

```env
# Required: backend -> Clareon control API authentication
CLAREON_SERVICE_TOKEN=generate-a-long-random-secret

# Required for verification callbacks and backend-created requests
CLAREON_BACKEND_TOKEN=another-long-random-secret
CLAREON_BACKEND_URL=https://your-backend.example.com

# Optional; defaults to /api/whatsapp/verification-result
CLAREON_VERIFICATION_CALLBACK_PATH=/api/whatsapp/verification-result

# Persistent storage
SESSION_DIR=/data/session
PROJECTS_DATA_DIR=/data/projects
PORT=3000
```

Use different values for `CLAREON_SERVICE_TOKEN` and `CLAREON_BACKEND_TOKEN`.

`CLAREON_SERVICE_TOKEN` authenticates your backend when it calls Clareon control endpoints.

`CLAREON_BACKEND_TOKEN` authenticates:

- Your backend when it creates verification requests in Clareon
- Clareon when it sends verification callbacks to your backend

### Your backend

```env
WHATSAPP_SERVICE_URL=https://clareon.example.com
WHATSAPP_SERVICE_TOKEN=same-value-as-CLAREON_SERVICE_TOKEN
```

Your backend should keep `WHATSAPP_SERVICE_TOKEN` private and never expose it to browser JavaScript.

## Service API

All control routes require:

```http
X-Clareon-Service-Token: <CLAREON_SERVICE_TOKEN>
```

| Method | Route | Purpose |
|---|---|---|
| `GET` | `/healthz` | Health check; no authentication |
| `GET` | `/api/whatsapp/status` | Current connection and linking status |
| `POST` | `/api/whatsapp/pairing-code` | Request a pairing code for one international number |
| `GET` | `/api/whatsapp/features` | Read feature switches and pending verification count |
| `PUT` | `/api/whatsapp/features` | Update feature switches |
| `GET` | `/api/whatsapp/verification/status` | Verification queue, callback, attempt, and success metrics |
| `GET` | `/api/whatsapp/verification/config` | Read runtime verification settings and setting constraints |
| `PUT` | `/api/whatsapp/verification/config` | Update runtime verification settings |
| `GET` | `/api/whatsapp/verifications/{requestId}` | Read one request's lifecycle status |
| `DELETE` | `/api/whatsapp/verifications/{requestId}` | Cancel an active request |
| `POST` | `/api/projects/verifications` | Create a backend verification request |

The verification request route uses `X-Clareon-Backend-Token`, not `X-Clareon-Service-Token`.

## Connecting your backend

### 1. Add a number from your frontend

The frontend submits the number to your backend:

```http
POST /api/whatsapp/pairing-code
Content-Type: application/json

{
  "phoneNumber": "+14155552671"
}
```

Your backend should:

1. Authenticate the frontend user.
2. Validate the number.
3. Call Clareon:

```http
POST <WHATSAPP_SERVICE_URL>/api/whatsapp/pairing-code
X-Clareon-Service-Token: <WHATSAPP_SERVICE_TOKEN>
Content-Type: application/json

{
  "phoneNumber": "+14155552671"
}
```

4. Return the pairing code to your frontend.
5. Display the code in your frontend.
6. Poll your backend status endpoint until `connected` is `true`.

Clareon status response:

```json
{
  "connection": "open",
  "connected": true,
  "registered": true,
  "phoneNumber": "+14155552671",
  "botPhoneNumber": "14155552671",
  "error": null,
  "qrCode": null
}
```

If the number is already linked, pairing-code requests are rejected with HTTP `409`.

### 2. Configure existing functions

Your backend can proxy feature updates to Clareon:

```http
PUT <WHATSAPP_SERVICE_URL>/api/whatsapp/features
X-Clareon-Service-Token: <WHATSAPP_SERVICE_TOKEN>
Content-Type: application/json

{
  "features": {
    "verification": true,
    "commands": false,
    "messageAutomation": false,
    "statusAutomation": false,
    "groupEvents": false,
    "callHandling": false
  }
}
```

Available switches:

- `verification`: accept backend-created verification requests
- `commands`: existing WhatsApp commands
- `messageAutomation`: replies, moderation, and message-triggered functions
- `statusAutomation`: status handling
- `groupEvents`: group membership event handling
- `callHandling`: configured call handling

The current command-mode behavior remains unchanged. Use the existing private/public command setting and owner/sudo configuration.

### 3. Create verification requests

Your backend creates a request in Clareon:

```http
POST <WHATSAPP_SERVICE_URL>/api/projects/verifications
X-Clareon-Backend-Token: <CLAREON_BACKEND_TOKEN>
Content-Type: application/json

{
  "requestId": "unique-backend-request-id",
  "phoneNumber": "+14155552671",
  "code": "839201",
  "expiresInSeconds": 600
}
```

The request:

- Must have a unique `requestId`
- Requires an international phone number
- Requires a 4–16 character alphanumeric code
- Allows expiry between 30 and 3600 seconds
- Stores only an HMAC digest of the code
- Allows only one active request per phone number

## Verification safeguards

Clareon applies the following configurable safeguards to verification messages:

- The sender number must match the active request phone number.
- The submitted code must match the stored HMAC digest.
- Wrong-code attempts are limited by `CLAREON_VERIFICATION_ATTEMPT_LIMIT`.
- A short cooldown prevents rapid repeated attempts.
- Reaching the limit temporarily blocks further attempts.
- Matching requests are processed through a bounded queue.
- A short randomized jitter prevents a burst of callbacks and replies.
- Backend callbacks retry transient failures with exponential backoff.
- Callback retries use the same `Idempotency-Key`, so your backend can safely process duplicates.
- Failed callbacks are persisted and retried automatically.
- Request creation is rate-limited per phone number.
- Request lifecycle events are written to a safe audit file.
- Metrics survive process restarts.
- Monitoring alerts are sent to the backend at configured thresholds.
- Shutdown waits for active verification work and saves state.

### Managing settings from your super-admin site

The settings API is intended to be called by your backend, not directly from browser code. Keep `CLAREON_SERVICE_TOKEN` on the server and proxy the requests through an authenticated super-admin endpoint.

Read the active settings and their validation metadata:

```http
GET <WHATSAPP_SERVICE_URL>/api/whatsapp/verification/config
X-Clareon-Service-Token: <WHATSAPP_SERVICE_TOKEN>
```

Update one or more settings:

```http
PUT <WHATSAPP_SERVICE_URL>/api/whatsapp/verification/config
X-Clareon-Service-Token: <WHATSAPP_SERVICE_TOKEN>
Content-Type: application/json

{
  "settings": {
    "attemptLimit": 4,
    "cooldownMs": 3000,
    "wrongCodeMessage": "❌ That code is not correct. Please try again."
  }
}
```

The response includes the active `settings` and a `schema` containing each setting's type, label, and numeric limits where applicable. Updates are validated, applied immediately, and saved in `PROJECTS_DATA_DIR/verification-config.json`. Only changed values are persisted; environment values provide the initial defaults. Invalid or unknown settings return HTTP `400`.

`CLAREON_SERVICE_TOKEN`, backend credentials and URLs, callback path, and filesystem paths remain deployment-managed and are not editable through this API.

The environment values below provide bootstrap defaults when no saved override exists:

```env
CLAREON_VERIFICATION_ATTEMPT_LIMIT=5
CLAREON_VERIFICATION_COOLDOWN_MS=2000
CLAREON_VERIFICATION_BLOCK_DURATION_MS=900000
CLAREON_VERIFICATION_CONCURRENCY=2
CLAREON_VERIFICATION_CALLBACK_RETRIES=3
CLAREON_VERIFICATION_CALLBACK_RETRY_DELAY_MS=1000
CLAREON_VERIFICATION_RECOVERY_INTERVAL_MS=30000
CLAREON_VERIFICATION_CREATION_LIMIT=5
CLAREON_VERIFICATION_CREATION_WINDOW_MS=3600000
CLAREON_VERIFICATION_AUDIT_MAX_ENTRIES=5000
CLAREON_VERIFICATION_ALERT_PATH=/api/whatsapp/verification-alert
CLAREON_VERIFICATION_ALERT_COOLDOWN_MS=300000
CLAREON_VERIFICATION_ALERT_CALLBACK_FAILURE_THRESHOLD=3
CLAREON_VERIFICATION_ALERT_QUEUE_THRESHOLD=50
```

When `CLAREON_VERIFICATION_JITTER_MS` is unset, matching verifications wait a random `500–1500 ms` before callback processing. Set it to `0` only when deterministic timing is required. Runtime updates through the settings API take precedence over these environment defaults.

The following response messages are configurable:

```env
CLAREON_VERIFICATION_WRONG_CODE_MESSAGE=
CLAREON_VERIFICATION_COOLDOWN_MESSAGE=
CLAREON_VERIFICATION_BLOCKED_MESSAGE=
CLAREON_VERIFICATION_CALLBACK_FAILURE_MESSAGE=
CLAREON_VERIFICATION_SUCCESS_MESSAGE=
```

Empty values use the built-in defaults.

### Verification status

Your backend can call:

```http
GET <WHATSAPP_SERVICE_URL>/api/whatsapp/verification/status
X-Clareon-Service-Token: <WHATSAPP_SERVICE_TOKEN>
```

The response includes:

- Pending request count
- Active and queued verification work
- Created, expired, wrong-code, blocked, and verified counts
- Callback success, failure, and retry counts
- Persisted callback dead-letter count
- Cancelled and recovered request counts
- Last structured event

The service writes structured verification events to logs. Codes, HMAC digests, backend tokens, and service tokens are never included.

### Request status and cancellation

Your backend can read a request by ID:

```http
GET <WHATSAPP_SERVICE_URL>/api/whatsapp/verifications/<requestId>
X-Clareon-Service-Token: <WHATSAPP_SERVICE_TOKEN>
```

The status is one of:

- `pending`
- `blocked`
- `callback_failed`
- `verified`
- `canceled`
- `expired`

An active request can be canceled:

```http
DELETE <WHATSAPP_SERVICE_URL>/api/whatsapp/verifications/<requestId>
X-Clareon-Service-Token: <WHATSAPP_SERVICE_TOKEN>
```

Cancellation is idempotent for an already-canceled request. A completed request cannot be canceled.

### Callback recovery and monitoring

If a callback exhausts retries, Clareon persists it in `verification-dead-letters.json`. The recovery timer retries persisted callbacks automatically. A successful recovery removes the active request and records a `verified` audit event.

At configured thresholds, Clareon sends a signed monitoring alert to:

```text
<CLAREON_BACKEND_URL>/api/whatsapp/verification-alert
```

The alert uses the same bearer token and `X-Clareon-Signature` header as verification callbacks.

The following files are stored under `PROJECTS_DATA_DIR`:

- `verification-requests.json`: active requests
- `verification-audit.json`: lifecycle audit entries
- `verification-dead-letters.json`: callbacks awaiting recovery
- `verification-metrics.json`: persisted metrics
- `verification-phone-rates.json`: per-phone creation timestamps

These files contain no raw verification codes.

### 4. Receive verification callbacks

After the linked WhatsApp number receives the matching code, Clareon posts to:

```text
<CLAREON_BACKEND_URL>/api/whatsapp/verification-result
```

The callback contains:

```json
{
  "requestId": "unique-backend-request-id",
  "phoneNumber": "14155552671",
  "status": "verified",
  "verifiedAt": "2026-12-26T06:21:51.443Z"
}
```

Headers:

```http
Authorization: Bearer <CLAREON_BACKEND_TOKEN>
Idempotency-Key: <requestId>
X-Clareon-Signature: sha256=<HMAC-SHA256-of-request-body>
Content-Type: application/json
```

Your backend should make this endpoint idempotent and use the request ID or idempotency key to avoid duplicate updates.

The signature is calculated with `CLAREON_BACKEND_TOKEN` over the exact JSON request body. Verify it before processing the callback.

## Deployment

### Railway

1. Deploy this repository as a Railway service using `npm start`.
2. Add a Railway volume mounted at `/data`.
3. Configure:

```env
SESSION_DIR=/data/session
PROJECTS_DATA_DIR=/data/projects
CLAREON_SERVICE_TOKEN=<secret>
CLAREON_BACKEND_TOKEN=<secret>
CLAREON_BACKEND_URL=<backend URL>
```

4. Configure `WHATSAPP_SERVICE_URL` and `WHATSAPP_SERVICE_TOKEN` in your backend.
5. Call the backend pairing-code endpoint from your frontend.
6. Scan or enter the returned pairing code with WhatsApp.
7. Poll the backend status endpoint until the number is connected.

For Railway-to-Railway callbacks, use the backend's private `*.railway.internal` URL. Public callbacks must use HTTPS.

### Local development

Requirements:

- Node.js 18 or newer
- A backend that can receive callbacks

```bash
npm install
cp .env.example .env
npm start
```

Set the required variables in `.env`, then call the service APIs through your backend.

For local test mode without a backend callback:

```env
CLAREON_TEST_MODE=true
NODE_ENV=development
```

Test mode generates a local test secret and verifies matching messages without sending callbacks. It is disabled automatically when `NODE_ENV=production`.

## Security

- Never expose `CLAREON_SERVICE_TOKEN` or `CLAREON_BACKEND_TOKEN` to browser JavaScript.
- Keep the WhatsApp service URL private when possible.
- Put authentication and authorization in your backend.
- Use HTTPS for public service and callback URLs.
- Never commit `.env`, session files, or `PROJECTS_DATA_DIR`.
- Keep one service instance for one WhatsApp session.
- If a second instance uses the same session directory, WhatsApp may replace the first session.

## Existing bot functions

The existing commands and automation handlers remain available. Feature switches are read from `PROJECTS_DATA_DIR`.

The command access mode remains:

- Private: owner/sudo only
- Public: all users

For group administration, existing group-admin checks remain in the command handlers.
