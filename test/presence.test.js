const test = require('node:test')
const assert = require('node:assert/strict')
const { isCommandMessage, runWithCommandPresence, runWithPresence } = require('../lib/presence')

test('command messages briefly set available presence', async () => {
    const updates = []
    const sock = {
        sendPresenceUpdate: async type => updates.push(type)
    }
    const command = {
        key: { fromMe: false },
        message: { conversation: '.ping' }
    }

    assert.equal(isCommandMessage(command), true)
    await runWithCommandPresence(sock, command, async () => 'handled', { activeMs: 0 })
    assert.deepEqual(updates, ['available', 'unavailable'])
})

test('self-sent commands also set available presence', async () => {
    const updates = []
    const sock = {
        sendPresenceUpdate: async type => updates.push(type)
    }
    const command = {
        key: { fromMe: true },
        message: { conversation: '.ping' }
    }

    await runWithCommandPresence(sock, command, async () => 'handled', { activeMs: 0 })
    assert.deepEqual(updates, ['available', 'unavailable'])
})

test('non-command messages do not change presence', async () => {
    const updates = []
    const sock = {
        sendPresenceUpdate: async type => updates.push(type)
    }
    const message = {
        key: { fromMe: false },
        message: { conversation: 'hello' }
    }

    assert.equal(isCommandMessage(message), false)
    await runWithCommandPresence(sock, message, async () => 'handled', { activeMs: 0 })
    assert.deepEqual(updates, [])
})

test('command presence returns to unavailable after handler errors', async () => {
    const updates = []
    const sock = {
        sendPresenceUpdate: async type => updates.push(type)
    }
    const command = {
        key: { fromMe: false },
        message: { extendedTextMessage: { text: '.bad' } }
    }

    await assert.rejects(
        runWithCommandPresence(sock, command, async () => {
            throw new Error('handler failed')
        }, { activeMs: 0 }),
        /handler failed/
    )
    assert.deepEqual(updates, ['available', 'unavailable'])
})

test('presence waits before returning to unavailable', async () => {
    const updates = []
    const sock = {
        sendPresenceUpdate: async type => updates.push(type)
    }

    await runWithPresence(sock, async () => 'handled', { activeMs: 5 })
    assert.deepEqual(updates, ['available', 'unavailable'])
})
