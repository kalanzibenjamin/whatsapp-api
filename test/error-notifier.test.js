const assert = require('node:assert/strict')
const { test } = require('node:test')
const { installErrorReplyRouting, isErrorReply, sendDirectMessage } = require('../lib/errorNotifier')

test('error replies are sent to the linked account self-chat and marked unread', async () => {
    const sentMessages = []
    const chatUpdates = []
    const sock = {
        user: { id: '15551234567:4@s.whatsapp.net' },
        async sendMessage(chatId, content, options) {
            const sent = {
                key: { id: 'error-1', remoteJid: chatId },
                message: content,
                messageTimestamp: 123
            }
            sentMessages.push({ chatId, content, options, sent })
            return sent
        },
        async chatModify(update, chatId) {
            chatUpdates.push({ update, chatId })
        }
    }
    installErrorReplyRouting(sock)

    await sock.sendMessage('15550000000@s.whatsapp.net', {
        text: '❌ Invalid command.'
    }, { quoted: { key: { id: 'source-1' } } })

    assert.equal(sentMessages.length, 1)
    assert.equal(sentMessages[0].chatId, '15551234567@s.whatsapp.net')
    assert.match(sentMessages[0].content.text, /Invalid command/)
    assert.match(sentMessages[0].content.text, /Source chat: 15550000000@s\.whatsapp\.net/)
    assert.equal(sentMessages[0].options, undefined)
    assert.deepEqual(chatUpdates, [{
        update: { markRead: false, lastMessages: [sentMessages[0].sent] },
        chatId: '15551234567@s.whatsapp.net'
    }])
})

test('normal replies remain in their original chat and error replies are recognized', async () => {
    const sentMessages = []
    const sock = {
        user: { id: '15551234567@s.whatsapp.net' },
        async sendMessage(chatId, content, options) {
            const sent = { chatId, content, options }
            sentMessages.push(sent)
            return {
                key: { id: 'message-1', remoteJid: chatId },
                message: content,
                messageTimestamp: 123
            }
        },
        async chatModify() {
            assert.fail('Normal replies must not change unread state.')
        }
    }
    installErrorReplyRouting(sock)

    await sock.sendMessage('15550000000@s.whatsapp.net', { text: '✅ Done.' }, { quoted: 'original' })

    assert.equal(isErrorReply({ text: 'Usage: .help' }), true)
    assert.equal(isErrorReply({ text: 'Only the owner can use this command.' }), true)
    assert.equal(isErrorReply({ text: 'Please provide a valid number.' }), true)
    assert.equal(isErrorReply({ text: 'This command can only be used in a group.' }), true)
    assert.equal(isErrorReply({ text: 'The backend is not configured.' }), true)
    assert.equal(isErrorReply({ text: '✅ Done.' }), false)
    assert.deepEqual(sentMessages, [{
        chatId: '15550000000@s.whatsapp.net',
        content: { text: '✅ Done.' },
        options: { quoted: 'original' }
    }])
})

test('direct messages bypass error reply routing', async () => {
    const sentMessages = []
    const sock = {
        user: { id: '15551234567@s.whatsapp.net' },
        async sendMessage(chatId, content, options) {
            sentMessages.push({ chatId, content, options })
            return { key: { id: 'direct-1' } }
        }
    }
    installErrorReplyRouting(sock)

    await sendDirectMessage(sock, '15550000000@s.whatsapp.net', {
        text: '❌ The verification code is incorrect. Please try again.'
    }, { quoted: 'verification-message' })

    assert.deepEqual(sentMessages, [{
        chatId: '15550000000@s.whatsapp.net',
        content: { text: '❌ The verification code is incorrect. Please try again.' },
        options: { quoted: 'verification-message' }
    }])
})
