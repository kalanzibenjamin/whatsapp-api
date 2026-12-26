const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { after, test } = require('node:test')
const { once } = require('node:events')

const dataDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'clareon-projects-'))
process.env.PROJECTS_DATA_DIR = dataDirectory
process.env.CLAREON_BACKEND_TOKEN = 'test-backend-token'
process.env.CLAREON_BACKEND_URL = 'http://127.0.0.1:9999'
process.env.CLAREON_VERIFICATION_JITTER_MS = '0'
process.env.CLAREON_VERIFICATION_CALLBACK_RETRY_DELAY_MS = '0'

const features = require('../projects/features')
const verification = require('../projects/verification')
const { startWebServer } = require('../web')
const QRCode = require('qrcode')

after(() => {
    fs.rmSync(dataDirectory, { recursive: true, force: true })
})

test('project feature defaults keep legacy behavior disabled', () => {
    const state = features.getFeatures()
    assert.equal(state.verification, true)
    assert.equal(state.commands, false)
    assert.equal(state.messageAutomation, false)
    assert.equal(state.statusAutomation, false)
    assert.equal(state.groupEvents, false)
    assert.equal(state.callHandling, false)

    features.updateFeatures({ commands: true })
    assert.equal(features.isEnabled('commands'), true)
    assert.equal(features.isEnabled('messageAutomation'), false)
})

test('verification requests validate input and persist only a keyed code digest', async t => {
    assert.equal(verification.isBackendAuthorized({
        headers: { 'x-clareon-backend-token': 'test-backend-token' }
    }), true)
    assert.equal(verification.isBackendAuthorized({
        headers: { 'x-clareon-backend-token': 'wrong-token' }
    }), false)

    assert.throws(() => verification.createVerificationRequest({
        requestId: 'invalid-phone',
        phoneNumber: '555',
        code: '839201'
    }), /international number/)

    const request = verification.createVerificationRequest({
        requestId: 'request-1',
        phoneNumber: '+1 (415) 555-2671',
        code: 'AbC-1234'
    })
    assert.equal(request.alreadyExists, undefined)
    assert.equal(verification.createVerificationRequest({
        requestId: 'request-1',
        phoneNumber: '14155552671',
        code: 'abc1234'
    }).alreadyExists, true)

    const stored = fs.readFileSync(path.join(dataDirectory, 'verification-requests.json'), 'utf8')
    assert.equal(stored.includes('AbC-1234'), false)
    assert.equal(stored.includes('ABC1234'), false)
    assert.match(stored, /"codeDigest"/)
    assert.throws(() => verification.createVerificationRequest({
        requestId: 'request-2',
        phoneNumber: '14155552671',
        code: 'another1'
    }), /already active/)

    const originalFetch = global.fetch
    let callback
    let failCallback = true
    global.fetch = async (url, options) => {
        callback = { url: String(url), options }
        if (failCallback) {
            failCallback = false
            return { ok: false, status: 503 }
        }
        return { ok: true, status: 200 }
    }
    t.after(() => {
        global.fetch = originalFetch
    })

    const sentMessages = []
    const sock = {
        sendMessage: async (jid, payload, options) => sentMessages.push({ jid, payload, options })
    }
    const wrongSenderHandled = await verification.handleVerificationMessage(sock, {
        key: { remoteJid: '14155552672@s.whatsapp.net', fromMe: false },
        message: { conversation: 'ABC1234' }
    })
    assert.equal(wrongSenderHandled, false)

    const wrongCodeMessage = {
        key: { remoteJid: '14155552671@s.whatsapp.net', fromMe: false },
        message: { conversation: 'WRONGCODE' }
    }
    const wrongCodeHandled = await verification.handleVerificationMessage(sock, wrongCodeMessage)
    assert.equal(wrongCodeHandled, true)
    assert.equal(callback, undefined)
    assert.equal(sentMessages.at(-1).jid, '14155552671@s.whatsapp.net')
    assert.equal(sentMessages.at(-1).payload.text, '❌ The verification code is incorrect. Please try again.')
    assert.equal(sentMessages.at(-1).options.quoted, wrongCodeMessage)

    const retryMessage = {
        key: {
            remoteJid: 'opaque-user-id@lid',
            remoteJidAlt: '14155552671@s.whatsapp.net',
            fromMe: false
        },
        message: { conversation: 'abc-1234' }
    }
    const retryHandled = await verification.handleVerificationMessage(sock, retryMessage)
    assert.equal(retryHandled, true)
    assert.equal(verification.getPendingCount(), 0)
    assert.equal(sentMessages.at(-1).payload.text, '✅ Your phone number has been verified.')

    const verifiedMessage = {
        key: { remoteJid: '14155552671@s.whatsapp.net', fromMe: false },
        message: { conversation: 'abc-1234' }
    }
    assert.equal(verification.getPendingCount(), 0)
    assert.equal(callback.url, 'http://127.0.0.1:9999/api/whatsapp/verification-result')
    assert.equal(callback.options.headers['Idempotency-Key'], 'request-1')
    assert.match(callback.options.headers['X-Clareon-Signature'], /^sha256=[a-f0-9]{64}$/)
    const expectedSignature = crypto.createHmac('sha256', 'test-backend-token')
        .update(callback.options.body)
        .digest('hex')
    assert.equal(callback.options.headers['X-Clareon-Signature'], `sha256=${expectedSignature}`)
    assert.equal(verification.getVerificationStatus().callbackRetries, 1)
    const callbackBody = JSON.parse(callback.options.body)
    const { verifiedAt, ...callbackFields } = callbackBody
    assert.deepEqual(callbackFields, {
        requestId: 'request-1',
        phoneNumber: '14155552671',
        status: 'verified'
    })
    assert.equal(Number.isNaN(Date.parse(verifiedAt)), false)
    assert.equal(sentMessages.at(-1).payload.text, '✅ Your phone number has been verified.')
    assert.equal(sentMessages.at(-1).options.quoted, retryMessage)
    assert.equal(verification.getPendingCount(), 0)
})

test('the public flow creates a code and verifies only the matching sender', async t => {
    const request = verification.createSiteVerificationRequest(' +1 (415) 555-2674 ', '14155550000')
    assert.match(request.code, /^\d{6}$/)
    assert.equal(request.phoneNumber, '14155552674')
    assert.equal(request.destinationPhoneNumber, '14155550000')

    const stored = fs.readFileSync(path.join(dataDirectory, 'verification-requests.json'), 'utf8')
    assert.equal(stored.includes(request.code), false)

    const originalFetch = global.fetch
    let callbackBody
    global.fetch = async (_url, options) => {
        callbackBody = JSON.parse(options.body)
        return { ok: true, status: 200 }
    }
    t.after(() => {
        global.fetch = originalFetch
    })

    const sentMessages = []
    const sock = {
        sendMessage: async (jid, payload, options) => sentMessages.push({ jid, payload, options })
    }
    const wrongSenderMessage = {
        key: { remoteJid: '14155552673@s.whatsapp.net', fromMe: false },
        message: { conversation: request.code }
    }
    assert.equal(verification.isVerificationMessage(wrongSenderMessage), false)
    const wrongSenderHandled = await verification.handleVerificationMessage(sock, wrongSenderMessage)
    assert.equal(wrongSenderHandled, false)
    assert.equal(sentMessages.length, 0)

    const verifiedMessage = {
        key: { remoteJid: '14155552674@s.whatsapp.net', fromMe: false },
        message: { conversation: request.code }
    }
    assert.equal(verification.isVerificationMessage(verifiedMessage), true)
    const verifiedHandled = await verification.handleVerificationMessage(sock, verifiedMessage)
    assert.equal(verifiedHandled, true)
    assert.equal(callbackBody.phoneNumber, '14155552674')
    assert.equal(sentMessages.at(-1).payload.text, '✅ Your phone number has been verified.')
    assert.equal(sentMessages.at(-1).options.quoted, verifiedMessage)
})

test('wrong-code attempts are cooled down and blocked after the configured limit', async t => {
    const previousConfig = verification.getVerificationConfig().settings
    verification.updateVerificationConfig({
        attemptLimit: 2,
        cooldownMs: 0,
        blockDurationMs: 60000,
        wrongCodeMessage: 'Custom wrong-code reply'
    })
    t.after(() => {
        verification.updateVerificationConfig({
            attemptLimit: previousConfig.attemptLimit,
            cooldownMs: previousConfig.cooldownMs,
            blockDurationMs: previousConfig.blockDurationMs,
            wrongCodeMessage: previousConfig.wrongCodeMessage
        })
    })

    verification.createVerificationRequest({
        requestId: 'attempt-limit',
        phoneNumber: '14155552680',
        code: 'LIMIT123'
    })

    const sentMessages = []
    const sock = {
        sendMessage: async (jid, payload, options) => sentMessages.push({ jid, payload, options })
    }
    const message = {
        key: { remoteJid: '14155552680@s.whatsapp.net', fromMe: false },
        message: { conversation: 'WRONG123' }
    }

    await verification.handleVerificationMessage(sock, message)
    assert.equal(sentMessages.at(-1).payload.text, 'Custom wrong-code reply')
    await verification.handleVerificationMessage(sock, message)
    await verification.handleVerificationMessage(sock, message)

    assert.equal(sentMessages.at(-1).payload.text,
        '❌ Too many incorrect attempts. Please try again later.')

    const originalFetch = global.fetch
    global.fetch = async () => ({ ok: true, status: 200 })
    t.after(() => {
        global.fetch = originalFetch
    })
    await verification.handleVerificationMessage(sock, {
        key: { remoteJid: '14155552680@s.whatsapp.net', fromMe: false },
        message: { conversation: 'LIMIT123' }
    })
    assert.equal(verification.getPendingCount(), 0)
})

test('verification requests support status, cancellation, and per-phone creation limits', async t => {
    const previousConfig = verification.getVerificationConfig().settings
    verification.updateVerificationConfig({
        creationLimit: 1,
        creationWindowMs: 60000
    })
    t.after(() => {
        verification.updateVerificationConfig({
            creationLimit: previousConfig.creationLimit,
            creationWindowMs: previousConfig.creationWindowMs
        })
    })

    verification.createVerificationRequest({
        requestId: 'status-request',
        phoneNumber: '14155552681',
        code: 'STATUS123'
    })
    assert.equal(verification.getRequestStatus('status-request').status, 'pending')

    assert.deepEqual(
        verification.cancelVerificationRequest('status-request'),
        { requestId: 'status-request', status: 'canceled' }
    )
    assert.equal(verification.getRequestStatus('status-request').status, 'canceled')

    assert.throws(
        () => verification.createVerificationRequest({
            requestId: 'rate-limit-request',
            phoneNumber: '14155552681',
            code: 'RATE123'
        }),
        error => error.statusCode === 429
    )
})

test('failed callbacks persist and recover with the same idempotency key', async t => {
    const request = verification.createVerificationRequest({
        requestId: 'recover-request',
        phoneNumber: '14155552682',
        code: 'RECOVER123'
    })
    assert.equal(request.requestId, 'recover-request')

    const originalFetch = global.fetch
    let callbackAttempts = 0
    global.fetch = async () => {
        callbackAttempts += 1
        return { ok: false, status: 503 }
    }
    t.after(() => {
        global.fetch = originalFetch
    })

    const sock = {
        sendMessage: async () => ({})
    }
    await verification.handleVerificationMessage(sock, {
        key: { remoteJid: '14155552682@s.whatsapp.net', fromMe: false },
        message: { conversation: 'RECOVER123' }
    })
    assert.equal(verification.getVerificationStatus().deadLetters, 1)

    const callbackKeys = []
    global.fetch = async (_url, options) => {
        callbackKeys.push(options.headers['Idempotency-Key'])
        return { ok: true, status: 200 }
    }
    await verification.recoverFailedCallbacks()

    assert.equal(callbackAttempts, 4)
    assert.deepEqual(callbackKeys, ['recover-request'])
    assert.equal(verification.getVerificationStatus().deadLetters, 0)
    assert.equal(verification.getRequestStatus('recover-request').status, 'verified')
})

test('local test mode verifies codes without calling a backend', async t => {
    const previousTestMode = process.env.CLAREON_TEST_MODE
    const previousBackendToken = process.env.CLAREON_BACKEND_TOKEN
    const previousBackendUrl = process.env.CLAREON_BACKEND_URL
    const previousNodeEnv = process.env.NODE_ENV
    process.env.CLAREON_TEST_MODE = 'true'
    delete process.env.CLAREON_BACKEND_TOKEN
    delete process.env.CLAREON_BACKEND_URL
    process.env.NODE_ENV = 'development'
    t.after(() => {
        if (previousTestMode === undefined) delete process.env.CLAREON_TEST_MODE
        else process.env.CLAREON_TEST_MODE = previousTestMode
        if (previousBackendToken === undefined) delete process.env.CLAREON_BACKEND_TOKEN
        else process.env.CLAREON_BACKEND_TOKEN = previousBackendToken
        if (previousBackendUrl === undefined) delete process.env.CLAREON_BACKEND_URL
        else process.env.CLAREON_BACKEND_URL = previousBackendUrl
        if (previousNodeEnv === undefined) delete process.env.NODE_ENV
        else process.env.NODE_ENV = previousNodeEnv
    })

    assert.equal(verification.isTestMode(), true)
    assert.equal(verification.isBackendConfigured(), false)
    process.env.NODE_ENV = 'production'
    assert.equal(verification.isTestMode(), false)
    process.env.NODE_ENV = 'development'
    const request = verification.createSiteVerificationRequest('14155552676', '14155550000')
    assert.equal(request.testMode, true)

    const originalFetch = global.fetch
    let callbackCalled = false
    global.fetch = async () => {
        callbackCalled = true
        throw new Error('Test mode must not call the backend.')
    }
    t.after(() => {
        global.fetch = originalFetch
    })

    const sentMessages = []
    await verification.handleVerificationMessage({
        sendMessage: async (jid, payload) => sentMessages.push({ jid, payload })
    }, {
        key: { remoteJid: '14155552676@s.whatsapp.net', fromMe: false },
        message: { conversation: request.code }
    })
    assert.equal(callbackCalled, false)
    assert.equal(sentMessages.at(-1).payload.text, '✅ Your phone number has been verified.')
})

test('service and backend routes enforce their separate authentication', async () => {
    const qrCode = await QRCode.toDataURL('clareon-test-qr')
    assert.match(qrCode, /^data:image\/png;base64,/)

    process.env.CLAREON_SERVICE_TOKEN = 'test-service-token'
    process.env.PORT = '0'
    const server = startWebServer({
        getStatus: () => ({ connected: false, qrCode }),
        getFeatureCatalog: features.getFeatureCatalog,
        updateFeatures: features.updateFeatures,
        getPendingVerificationCount: verification.getPendingCount,
        getVerificationStatus: verification.getVerificationStatus,
        getVerificationConfig: verification.getVerificationConfig,
        updateVerificationConfig: verification.updateVerificationConfig,
        getRequestStatus: verification.getRequestStatus,
        cancelVerificationRequest: verification.cancelVerificationRequest,
        createVerificationRequest: verification.createVerificationRequest,
        isBackendAuthorized: verification.isBackendAuthorized,
        requestPairingCode: async () => '1234-5678'
    })
    await once(server, 'listening')

    try {
        const address = server.address()
        const origin = `http://127.0.0.1:${address.port}`
        const serviceAuth = { 'X-Clareon-Service-Token': 'test-service-token' }

        const builtInPage = await fetch(`${origin}/verify`)
        assert.equal(builtInPage.status, 404)

        const healthResponse = await fetch(`${origin}/healthz`)
        assert.equal(healthResponse.status, 200)
        assert.equal(await healthResponse.text(), 'ok')

        const unauthenticatedStatus = await fetch(`${origin}/api/whatsapp/status`)
        assert.equal(unauthenticatedStatus.status, 401)

        const wrongTokenStatus = await fetch(`${origin}/api/whatsapp/status`, {
            headers: { 'X-Clareon-Service-Token': 'wrong-token' }
        })
        assert.equal(wrongTokenStatus.status, 401)

        delete process.env.CLAREON_SERVICE_TOKEN
        const missingTokenStatus = await fetch(`${origin}/api/whatsapp/status`)
        assert.equal(missingTokenStatus.status, 503)
        process.env.CLAREON_SERVICE_TOKEN = 'test-service-token'

        const statusResponse = await fetch(`${origin}/api/whatsapp/status`, {
            headers: serviceAuth
        })
        assert.equal(statusResponse.status, 200)
        assert.equal((await statusResponse.json()).qrCode, qrCode)

        const featuresResponse = await fetch(`${origin}/api/whatsapp/features`, {
            headers: serviceAuth
        })
        assert.equal(featuresResponse.status, 200)

        const verificationStatus = await fetch(`${origin}/api/whatsapp/verification/status`, {
            headers: serviceAuth
        })
        assert.equal(verificationStatus.status, 200)

        const unauthenticatedConfig = await fetch(`${origin}/api/whatsapp/verification/config`)
        assert.equal(unauthenticatedConfig.status, 401)

        const configResponse = await fetch(`${origin}/api/whatsapp/verification/config`, {
            headers: serviceAuth
        })
        assert.equal(configResponse.status, 200)
        const config = await configResponse.json()
        assert.equal(typeof config.settings.attemptLimit, 'number')
        assert.equal(config.schema.attemptLimit.min, 1)

        const configUpdate = await fetch(`${origin}/api/whatsapp/verification/config`, {
            method: 'PUT',
            headers: { ...serviceAuth, 'Content-Type': 'application/json' },
            body: JSON.stringify({ settings: { attemptLimit: 4, wrongCodeMessage: 'Please retry.' } })
        })
        assert.equal(configUpdate.status, 200)
        assert.equal((await configUpdate.json()).settings.attemptLimit, 4)
        assert.equal(JSON.parse(fs.readFileSync(
            path.join(dataDirectory, 'verification-config.json'),
            'utf8'
        )).attemptLimit, 4)

        const invalidConfigUpdate = await fetch(`${origin}/api/whatsapp/verification/config`, {
            method: 'PUT',
            headers: { ...serviceAuth, 'Content-Type': 'application/json' },
            body: JSON.stringify({ settings: { attemptLimit: 99, unknownSetting: true } })
        })
        assert.equal(invalidConfigUpdate.status, 400)
        assert.equal(verification.getVerificationConfig().settings.attemptLimit, 4)

        const unknownConfigUpdate = await fetch(`${origin}/api/whatsapp/verification/config`, {
            method: 'PUT',
            headers: { ...serviceAuth, 'Content-Type': 'application/json' },
            body: JSON.stringify({ settings: { attemptLimit: 4, unknownSetting: true } })
        })
        assert.equal(unknownConfigUpdate.status, 400)

        const serviceUpdate = await fetch(`${origin}/api/whatsapp/features`, {
            method: 'PUT',
            headers: {
                ...serviceAuth,
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({ features: { commands: false } })
        })
        assert.equal(serviceUpdate.status, 200)

        const pairingResponse = await fetch(`${origin}/api/whatsapp/pairing-code`, {
            method: 'POST',
            headers: {
                ...serviceAuth,
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({ phoneNumber: '+1 415 555 2675' })
        })
        assert.equal(pairingResponse.status, 200)
        assert.deepEqual(await pairingResponse.json(), { code: '1234-5678' })

        const unauthorizedRequest = await fetch(`${origin}/api/projects/verifications`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                requestId: 'web-request',
                phoneNumber: '14155552673',
                code: '839201'
            })
        })
        assert.equal(unauthorizedRequest.status, 401)

        const backendRequest = await fetch(`${origin}/api/projects/verifications`, {
            method: 'POST',
            headers: {
                'X-Clareon-Backend-Token': 'test-backend-token',
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({
                requestId: 'web-request',
                phoneNumber: '14155552673',
                code: '839201'
            })
        })
        assert.equal(backendRequest.status, 201)
        assert.deepEqual(await backendRequest.json(), {
            requestId: 'web-request',
            expiresInSeconds: 600
        })

        const requestStatus = await fetch(`${origin}/api/whatsapp/verifications/web-request`, {
            headers: serviceAuth
        })
        assert.equal(requestStatus.status, 200)
        assert.equal((await requestStatus.json()).status, 'pending')

        const cancelRequest = await fetch(`${origin}/api/whatsapp/verifications/web-request`, {
            method: 'DELETE',
            headers: serviceAuth
        })
        assert.equal(cancelRequest.status, 200)
        assert.deepEqual(await cancelRequest.json(), {
            requestId: 'web-request',
            status: 'canceled'
        })
    } finally {
        server.close()
        server.closeAllConnections?.()
        await once(server, 'close')
    }
})
