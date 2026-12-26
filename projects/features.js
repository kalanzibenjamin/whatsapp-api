const fs = require('fs')
const path = require('path')

const catalog = {
    verification: {
        label: 'WhatsApp number verification',
        description: 'Accept backend-created verification requests and verify matching private messages.',
        enabledByDefault: true
    },
    commands: {
        label: 'Existing bot commands',
        description: 'Enable the existing WhatsApp command set.',
        enabledByDefault: false
    },
    messageAutomation: {
        label: 'Message and group automation',
        description: 'Enable automatic replies, moderation, and message-triggered features.',
        enabledByDefault: false
    },
    statusAutomation: {
        label: 'Status automation',
        description: 'Enable existing WhatsApp status handling.',
        enabledByDefault: false
    },
    groupEvents: {
        label: 'Group event automation',
        description: 'Enable automatic responses to group membership changes.',
        enabledByDefault: false
    },
    callHandling: {
        label: 'Call handling',
        description: 'Enable configured responses to incoming WhatsApp calls.',
        enabledByDefault: false
    }
}

const dataDirectory = process.env.PROJECTS_DATA_DIR || path.join(__dirname, '..', 'data', 'projects')
const featuresPath = path.join(dataDirectory, 'features.json')

function defaultFeatures() {
    return Object.fromEntries(
        Object.entries(catalog).map(([name, feature]) => [name, feature.enabledByDefault])
    )
}

function saveFeatures(features) {
    fs.mkdirSync(dataDirectory, { recursive: true })
    const temporaryPath = `${featuresPath}.${process.pid}.tmp`
    fs.writeFileSync(temporaryPath, `${JSON.stringify(features, null, 2)}\n`, { mode: 0o600 })
    fs.renameSync(temporaryPath, featuresPath)
}

function loadFeatures() {
    try {
        const parsed = JSON.parse(fs.readFileSync(featuresPath, 'utf8'))
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            throw new Error('Project feature settings must be a JSON object.')
        }
        const features = defaultFeatures()
        for (const name of Object.keys(catalog)) {
            if (typeof parsed[name] === 'boolean') features[name] = parsed[name]
        }
        return features
    } catch (error) {
        if (error.code !== 'ENOENT') throw error
        const features = defaultFeatures()
        saveFeatures(features)
        return features
    }
}

let features = loadFeatures()

function getFeatures() {
    return { ...features }
}

function getFeatureCatalog() {
    return Object.entries(catalog).map(([id, feature]) => ({
        id,
        label: feature.label,
        description: feature.description,
        enabled: features[id]
    }))
}

function isEnabled(name) {
    if (!Object.hasOwn(catalog, name)) {
        throw new Error(`Unknown Clareon project feature: ${name}`)
    }
    return features[name]
}

function updateFeatures(updates) {
    if (!updates || typeof updates !== 'object' || Array.isArray(updates)) {
        throw Object.assign(new Error('Features must be an object.'), { statusCode: 400 })
    }

    for (const [name, enabled] of Object.entries(updates)) {
        if (!Object.hasOwn(catalog, name)) {
            throw Object.assign(new Error(`Unknown feature: ${name}`), { statusCode: 400 })
        }
        if (typeof enabled !== 'boolean') {
            throw Object.assign(new Error(`Feature "${name}" must be true or false.`), { statusCode: 400 })
        }
    }

    features = { ...features, ...updates }
    saveFeatures(features)
    return getFeatureCatalog()
}

module.exports = {
    getFeatures,
    getFeatureCatalog,
    isEnabled,
    updateFeatures
}
