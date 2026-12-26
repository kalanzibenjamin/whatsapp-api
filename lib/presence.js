function getMessageText(message) {
    return message?.message?.conversation ||
        message?.message?.extendedTextMessage?.text ||
        message?.message?.imageMessage?.caption ||
        message?.message?.videoMessage?.caption ||
        ''
}

function isCommandMessage(message) {
    return getMessageText(message).trim().startsWith('.')
}

async function runWithPresence(sock, handler, options = {}) {
    const activeMs = options.activeMs ?? 5000
    const logger = options.logger || console

    try {
        await sock.sendPresenceUpdate('available')
    } catch (error) {
        logger.warn('[presence] Could not mark the account available:', error.message)
    }

    try {
        return await handler()
    } finally {
        if (activeMs > 0) await new Promise(resolve => setTimeout(resolve, activeMs))
        try {
            await sock.sendPresenceUpdate('unavailable')
        } catch (error) {
            logger.warn('[presence] Could not mark the account unavailable:', error.message)
        }
    }
}

async function runWithCommandPresence(sock, message, handler, options) {
    if (!isCommandMessage(message)) {
        return handler()
    }
    return runWithPresence(sock, handler, options)
}

module.exports = { isCommandMessage, runWithCommandPresence, runWithPresence }
