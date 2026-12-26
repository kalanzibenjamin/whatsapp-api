const crypto = require('crypto')
const fs = require('fs')
const path = require('path')
const { isEnabled } = require('./features')
const { sendDirectMessage } = require('../lib/errorNotifier')

const dataDirectory = process.env.PROJECTS_DATA_DIR || path.join(__dirname, '..', 'data', 'projects')
const requestsPath = path.join(dataDirectory, 'verification-requests.json')
const auditPath = path.join(dataDirectory, 'verification-audit.json')
const deadLettersPath = path.join(dataDirectory, 'verification-dead-letters.json')
const metricsPath = path.join(dataDirectory, 'verification-metrics.json')
const phoneRatesPath = path.join(dataDirectory, 'verification-phone-rates.json')
const testSecretPath = path.join(dataDirectory, 'test-mode-secret')
const defaultTtlSeconds = 600
const maxTtlSeconds = 3600
const maxPendingRequests = 1000
const inProgress = new Set()
const verificationQueue = []
let queueActive = 0
let cachedTestSecret
let recoveryTimer
let recoveryInProgress = false
let alertInProgress = false

const metrics = {
    created: 0,
    expired: 0,
    wrongCode: 0,
    blocked: 0,
    callbackRetries: 0,
    callbackSucceeded: 0,
    callbackFailed: 0,
    verified: 0,
    cancelled: 0,
    recovered: 0,
    alertSent: 0,
    alertFailed: 0,
    lastEvent: null
}

function numberFromEnv(name, fallback, min = 0) {
    const value = Number.parseInt(process.env[name] || '', 10)
    return Number.isFinite(value) && value >= min ? value : fallback
}

function messageFromEnv(name, fallback) {
    const value = process.env[name]?.trim()
    return value || fallback
}

function logEvent(level, event, details = {}) {
    const safeDetails = { event, ...details }
    metrics.lastEvent = { event, at: new Date().toISOString(), ...details }
    const output = JSON.stringify(safeDetails)
    saveMetrics()
    if (level === 'error') console.error(`[verification] ${output}`)
    else if (level === 'warn') console.warn(`[verification] ${output}`)
    else console.info(`[verification] ${output}`)
}

function metric(name) {
    metrics[name] += 1
    saveMetrics()
    void checkMonitoringThresholds()
}

function wait(ms) {
    return new Promise(resolve => setTimeout(resolve, ms))
}

function jitterDelay() {
    const configured = process.env.CLAREON_VERIFICATION_JITTER_MS
    if (configured !== undefined) return numberFromEnv('CLAREON_VERIFICATION_JITTER_MS', 0)
    return 500 + crypto.randomInt(1001)
}

function queueVerification(task) {
    return new Promise((resolve, reject) => {
        verificationQueue.push({ task, resolve, reject })
        drainVerificationQueue()
    })
}

function drainVerificationQueue() {
    const concurrency = numberFromEnv('CLAREON_VERIFICATION_CONCURRENCY', 2, 1)
    while (queueActive < concurrency && verificationQueue.length) {
        const item = verificationQueue.shift()
        queueActive += 1
        Promise.resolve()
            .then(item.task)
            .then(item.resolve, item.reject)
            .finally(() => {
                queueActive -= 1
                drainVerificationQueue()
            })
    }
}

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

function readJsonArray(filePath, label) {
    try {
        const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'))
        if (!Array.isArray(parsed)) throw new Error(`${label} storage must be an array.`)
        return parsed
    } catch (error) {
        if (error.code === 'ENOENT') return []
        throw error
    }
}

function readJsonObject(filePath, label) {
    try {
        const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'))
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            throw new Error(`${label} storage must be an object.`)
        }
        return parsed
    } catch (error) {
        if (error.code === 'ENOENT') return {}
        throw error
    }
}

function saveJson(filePath, value) {
    fs.mkdirSync(dataDirectory, { recursive: true })
    const temporaryPath = `${filePath}.${process.pid}.tmp`
    fs.writeFileSync(temporaryPath, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 })
    fs.renameSync(temporaryPath, filePath)
}

let audit = readJsonArray(auditPath, 'Verification audit')
let deadLetters = readJsonObject(deadLettersPath, 'Verification dead letters')
let phoneRates = readJsonObject(phoneRatesPath, 'Verification phone rates')

function readMetrics() {
    const stored = readJsonObject(metricsPath, 'Verification metrics')
    return { ...metrics, ...stored }
}

Object.assign(metrics, readMetrics())

function saveMetrics() {
    saveJson(metricsPath, metrics)
}

recoveryTimer = setInterval(
    () => void recoverFailedCallbacks(),
    numberFromEnv('CLAREON_VERIFICATION_RECOVERY_INTERVAL_MS', 30000)
)
recoveryTimer.unref?.()

function saveAudit() {
    const maxEntries = numberFromEnv('CLAREON_VERIFICATION_AUDIT_MAX_ENTRIES', 5000, 100)
    if (audit.length > maxEntries) audit = audit.slice(-maxEntries)
    saveJson(auditPath, audit)
}

function recordAudit(event, requestId, phoneNumber, details = {}) {
    audit.push({
        event,
        requestId,
        phoneNumber,
        at: new Date().toISOString(),
        ...details
    })
    saveAudit()
}

function saveDeadLetters() {
    saveJson(deadLettersPath, deadLetters)
}

function savePhoneRates() {
    saveJson(phoneRatesPath, phoneRates)
}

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
            metric('expired')
            recordAudit('expired', requestId, request?.phoneNumber)
        }
    }
    if (changed) saveRequests()
}

function checkPhoneCreationRate(phoneNumber) {
    const limit = numberFromEnv('CLAREON_VERIFICATION_CREATION_LIMIT', 5, 1)
    const windowMs = numberFromEnv('CLAREON_VERIFICATION_CREATION_WINDOW_MS', 3600000)
    const now = Date.now()
    const timestamps = (phoneRates[phoneNumber] || []).filter(timestamp => timestamp > now - windowMs)
    if (timestamps.length >= limit) {
        throw Object.assign(
            new Error('Too many verification requests for this phone number. Try again later.'),
            { statusCode: 429 }
        )
    }
    timestamps.push(now)
    phoneRates[phoneNumber] = timestamps
    savePhoneRates()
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

function getBackendAlertUrl() {
    const baseUrl = process.env.CLAREON_BACKEND_URL
    if (!baseUrl || !backendToken()) return null
    try {
        const base = new URL(baseUrl)
        const alertPath = process.env.CLAREON_VERIFICATION_ALERT_PATH || '/api/whatsapp/verification-alert'
        const alertUrl = new URL(alertPath, base)
        if (alertUrl.origin !== base.origin) return null
        return alertUrl
    } catch {
        return null
    }
}

function signedRequestOptions(body) {
    const signature = crypto.createHmac('sha256', backendToken()).update(body).digest('hex')
    return {
        'Authorization': `Bearer ${backendToken()}`,
        'Content-Type': 'application/json',
        'X-Clareon-Signature': `sha256=${signature}`
    }
}

async function sendMonitoringAlert(event, details) {
    const url = getBackendAlertUrl()
    if (!url || alertInProgress) return

    alertInProgress = true
    try {
        const body = JSON.stringify({
            event,
            at: new Date().toISOString(),
            ...details
        })
        const response = await fetch(url, {
            method: 'POST',
            headers: signedRequestOptions(body),
            body,
            signal: AbortSignal.timeout(10000)
        })
        if (!response.ok) throw new Error(`Monitoring alert failed with HTTP ${response.status}.`)
        metrics.alertSent += 1
        metrics.lastAlertAt = Date.now()
        saveMetrics()
    } catch (error) {
        metrics.alertFailed += 1
        saveMetrics()
        logEvent('error', 'monitoring_alert_failed', { message: error.message })
    } finally {
        alertInProgress = false
    }
}

function checkMonitoringThresholds() {
    if (alertInProgress) return
    const cooldown = numberFromEnv('CLAREON_VERIFICATION_ALERT_COOLDOWN_MS', 300000)
    if (metrics.lastAlertAt && Date.now() - metrics.lastAlertAt < cooldown) return

    const callbackFailures = numberFromEnv('CLAREON_VERIFICATION_ALERT_CALLBACK_FAILURE_THRESHOLD', 3, 1)
    const queueThreshold = numberFromEnv('CLAREON_VERIFICATION_ALERT_QUEUE_THRESHOLD', 50, 1)
    if (metrics.callbackFailed >= callbackFailures) {
        void sendMonitoringAlert('verification_callback_failures', {
            callbackFailed: metrics.callbackFailed
        })
    } else if (verificationQueue.length >= queueThreshold) {
        void sendMonitoringAlert('verification_queue_threshold', {
            queuePending: verificationQueue.length
        })
    }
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

    checkPhoneCreationRate(phoneNumber)

    requests[requestId] = {
        requestId,
        phoneNumber,
        codeDigest: digest,
        createdAt: Date.now(),
        expiresAt: Date.now() + expiresInSeconds * 1000,
        wrongAttempts: 0,
        cooldownUntil: 0,
        blockedUntil: 0
    }
    saveRequests()
    metric('created')
    recordAudit('created', requestId, phoneNumber, { expiresInSeconds })
    logEvent('info', 'request_created', { requestId, phoneNumber, expiresInSeconds })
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

    const retries = numberFromEnv('CLAREON_VERIFICATION_CALLBACK_RETRIES', 3)
    const attempts = retries + 1
    const retryDelay = numberFromEnv('CLAREON_VERIFICATION_CALLBACK_RETRY_DELAY_MS', 1000)
    let lastError

    for (let attempt = 1; attempt <= attempts; attempt++) {
        try {
            const body = JSON.stringify({
                requestId: request.requestId,
                phoneNumber: request.phoneNumber,
                status: 'verified',
                verifiedAt: new Date(verifiedAt).toISOString()
            })
            const response = await fetch(getBackendCallbackUrl(), {
                method: 'POST',
                headers: {
                    ...signedRequestOptions(body),
                    'Idempotency-Key': request.requestId
                },
                body,
                signal: AbortSignal.timeout(10000)
            })

            if (response.ok) {
                metric('callbackSucceeded')
                delete deadLetters[request.requestId]
                saveDeadLetters()
                logEvent('info', 'callback_succeeded', { requestId: request.requestId, attempt })
                return
            }
            if (response.status < 500 && response.status !== 429) {
                lastError = new Error(`Verification callback failed with HTTP ${response.status}.`)
                break
            }
            lastError = new Error(`Verification callback failed with HTTP ${response.status}.`)
        } catch (error) {
            lastError = error
        }

        if (attempt < attempts) {
            metric('callbackRetries')
            await wait(retryDelay * 2 ** (attempt - 1))
        }
    }

    metric('callbackFailed')
    logEvent('error', 'callback_failed', { requestId: request.requestId, attempts })
    throw lastError
}

function recordDeadLetter(request, verifiedAt, error) {
    deadLetters[request.requestId] = {
        requestId: request.requestId,
        phoneNumber: request.phoneNumber,
        verifiedAt,
        failedAt: Date.now(),
        error: error.message
    }
    saveDeadLetters()
    recordAudit('callback_failed', request.requestId, request.phoneNumber, {
        error: error.message
    })
}

async function recoverFailedCallbacks() {
    if (recoveryInProgress) return
    recoveryInProgress = true
    try {
        for (const deadLetter of Object.values(deadLetters)) {
            if (!requests[deadLetter.requestId]) {
                delete deadLetters[deadLetter.requestId]
                continue
            }
            try {
                await notifyBackend(requests[deadLetter.requestId], deadLetter.verifiedAt)
                delete requests[deadLetter.requestId]
                delete deadLetters[deadLetter.requestId]
                saveRequests()
                saveDeadLetters()
                metric('recovered')
                recordAudit('verified', deadLetter.requestId, deadLetter.phoneNumber)
                logEvent('info', 'callback_recovered', { requestId: deadLetter.requestId })
            } catch {
                deadLetters[deadLetter.requestId].failedAt = Date.now()
                saveDeadLetters()
            }
        }
    } finally {
        recoveryInProgress = false
    }
}

function getPendingRequestForMessage(message) {
    if (!isEnabled('verification') || !message?.key || message.key.fromMe || message.key.remoteJid?.endsWith('@g.us')) {
        return null
    }

    const senderNumber = [
        message.key.remoteJidAlt,
        message.key.participantAlt,
        message.key.participant,
        message.key.remoteJid
    ].map(phoneFromJid).find(Boolean)
    if (!senderNumber) return null

    cleanExpiredRequests()
    return Object.values(requests).find(item => item.phoneNumber === senderNumber) || null
}

function isVerificationMessage(message) {
    return Boolean(getPendingRequestForMessage(message))
}

async function handleVerificationMessage(sock, message) {
    return queueVerification(() => processVerificationMessage(sock, message))
}

async function processVerificationMessage(sock, message) {
    const request = getPendingRequestForMessage(message)
    if (!request) return false

    const code = normalizeCode(extractText(message))
    if (!code || !timingSafeEqual(codeDigest(code), request.codeDigest)) {
        const now = Date.now()
        if (request.blockedUntil > now) {
            metric('blocked')
            await sendDirectMessage(sock, message.key.remoteJid, {
                text: messageFromEnv(
                    'CLAREON_VERIFICATION_BLOCKED_MESSAGE',
                    '❌ Too many incorrect attempts. Please try again later.'
                )
            }, { quoted: message })
            return true
        }
        if (request.cooldownUntil > now) {
            await sendDirectMessage(sock, message.key.remoteJid, {
                text: messageFromEnv(
                    'CLAREON_VERIFICATION_COOLDOWN_MESSAGE',
                    '❌ Please wait a moment before trying another code.'
                )
            }, { quoted: message })
            return true
        }

        request.wrongAttempts = (request.wrongAttempts || 0) + 1
        request.cooldownUntil = now + numberFromEnv('CLAREON_VERIFICATION_COOLDOWN_MS', 2000)
        metric('wrongCode')
        const attemptLimit = numberFromEnv('CLAREON_VERIFICATION_ATTEMPT_LIMIT', 5, 1)
        if (request.wrongAttempts >= attemptLimit) {
            request.blockedUntil = now + numberFromEnv('CLAREON_VERIFICATION_BLOCK_DURATION_MS', 900000)
            metric('blocked')
            saveRequests()
            logEvent('warn', 'attempt_limit_reached', { requestId: request.requestId, attempts: request.wrongAttempts })
        } else {
            saveRequests()
        }
        try {
            await sendDirectMessage(sock, message.key.remoteJid, {
                text: messageFromEnv(
                    'CLAREON_VERIFICATION_WRONG_CODE_MESSAGE',
                    '❌ The verification code is incorrect. Please try again.'
                )
            }, { quoted: message })
        } catch (error) {
            console.error(`[verification] Could not send wrong-code reply for ${request.requestId}:`, error.message)
        }
        return true
    }
    if (inProgress.has(request.requestId)) return true

    inProgress.add(request.requestId)
    try {
        await wait(jitterDelay())
        const verifiedAt = Date.now()
        try {
            await notifyBackend(request, verifiedAt)
        } catch (error) {
            recordDeadLetter(request, verifiedAt, error)
            console.error(`[verification] Could not complete request ${request.requestId}:`, error.message)
            try {
                await sendDirectMessage(sock, message.key.remoteJid, {
                    text: messageFromEnv(
                        'CLAREON_VERIFICATION_CALLBACK_FAILURE_MESSAGE',
                        'We could not complete verification right now. Please try sending your code again shortly.'
                    )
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
            await sendDirectMessage(sock, message.key.remoteJid, {
                text: messageFromEnv(
                    'CLAREON_VERIFICATION_SUCCESS_MESSAGE',
                    '✅ Your phone number has been verified.'
                )
            }, { quoted: message })
        } catch (sendError) {
            console.error('[verification] Verification succeeded but confirmation could not be sent:', sendError.message)
        }
        recordAudit('verified', request.requestId, request.phoneNumber)
        metric('verified')
        logEvent('info', 'verification_succeeded', { requestId: request.requestId, phoneNumber: request.phoneNumber })
    } finally {
        inProgress.delete(request.requestId)
    }
    return true
}

function getPendingCount() {
    cleanExpiredRequests()
    return Object.keys(requests).length
}

function getVerificationStatus() {
    cleanExpiredRequests()
    return {
        pending: Object.keys(requests).length,
        queueActive,
        queuePending: verificationQueue.length,
        deadLetters: Object.keys(deadLetters).length,
        ...metrics,
        lastEvent: metrics.lastEvent
    }
}

    function getRequestStatus(requestId) {
        cleanExpiredRequests()
        const request = requests[requestId]
        if (request) {
            const now = Date.now()
            return {
                requestId,
                phoneNumber: request.phoneNumber,
                status: request.blockedUntil > now
                    ? 'blocked'
                    : deadLetters[requestId]
                        ? 'callback_failed'
                        : 'pending',
                createdAt: request.createdAt,
                expiresAt: request.expiresAt,
                wrongAttempts: request.wrongAttempts || 0,
                blockedUntil: request.blockedUntil || null,
                cooldownUntil: request.cooldownUntil || null
            }
        }

        for (let index = audit.length - 1; index >= 0; index -= 1) {
            const entry = audit[index]
            if (entry.requestId !== requestId) continue
            const terminalStatus = {
                created: 'pending',
                verified: 'verified',
                canceled: 'canceled',
                cancelled: 'canceled',
                expired: 'expired',
                callback_failed: 'callback_failed'
            }[entry.event]
            if (terminalStatus) {
                return {
                    requestId,
                    phoneNumber: entry.phoneNumber,
                    status: terminalStatus,
                    at: entry.at
                }
            }
        }

        throw Object.assign(new Error('Verification request not found.'), { statusCode: 404 })
    }

    function cancelVerificationRequest(requestId) {
        cleanExpiredRequests()
        if (requests[requestId]) {
            const request = requests[requestId]
            delete requests[requestId]
            delete deadLetters[requestId]
            saveRequests()
            saveDeadLetters()
            metric('cancelled')
            recordAudit('canceled', requestId, request.phoneNumber)
            logEvent('info', 'request_canceled', { requestId })
            return { requestId, status: 'canceled' }
        }

        const status = getRequestStatus(requestId)
        if (status.status === 'canceled') return { requestId, status: 'canceled' }
        throw Object.assign(new Error('A completed verification request cannot be canceled.'), { statusCode: 409 })
    }

    async function shutdown() {
        if (recoveryTimer) clearInterval(recoveryTimer)
        await waitForQueue()
        saveRequests()
        saveAudit()
        saveDeadLetters()
        saveMetrics()
    }

    async function waitForQueue() {
        while (queueActive || verificationQueue.length) {
            await wait(50)
        }
    }

module.exports = {
    createVerificationRequest,
    createSiteVerificationRequest,
    getPendingCount,
    getVerificationStatus,
    getRequestStatus,
    cancelVerificationRequest,
    recoverFailedCallbacks,
    shutdown,
    handleVerificationMessage,
    isVerificationMessage,
    isBackendConfigured,
    isTestMode,
    isBackendAuthorized,
    normalizeCode,
    normalizePhoneNumber
}
