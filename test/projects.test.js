const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { after, test } = require('node:test')
const { once } = require('node:events')

const dataDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'clareon-projects-'))
process.env.PROJECTS_DATA_DIR = dataDirectory
process.env.CLAREON_BACKEND_TOKEN = 'test-backend-token'
process.env.CLAREON_BACKEND_URL = 'http://127.0.0.1:9999'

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

    const wrongCodeHandled = await verification.handleVerificationMessage(sock, {
        key: { remoteJid: '14155552671@s.whatsapp.net', fromMe: false },
        message: { conversation: 'WRONGCODE' }
    })
    assert.equal(wrongCodeHandled, true)
    assert.equal(callback, undefined)

    const originalConsoleError = console.error
    console.error = () => {}
    let retryHandled
    try {
        retryHandled = await verification.handleVerificationMessage(sock, {
            key: {
                remoteJid: 'opaque-user-id@lid',
                remoteJidAlt: '14155552671@s.whatsapp.net',
                fromMe: false
            },
            message: { conversation: 'abc-1234' }
        })
    } finally {
        console.error = originalConsoleError
    }
    assert.equal(retryHandled, true)
    assert.equal(verification.getPendingCount(), 1)
    assert.equal(sentMessages.at(-1).payload.text, 'We could not complete verification right now. Please try sending your code again shortly.')

    const verifiedMessage = {
        key: { remoteJid: '14155552671@s.whatsapp.net', fromMe: false },
        message: { conversation: 'abc-1234' }
    }
    const verifiedHandled = await verification.handleVerificationMessage(sock, verifiedMessage)
    assert.equal(verifiedHandled, true)
    assert.equal(callback.url, 'http://127.0.0.1:9999/api/whatsapp/verification-result')
    assert.equal(callback.options.headers['Idempotency-Key'], 'request-1')
    const callbackBody = JSON.parse(callback.options.body)
    const { verifiedAt, ...callbackFields } = callbackBody
    assert.deepEqual(callbackFields, {
        requestId: 'request-1',
        phoneNumber: '14155552671',
        status: 'verified'
    })
    assert.equal(Number.isNaN(Date.parse(verifiedAt)), false)
    assert.equal(sentMessages.at(-1).payload.text, '✅ Your phone number has been verified.')
    assert.equal(sentMessages.at(-1).options.quoted, verifiedMessage)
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
    const wrongSenderHandled = await verification.handleVerificationMessage(sock, {
        key: { remoteJid: '14155552673@s.whatsapp.net', fromMe: false },
        message: { conversation: request.code }
    })
    assert.equal(wrongSenderHandled, false)
    assert.equal(sentMessages.length, 0)

    const verifiedMessage = {
        key: { remoteJid: '14155552674@s.whatsapp.net', fromMe: false },
        message: { conversation: request.code }
    }
    const verifiedHandled = await verification.handleVerificationMessage(sock, verifiedMessage)
    assert.equal(verifiedHandled, true)
    assert.equal(callbackBody.phoneNumber, '14155552674')
    assert.equal(sentMessages.at(-1).payload.text, '✅ Your phone number has been verified.')
    assert.equal(sentMessages.at(-1).options.quoted, verifiedMessage)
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

test('admin and backend routes enforce their separate authentication', async () => {
    const qrCode = await QRCode.toDataURL('clareon-test-qr')
    assert.match(qrCode, /^data:image\/png;base64,/)

    process.env.PANEL_PASSWORD = 'test-panel-password'
    process.env.PORT = '0'
    const server = startWebServer({
        getStatus: () => ({ connected: false, qrCode }),
        getPublicVerificationStatus: () => ({
            available: true,
            reason: 'ready',
            destinationPhoneNumber: '14155550000'
        }),
        createSiteVerificationRequest: phoneNumber => verification.createSiteVerificationRequest(
            phoneNumber,
            '14155550000'
        ),
        normalizePhoneNumber: verification.normalizePhoneNumber,
        getFeatureCatalog: features.getFeatureCatalog,
        updateFeatures: features.updateFeatures,
        getPendingVerificationCount: verification.getPendingCount,
        createVerificationRequest: verification.createVerificationRequest,
        isBackendAuthorized: verification.isBackendAuthorized,
        requestPairingCode: async () => '1234-5678'
    })
    await once(server, 'listening')

    try {
        const address = server.address()
        const origin = `http://127.0.0.1:${address.port}`
        const adminAuth = `Basic ${Buffer.from('admin:test-panel-password').toString('base64')}`

        const publicPage = await fetch(`${origin}/verify`)
        assert.equal(publicPage.status, 200)
        assert.match(await publicPage.text(), /Verify your WhatsApp number/)

        const publicStatus = await fetch(`${origin}/api/verification/status`)
        assert.deepEqual(await publicStatus.json(), {
            available: true,
            reason: 'ready',
            destinationPhoneNumber: '14155550000'
        })

        const crossOriginRequest = await fetch(`${origin}/api/verification/request`, {
            method: 'POST',
            headers: {
                Origin: 'https://untrusted.example',
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({ phoneNumber: '14155552675' })
        })
        assert.equal(crossOriginRequest.status, 403)

        const publicRequest = await fetch(`${origin}/api/verification/request`, {
            method: 'POST',
            headers: {
                Origin: origin,
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({ phoneNumber: '+1 415 555 2675' })
        })
        assert.equal(publicRequest.status, 201)
        const publicRequestData = await publicRequest.json()
        assert.match(publicRequestData.code, /^\d{6}$/)
        assert.equal(publicRequestData.phoneNumber, '14155552675')
        assert.equal(publicRequestData.destinationPhoneNumber, '14155550000')

        const privateFeatures = await fetch(`${origin}/api/projects/features`)
        assert.equal(privateFeatures.status, 401)

        const adminFeatures = await fetch(`${origin}/api/projects/features`, {
            headers: { Authorization: adminAuth }
        })
        assert.equal(adminFeatures.status, 200)

        const statusResponse = await fetch(`${origin}/api/status`, {
            headers: { Authorization: adminAuth }
        })
        assert.equal(statusResponse.status, 200)
        assert.equal((await statusResponse.json()).qrCode, qrCode)

        const panelResponse = await fetch(origin, {
            headers: { Authorization: adminAuth }
        })
        assert.equal(panelResponse.status, 200)
        assert.match(panelResponse.headers.get('content-security-policy'), /img-src 'self' data:/)
        assert.match(await panelResponse.text(), /id="qrImage"/)

        const crossOriginUpdate = await fetch(`${origin}/api/projects/features`, {
            method: 'PUT',
            headers: {
                Authorization: adminAuth,
                Origin: 'https://untrusted.example',
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({ features: { commands: false } })
        })
        assert.equal(crossOriginUpdate.status, 403)

        const adminUpdate = await fetch(`${origin}/api/projects/features`, {
            method: 'PUT',
            headers: {
                Authorization: adminAuth,
                Origin: origin,
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({ features: { commands: false } })
        })
        assert.equal(adminUpdate.status, 200)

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
    } finally {
        server.close()
        server.closeAllConnections?.()
        await once(server, 'close')
    }
})
