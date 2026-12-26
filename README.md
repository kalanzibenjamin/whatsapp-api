# Clareon

Clareon is a WhatsApp-connected project service. Its primary workflow verifies that a person controls a phone number by asking them to send a one-time code to the linked WhatsApp account. The public verification page is available at `/verify`; the admin panel controls the workflow and optional legacy bot features.

Clareon uses Baileys to connect to WhatsApp Web. It is an unofficial integration and is not affiliated with or endorsed by WhatsApp.

## Verification flow

1. A user enters their own number on Clareon's `/verify` page, or the backend creates a verification request using the authenticated API.
2. The user sends the supplied one-time code to the linked Clareon WhatsApp number in a private chat.
3. Clareon checks the sender number and code, sends a verification result to the backend, then confirms success to the user.
4. Requests expire after 10 minutes by default, are single-use, and are stored with an HMAC of the code rather than the raw code.
5. If the sender number does not match the requested number, Clareon sends no verification reply.

The public page generates a cryptographically random six-digit code on the server. It is available only while WhatsApp is connected, number verification is enabled, and backend callback settings are valid. Public requests are rate-limited to five per phone number per hour and 30 requests per minute per Clareon instance.

### Backend to Clareon

Configure `CLAREON_BACKEND_TOKEN` in both Railway services using the same secret. Send:

```http
POST /api/projects/verifications
X-Clareon-Backend-Token: <CLAREON_BACKEND_TOKEN>
Content-Type: application/json
```

```json
{
  "requestId": "unique-backend-request-id",
  "phoneNumber": "+14155552671",
  "code": "839201",
  "expiresInSeconds": 600
}
```

`requestId` must be unique while active. Phone numbers must include the country calling code. The optional expiry must be between 30 and 3600 seconds. A phone number can have only one active request at a time.

A successful request returns its `requestId` and expiry. Repeating the same active `requestId`, phone number, and code is idempotent; reusing the ID with different details returns a conflict.

### Clareon to backend

Set `CLAREON_BACKEND_URL` to the backend origin. Use HTTPS, or the backend's private `*.railway.internal` hostname for Railway-to-Railway traffic. After successful verification Clareon sends a JSON `POST` to `/api/whatsapp/verification-result` by default, with a bearer token and `Idempotency-Key` header:

```json
{
  "requestId": "unique-backend-request-id",
  "phoneNumber": "14155552671",
  "status": "verified",
  "verifiedAt": "2026-12-23T10:00:00.000Z"
}
```

The backend should treat repeated callbacks with the same idempotency key as the same event. If the callback fails, Clareon keeps the request active so the user can retry. To use another callback path, set `CLAREON_VERIFICATION_CALLBACK_PATH` to a path on the same backend origin.

## Railway deployment

1. Deploy this repository as a Railway service with `npm start`.
2. Add a Railway Volume mounted at `/data`.
3. Set `SESSION_DIR=/data/session` and `PROJECTS_DATA_DIR=/data/projects` to persist the WhatsApp session, feature settings, and active verifications.
4. Set a strong `PANEL_PASSWORD`, `CLAREON_BACKEND_TOKEN`, and `CLAREON_BACKEND_URL` in Railway Variables. Set `CLAREON_VERIFICATION_CALLBACK_PATH` only if the default callback path differs.
5. Open the Railway domain (also printed in the service logs when `RAILWAY_PUBLIC_DOMAIN` is available) and sign in to the Clareon admin panel with username `admin` and the `PANEL_PASSWORD` value.
6. Scan the QR code shown in the panel with **WhatsApp → Settings → Linked devices → Link a device**. If needed, use the phone-number pairing-code form instead.
7. Share the public `/verify` page with users, or configure the backend to send verification requests to the bot URL it can reach. Prefer Railway private networking when both services are in the same project.

If `PANEL_PASSWORD` is omitted, Clareon generates one and prints it in the service logs. Keep the panel URL, password, backend token, pairing code, and WhatsApp session private. Never commit secrets or session files.

## Admin-managed features

The panel's **Project features** section persists global switches in `PROJECTS_DATA_DIR`:

- WhatsApp number verification is enabled by default.
- Existing bot commands, message/group automation, status automation, group event automation, and call handling are disabled by default.
- Admins can enable or disable these switches without redeploying.

The existing commands still have some of their own settings. The Clareon panel's feature switches act as a global gate over those legacy features. Command access defaults to private: non-owner users' commands are silently ignored, while the public verification-code flow remains available. Set `CLAREON_OWNER_NUMBER` to the owner's WhatsApp number using country code and digits only; configured sudo users also retain owner-level access. An owner can explicitly enable public commands with `.mode public`. WhatsApp error replies are sent to the linked account's own chat and marked unread instead of being sent in the original conversation.

## Local setup

Requires Node.js 18 or newer.

```bash
npm install
npm start
```

Set the Railway environment variables locally in an untracked `.env` file. The startup logs print `http://localhost:<PORT>` for local access. Scan the QR code shown in the panel (or request a pairing code), then configure the backend integration before creating verification requests.

### Local test mode without a backend

For local development only, set `CLAREON_TEST_MODE=true` in `.env` and restart Clareon. The page will generate codes and verify matching WhatsApp messages, but **no backend callback will be sent**. The page clearly labels this mode. Test mode is disabled automatically when `NODE_ENV=production`; never enable it in a production deployment.

## Attribution and use

This codebase includes code originally credited to Professor (2024), as well as Baileys and other dependencies. Preserve applicable source copyright and license notices when redistributing.

Use the software only with the consent of the people whose numbers are being verified, and in compliance with applicable laws and WhatsApp's terms. Do not use it to collect codes sent by WhatsApp or other services, or for unsolicited or bulk messaging.
