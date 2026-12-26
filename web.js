const crypto = require('crypto')
const fs = require('fs')
const http = require('http')
const path = require('path')

const pagePath = path.join(__dirname, 'public', 'index.html')
const verificationPagePath = path.join(__dirname, 'public', 'verify.html')
const maxBodyBytes = 1024
const publicVerificationRequests = new Map()
const publicVerificationAttempts = []
const publicVerificationWindowMs = 60 * 60 * 1000
const publicVerificationLimitPerPhone = 5
const publicVerificationLimitPerMinute = 30

function isSameOrigin(request) {
    const origin = request.headers.origin
    if (!origin) return true
    try {
        return new URL(origin).host === request.headers.host
    } catch {
        return false
    }
}

function allowPublicVerificationRequest(phoneNumber) {
    const now = Date.now()
    while (publicVerificationAttempts.length && publicVerificationAttempts[0] <= now - 60_000) {
        publicVerificationAttempts.shift()
    }

    const phoneAttempts = (publicVerificationRequests.get(phoneNumber) || [])
        .filter(timestamp => timestamp > now - publicVerificationWindowMs)
    if (
        phoneAttempts.length >= publicVerificationLimitPerPhone ||
        publicVerificationAttempts.length >= publicVerificationLimitPerMinute
    ) {
        publicVerificationRequests.set(phoneNumber, phoneAttempts)
        return false
    }

    phoneAttempts.push(now)
    publicVerificationRequests.set(phoneNumber, phoneAttempts)
    publicVerificationAttempts.push(now)
    if (publicVerificationRequests.size > 5000) {
        for (const [number, timestamps] of publicVerificationRequests) {
            if (!timestamps.some(timestamp => timestamp > now - publicVerificationWindowMs)) {
                publicVerificationRequests.delete(number)
            }
        }
    }
    return true
}

function isAuthorized(request, password) {
    const header = request.headers.authorization || ''
    if (!header.startsWith('Basic ')) return false

    let supplied
    try {
        supplied = Buffer.from(header.slice(6), 'base64').toString()
    } catch {
        return false
    }

    const expected = Buffer.from(`admin:${password}`)
    const actual = Buffer.from(supplied)
    return actual.length === expected.length && crypto.timingSafeEqual(actual, expected)
}

function sendJson(response, statusCode, data) {
    response.writeHead(statusCode, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff'
    })
    response.end(JSON.stringify(data))
}

function sendHtmlPage(response, filePath) {
    response.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'"
    })
    fs.createReadStream(filePath).pipe(response)
}

function readJson(request) {
    return new Promise((resolve, reject) => {
        let body = ''
        let tooLarge = false
        request.on('data', chunk => {
            if (tooLarge) return
            body += chunk
            if (Buffer.byteLength(body) > maxBodyBytes) {
                tooLarge = true
            }
        })
        request.on('end', () => {
            if (tooLarge) {
                reject(Object.assign(new Error('Request body is too large.'), { statusCode: 413 }))
                return
            }
            try {
                resolve(JSON.parse(body))
            } catch {
                reject(Object.assign(new Error('Invalid JSON body.'), { statusCode: 400 }))
            }
        })
        request.on('error', reject)
    })
}

function getPanelUrl(port) {
    const configuredUrl = process.env.RAILWAY_PUBLIC_DOMAIN || process.env.RAILWAY_STATIC_URL
    if (!configuredUrl) return `http://localhost:${port}`

    try {
        const value = configuredUrl.trim()
        const url = new URL(value.includes('://') ? value : `https://${value}`)
        if (url.protocol !== 'http:' && url.protocol !== 'https:') {
            throw new Error('Public URL must use HTTP or HTTPS.')
        }
        return url.origin
    } catch (error) {
        console.warn('[web] Could not read the Railway public URL:', error.message)
        return `http://localhost:${port}`
    }
}

function startWebServer(control) {
    const password = process.env.PANEL_PASSWORD || crypto.randomBytes(18).toString('base64url')
    if (!process.env.PANEL_PASSWORD) {
        console.warn('PANEL_PASSWORD is not set. Use this generated panel password to sign in:', password)
    }

    const server = http.createServer(async (request, response) => {
        const url = new URL(request.url, 'http://localhost')

        if (url.pathname === '/healthz') {
            response.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' })
            response.end('ok')
            return
        }

        if (request.method === 'GET' && url.pathname === '/verify') {
            sendHtmlPage(response, verificationPagePath)
            return
        }

        if (request.method === 'GET' && url.pathname === '/api/verification/status') {
            sendJson(response, 200, control.getPublicVerificationStatus())
            return
        }

        if (request.method === 'POST' && url.pathname === '/api/verification/request') {
            if (!isSameOrigin(request)) {
                sendJson(response, 403, { error: 'Cross-origin requests are not allowed.' })
                return
            }
            try {
                const body = await readJson(request)
                const phoneNumber = control.normalizePhoneNumber(body?.phoneNumber)
                if (!phoneNumber) {
                    sendJson(response, 400, { error: 'Enter an international phone number with 8–15 digits.' })
                    return
                }
                if (!control.getPublicVerificationStatus().available) {
                    sendJson(response, 503, { error: 'WhatsApp verification is not available right now.' })
                    return
                }
                if (!allowPublicVerificationRequest(phoneNumber)) {
                    sendJson(response, 429, { error: 'Too many verification requests. Please try again later.' })
                    return
                }
                sendJson(response, 201, control.createSiteVerificationRequest(phoneNumber))
            } catch (error) {
                if (!error.statusCode) console.error('[verification] Could not create site request:', error)
                sendJson(response, error.statusCode || 500, {
                    error: error.statusCode ? error.message : 'Could not start verification.'
                })
            }
            return
        }

        if (request.method === 'POST' && url.pathname === '/api/projects/verifications') {
            if (!control.isBackendAuthorized(request)) {
                sendJson(response, process.env.CLAREON_BACKEND_TOKEN ? 401 : 503, {
                    error: process.env.CLAREON_BACKEND_TOKEN
                        ? 'Backend authentication required.'
                        : 'Backend integration is not configured.'
                })
                return
            }
            try {
                const body = await readJson(request)
                sendJson(response, 201, control.createVerificationRequest(body))
            } catch (error) {
                if (!error.statusCode) console.error('[verification] Could not create request:', error)
                sendJson(response, error.statusCode || 500, {
                    error: error.statusCode ? error.message : 'Could not create verification request.'
                })
            }
            return
        }

        if (!isAuthorized(request, password)) {
            response.writeHead(401, {
                'WWW-Authenticate': 'Basic realm="Clareon admin", charset="UTF-8"',
                'Cache-Control': 'no-store'
            })
            response.end('Authentication required.')
            return
        }

        if (request.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
            sendHtmlPage(response, pagePath)
            return
        }

        if (request.method === 'GET' && url.pathname === '/api/status') {
            sendJson(response, 200, control.getStatus())
            return
        }

        if (request.method === 'GET' && url.pathname === '/api/projects/features') {
            sendJson(response, 200, {
                features: control.getFeatureCatalog(),
                pendingVerifications: control.getPendingVerificationCount()
            })
            return
        }

        if (request.method === 'PUT' && url.pathname === '/api/projects/features') {
            try {
                if (!isSameOrigin(request)) {
                    sendJson(response, 403, { error: 'Cross-origin requests are not allowed.' })
                    return
                }
                const body = await readJson(request)
                const features = control.updateFeatures(body?.features)
                sendJson(response, 200, { features })
            } catch (error) {
                if (!error.statusCode) console.error('[admin] Could not update project features:', error)
                sendJson(response, error.statusCode || 500, {
                    error: error.statusCode ? error.message : 'Could not update project features.'
                })
            }
            return
        }

        if (request.method === 'POST' && url.pathname === '/api/pair') {
            try {
                if (!isSameOrigin(request)) {
                    sendJson(response, 403, { error: 'Cross-origin requests are not allowed.' })
                    return
                }
                const body = await readJson(request)
                const enteredNumber = typeof body?.phoneNumber === 'string'
                    ? body.phoneNumber.trim()
                    : ''
                const phoneNumber = enteredNumber.replace(/\D/g, '')
                if (!/^\+?[\d\s()-]+$/.test(enteredNumber) || !/^\d{8,15}$/.test(phoneNumber)) {
                    sendJson(response, 400, { error: 'Enter a valid international phone number using 8–15 digits.' })
                    return
                }

                const code = await control.requestPairingCode(phoneNumber)
                sendJson(response, 200, { code })
            } catch (error) {
                sendJson(response, error.statusCode || 500, {
                    error: error.statusCode ? error.message : 'Pairing code request failed. Check the server logs.'
                })
            }
            return
        }

        sendJson(response, 404, { error: 'Not found.' })
    })

    const port = Number.parseInt(process.env.PORT || '3000', 10)
    server.listen(port, '0.0.0.0', () => {
        const address = server.address()
        const listeningPort = address && typeof address === 'object' ? address.port : port
        const panelUrl = getPanelUrl(listeningPort)
        console.log(`Clareon admin panel: ${panelUrl}`)
        console.log(`Clareon verification page: ${panelUrl}/verify`)
    })

    return server
}

module.exports = { startWebServer }
