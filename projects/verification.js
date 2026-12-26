const crypto = require('crypto')
const fs = require('fs')
const path = require('path')
const { isEnabled } = require('./features')

const dataDirectory = process.env.PROJECTS_DATA_DIR || path.join(__dirname, '..', 'data', 'projects')
const requestsPath = path.join(dataDirectory, 'verification-requests.json')
const testSecretPath = path.join(dataDirectory, 'test-mode-secret')
const defaultTtlSeconds = 600
const maxTtlSeconds = 3600
const maxPendingRequests = 1000
const inProgress = new Set()
let cachedTestSecret

function backendToken() {
    return process.env.CLAREON_BACKEND_TOKEN || ''
}

function isTestMode() {
    return process.env.CLAREON_TEST_MODE === 'true' &&
        String(process.env.NODE_ENV || '').toLowerCase() !== 'production'
}

function getTestSecret() {
    if (cachedTestSecret) return cachedTestSecret

    fs.mkdirSync(dataDirectory, { recursive: true })
    try {
        cachedTestSecret = fs.readFileSync(testSecretPath, 'utf8')
        return cachedTestSecret
    } catch (error) {
        if (error.code !== 'ENOENT') throw error
    }

    const secret = crypto.randomBytes(32).toString('base64url')
    try {
        fs.writeFileSync(testSecretPath, secret, { flag: 'wx', mode: 0o600 })
        cachedTestSecret = secret
    } catch (error) {
        if (error.code !== 'EEXIST') throw error
        cachedTestSecret = fs.readFileSync(testSecretPath, 'utf8')
    }
    return cachedTestSecret
}

function readRequests() {
    try {
        const parsed = JSON.parse(fs.readFileSync(requestsPath, 'utf8'))
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            throw new Error('Verification request storage must be a JSON object.')
        }
        return parsed
    } catch (error) {
        if (error.code !== 'ENOENT') throw error
        return {}
    }
}

let requests = readRequests()

function saveRequests() {
    fs.mkdirSync(dataDirectory, { recursive: true })
    const temporaryPath = `${requestsPath}.${process.pid}.tmp`
    fs.writeFileSync(temporaryPath, `${JSON.stringify(requests, null, 2)}\n`, { mode: 0o600 })
    fs.renameSync(temporaryPath, requestsPath)
}

function cleanExpiredRequests() {
    const now = Date.now()
    let changed = false
    for (const [requestId, request] of Object.entries(requests)) {
        if (!request || request.expiresAt <= now) {
            delete requests[requestId]
            changed = true
        }
    }
    if (changed) saveRequests()
}

function normalizePhoneNumber(value) {
    if (typeof value !== 'string' || !/^[+\d\s().-]+$/.test(value.trim())) return null
    const number = value.replace(/\D/g, '')
    return /^\d{8,15}$/.test(number) ? number : null
}

function normalizeCode(value) {
    if (typeof value !== 'string') return null
    const code = value.trim().replace(/[\s-]/g, '').toUpperCase()
    return /^[A-Z0-9]{4,16}$/.test(code) ? code : null
}

function codeDigest(code) {
    const token = backendToken() || (isTestMode() ? getTestSecret() : '')
    if (!token) {
        throw Object.assign(new Error('CLAREON_BACKEND_TOKEN is not configured.'), { statusCode: 503 })
    }
    return crypto.createHmac('sha256', token).update(code).digest('hex')
}

function getBackendCallbackUrl() {
    const baseUrl = process.env.CLAREON_BACKEND_URL
    if (!baseUrl || !backendToken()) {
        throw Object.assign(new Error('Backend URL and token must be configured.'), { statusCode: 503 })
    }

    let base
    try {
        base = new URL(baseUrl)
    } catch {
        throw Object.assign(new Error('CLAREON_BACKEND_URL is invalid.'), { statusCode: 503 })
    }

    const privateHttpHost = ['localhost', '127.0.0.1'].includes(base.hostname) ||
        base.hostname.endsWith('.railway.internal')
    if (base.protocol !== 'https:' && !(base.protocol === 'http:' && privateHttpHost)) {
        throw Object.assign(new Error('CLAREON_BACKEND_URL must use HTTPS or a trusted private Railway host.'), { statusCode: 503 })
    }

    const callbackPath = process.env.CLAREON_VERIFICATION_CALLBACK_PATH || '/api/whatsapp/verification-result'
    const callbackUrl = new URL(callbackPath, base)
    if (callbackUrl.origin !== base.origin) {
        throw Object.assign(new Error('Verification callback must use the backend origin.'), { statusCode: 503 })
    }
    return callbackUrl
}

function isBackendConfigured() {
    try {
        getBackendCallbackUrl()
        return true
    } catch {
        return false
    }
}

function timingSafeEqual(left, right) {
    const leftBuffer = Buffer.from(left)
    const rightBuffer = Buffer.from(right)
    return leftBuffer.length === rightBuffer.length && crypto.timingSafeEqual(leftBuffer, rightBuffer)
}

function isBackendAuthorized(request) {
    const token = backendToken()
    if (!token) return false
    const supplied = request.headers['x-clareon-backend-token']
    return typeof supplied === 'string' && timingSafeEqual(supplied, token)
}

function createVerificationRequest(body) {
    if (!isEnabled('verification')) {
        throw Object.assign(new Error('WhatsApp number verification is disabled.'), { statusCode: 409 })
    }
    if (!isTestMode()) getBackendCallbackUrl()
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
        throw Object.assign(new Error('Invalid verification request.'), { statusCode: 400 })
    }

    const requestId = typeof body.requestId === 'string' ? body.requestId.trim() : ''
    const phoneNumber = normalizePhoneNumber(body.phoneNumber)
    const code = normalizeCode(body.code)
    const expiresInSeconds = body.expiresInSeconds === undefined
        ? defaultTtlSeconds
        : body.expiresInSeconds

    if (!/^[\w.:-]{1,128}$/.test(requestId)) {
        throw Object.assign(new Error('requestId must be 1–128 letters, digits, dots, underscores, colons, or hyphens.'), { statusCode: 400 })
    }
    if (!phoneNumber) {
        throw Object.assign(new Error('phoneNumber must be an international number with 8–15 digits.'), { statusCode: 400 })
    }
    if (!code) {
        throw Object.assign(new Error('code must contain 4–16 letters or digits.'), { statusCode: 400 })
    }
    if (!Number.isInteger(expiresInSeconds) || expiresInSeconds < 30 || expiresInSeconds > maxTtlSeconds) {
        throw Object.assign(new Error(`expiresInSeconds must be between 30 and ${maxTtlSeconds}.`), { statusCode: 400 })
    }

    cleanExpiredRequests()
    const digest = codeDigest(code)
    if (requests[requestId]) {
        const existing = requests[requestId]
        if (existing.phoneNumber === phoneNumber && timingSafeEqual(existing.codeDigest, digest)) {
            return {
                requestId,
                expiresInSeconds: Math.max(0, Math.ceil((existing.expiresAt - Date.now()) / 1000)),
                alreadyExists: true
            }
        }
        throw Object.assign(new Error('A verification request with this requestId already exists.'), { statusCode: 409 })
    }
    if (Object.values(requests).some(request => request.phoneNumber === phoneNumber)) {
        throw Object.assign(new Error('A verification request is already active for this phone number.'), { statusCode: 409 })
    }
    if (Object.keys(requests).length >= maxPendingRequests) {
        throw Object.assign(new Error('Verification is temporarily at capacity. Try again later.'), { statusCode: 503 })
    }

    requests[requestId] = {
        requestId,
        phoneNumber,
        codeDigest: digest,
        createdAt: Date.now(),
        expiresAt: Date.now() + expiresInSeconds * 1000
    }
    saveRequests()
    return { requestId, expiresInSeconds }
}

function createSiteVerificationRequest(phoneNumberValue, destinationPhoneNumberValue) {
    if (!isEnabled('verification')) {
        throw Object.assign(new Error('WhatsApp number verification is disabled.'), { statusCode: 503 })
    }

    const phoneNumber = normalizePhoneNumber(phoneNumberValue)
    const destinationPhoneNumber = normalizePhoneNumber(destinationPhoneNumberValue)
    if (!phoneNumber) {
        throw Object.assign(new Error('Enter an international phone number with 8–15 digits.'), { statusCode: 400 })
    }
    if (!destinationPhoneNumber) {
        throw Object.assign(new Error('The linked Clareon WhatsApp number is unavailable.'), { statusCode: 503 })
    }

    const code = String(crypto.randomInt(100000, 1000000))
    const requestId = crypto.randomUUID()
    const request = createVerificationRequest({
        requestId,
        phoneNumber,
        code,
        expiresInSeconds: defaultTtlSeconds
    })
    return {
        requestId,
        phoneNumber,
        destinationPhoneNumber,
        code,
        expiresInSeconds: request.expiresInSeconds,
        testMode: isTestMode()
    }
}

function extractText(message) {
    return message.message?.conversation ||
        message.message?.extendedTextMessage?.text ||
        message.message?.imageMessage?.caption ||
        message.message?.videoMessage?.caption ||
        ''
}

function phoneFromJid(jid) {
    if (typeof jid !== 'string' || !jid.endsWith('@s.whatsapp.net')) return null
    return normalizePhoneNumber(jid.split('@')[0].split(':')[0])
}

async function notifyBackend(request, verifiedAt) {
    if (isTestMode()) return

    const response = await fetch(getBackendCallbackUrl(), {
        method: 'POST',
        headers: {
            'Authorization': `Bearer ${backendToken()}`,
            'Content-Type': 'application/json',
            'Idempotency-Key': request.requestId
        },
        body: JSON.stringify({
            requestId: request.requestId,
            phoneNumber: request.phoneNumber,
            status: 'verified',
            verifiedAt: new Date(verifiedAt).toISOString()
        }),
        signal: AbortSignal.timeout(10000)
    })

    if (!response.ok) {
        throw new Error(`Verification callback failed with HTTP ${response.status}.`)
    }
}

async function handleVerificationMessage(sock, message) {
    if (!isEnabled('verification') || !message?.key || message.key.fromMe || message.key.remoteJid?.endsWith('@g.us')) {
        return false
    }

    const senderNumber = [
        message.key.remoteJidAlt,
        message.key.participantAlt,
        message.key.participant,
        message.key.remoteJid
    ].map(phoneFromJid).find(Boolean)
    if (!senderNumber) return false

    cleanExpiredRequests()
    const request = Object.values(requests).find(item => item.phoneNumber === senderNumber)
    if (!request) return false

    const code = normalizeCode(extractText(message))
    if (!code || !timingSafeEqual(codeDigest(code), request.codeDigest)) return true
    if (inProgress.has(request.requestId)) return true

    inProgress.add(request.requestId)
    try {
        const verifiedAt = Date.now()
        try {
            await notifyBackend(request, verifiedAt)
        } catch (error) {
            console.error(`[verification] Could not complete request ${request.requestId}:`, error.message)
            try {
                await sock.sendMessage(message.key.remoteJid, {
                    text: 'We could not complete verification right now. Please try sending your code again shortly.'
                })
            } catch (sendError) {
                console.error('[verification] Could not send retry notice:', sendError.message)
            }
            return true
        }

        delete requests[request.requestId]
        try {
            saveRequests()
        } catch (error) {
            requests[request.requestId] = request
            throw error
        }

        try {
            await sock.sendMessage(message.key.remoteJid, {
                text: '✅ Your phone number has been verified.'
            }, { quoted: message })
        } catch (sendError) {
            console.error('[verification] Verification succeeded but confirmation could not be sent:', sendError.message)
        }
    } finally {
        inProgress.delete(request.requestId)
    }
    return true
}

function getPendingCount() {
    cleanExpiredRequests()
    return Object.keys(requests).length
}

module.exports = {
    createVerificationRequest,
    createSiteVerificationRequest,
    getPendingCount,
    handleVerificationMessage,
    isBackendConfigured,
    isTestMode,
    isBackendAuthorized,
    normalizeCode,
    normalizePhoneNumber
}
