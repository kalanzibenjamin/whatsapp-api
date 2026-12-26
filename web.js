const crypto = require('crypto')
const http = require('http')

const maxBodyBytes = 16 * 1024

function sendJson(response, statusCode, data) {
    response.writeHead(statusCode, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff'
    })
    response.end(JSON.stringify(data))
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

function isServiceAuthorized(request) {
    const token = process.env.CLAREON_SERVICE_TOKEN || ''
    const supplied = request.headers['x-clareon-service-token']
    if (!token || typeof supplied !== 'string') return false

    const expected = Buffer.from(token)
    const actual = Buffer.from(supplied)
    return actual.length === expected.length && crypto.timingSafeEqual(actual, expected)
}

function getServiceUrl(port) {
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
    const server = http.createServer(async (request, response) => {
        const url = new URL(request.url, 'http://localhost')
        const verificationRoute = url.pathname.match(/^\/api\/whatsapp\/verifications\/([^/]+)$/)

        if (url.pathname === '/healthz') {
            response.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' })
            response.end('ok')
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

        const isServiceRoute =
            (request.method === 'GET' && url.pathname === '/api/whatsapp/status') ||
            (request.method === 'GET' && url.pathname === '/api/whatsapp/features') ||
            (request.method === 'GET' && url.pathname === '/api/whatsapp/verification/status') ||
            (request.method === 'GET' && url.pathname === '/api/whatsapp/verification/config') ||
            (request.method === 'PUT' && url.pathname === '/api/whatsapp/verification/config') ||
            (request.method === 'GET' && verificationRoute) ||
            (request.method === 'DELETE' && verificationRoute) ||
            (request.method === 'PUT' && url.pathname === '/api/whatsapp/features') ||
            (request.method === 'POST' && url.pathname === '/api/whatsapp/pairing-code')

        if (isServiceRoute && !isServiceAuthorized(request)) {
            sendJson(response, process.env.CLAREON_SERVICE_TOKEN ? 401 : 503, {
                error: process.env.CLAREON_SERVICE_TOKEN
                    ? 'Service authentication required.'
                    : 'Service authentication is not configured.'
            })
            return
        }

        if (request.method === 'GET' && url.pathname === '/api/whatsapp/status') {
            sendJson(response, 200, control.getStatus())
            return
        }

        if (request.method === 'GET' && url.pathname === '/api/whatsapp/features') {
            sendJson(response, 200, {
                features: control.getFeatureCatalog(),
                pendingVerifications: control.getPendingVerificationCount()
            })
            return
        }

        if (request.method === 'GET' && url.pathname === '/api/whatsapp/verification/status') {
            sendJson(response, 200, control.getVerificationStatus())
            return
        }

        if (request.method === 'GET' && url.pathname === '/api/whatsapp/verification/config') {
            sendJson(response, 200, control.getVerificationConfig())
            return
        }

        if (request.method === 'PUT' && url.pathname === '/api/whatsapp/verification/config') {
            try {
                const body = await readJson(request)
                sendJson(response, 200, control.updateVerificationConfig(body?.settings))
            } catch (error) {
                if (!error.statusCode) console.error('[verification] Could not update configuration:', error)
                sendJson(response, error.statusCode || 500, {
                    error: error.statusCode ? error.message : 'Could not update verification configuration.'
                })
            }
            return
        }

        if (request.method === 'GET' && verificationRoute) {
            try {
                const requestId = decodeURIComponent(verificationRoute[1])
                sendJson(response, 200, control.getRequestStatus(requestId))
            } catch (error) {
                sendJson(response, error.statusCode || 500, {
                    error: error.statusCode ? error.message : 'Could not read verification status.'
                })
            }
            return
        }

        if (request.method === 'DELETE' && verificationRoute) {
            try {
                const requestId = decodeURIComponent(verificationRoute[1])
                sendJson(response, 200, control.cancelVerificationRequest(requestId))
            } catch (error) {
                sendJson(response, error.statusCode || 500, {
                    error: error.statusCode ? error.message : 'Could not cancel verification request.'
                })
            }
            return
        }

        if (request.method === 'PUT' && url.pathname === '/api/whatsapp/features') {
            try {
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

        if (request.method === 'POST' && url.pathname === '/api/whatsapp/pairing-code') {
            try {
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
        const serviceUrl = getServiceUrl(listeningPort)
        console.log(`Clareon WhatsApp service: ${serviceUrl}`)
    })

    return server
}

module.exports = { startWebServer }
