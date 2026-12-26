const { jidNormalizedUser } = require('@whiskeysockets/baileys')

const errorReplyPattern = /❌|\b(?:error|failed|invalid|usage|access denied|permission denied|not authorized|not configured|not found|could not|unable to|not available|temporarily unavailable|went wrong)\b|^\s*(?:(?:sorry,\s*)?only\b|please\s+(?:provide|enter|send|reply|choose|select|use)\b|this (?:command|feature) (?:is\s+|can\s+)?only\b|you are banned\b)/im
const installed = Symbol('clareonErrorReplyRouting')
const directSendMessage = Symbol('clareonDirectSendMessage')

function getText(content) {
    if (typeof content === 'string') return content
    if (typeof content?.text === 'string') return content.text
    if (typeof content?.caption === 'string') return content.caption
    return ''
}

function isErrorReply(content) {
    return errorReplyPattern.test(getText(content))
}

function installErrorReplyRouting(sock) {
    if (sock[installed]) return sock

    const sendMessage = sock.sendMessage.bind(sock)
    sock.sendMessage = async (chatId, content, options) => {
        if (!isErrorReply(content)) {
            return sendMessage(chatId, content, options)
        }

        try {
            const selfJid = jidNormalizedUser(sock.user?.id || '')
            if (!selfJid || !selfJid.includes('@')) {
                throw new Error('The linked WhatsApp account JID is unavailable.')
            }

            const text = getText(content)
            const source = chatId && chatId !== selfJid ? `\nSource chat: ${chatId}` : ''
            const notification = await sendMessage(selfJid, {
                text: `❌ Clareon error${source}\n\n${text}`
            })
            await sock.chatModify({ markRead: false, lastMessages: [notification] }, selfJid)
            return notification
        } catch (error) {
            console.error('[error-notifier] Could not send or mark the self-chat error unread:', error)
            return undefined
        }
    }

    Object.defineProperties(sock, {
        [installed]: { value: true },
        [directSendMessage]: { value: sendMessage }
    })
    return sock
}

function sendDirectMessage(sock, chatId, content, options) {
    const sendMessage = sock[directSendMessage]
    if (sendMessage) return sendMessage(chatId, content, options)
    return sock.sendMessage(chatId, content, options)
}

module.exports = { installErrorReplyRouting, isErrorReply, sendDirectMessage }
