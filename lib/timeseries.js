/**
 * Helpers and the driver methods for the per-team QuestDB servers the Kubernetes driver manages.
 *
 * Every object is named `ts-<id>`, where `<id>` is the lowercased team hashid, and lives in the
 * time-series namespace. Instances and devices reach a server through the Ingress host
 * `<id>.<domain>`; the forge reaches it through the in-cluster Service address.
 */
const got = require('got').extend({ retry: { limit: 0 } })

const DEFAULT_IMAGE = 'questdb/questdb:10.2.0'
// One size for every team. Storage is the size of the volume.
const DEFAULT_SIZE = { cpu: 1, memory: '2Gi', storage: '20Gi' }
const DEFAULT_NAMESPACE = 'flowfuse-timeseries'
const QUESTDB_UID = 10001
const HTTP_PORT = 9000
const COMPONENT = 'timeseries'

/**
 * Merges the `driver.options.timeseries` settings with the default domain, `ts.` plus the
 * instance base domain.
 * @param {object} settings - `driver.options.timeseries`
 * @param {string} [baseDomain] - the platform base domain
 * @param {string} [baseURL] - the platform base URL; servers use wss when it is https, ws when it is http
 */
function resolveOptions (settings, baseDomain, baseURL) {
    const options = { ...settings }
    options.domain = options.domain || (baseDomain ? `ts.${baseDomain}` : undefined)
    options.secure = baseURL ? new URL(baseURL).protocol === 'https:' : true
    if (!options.domain) {
        throw new Error('driver.options.timeseries.domain is required')
    }
    options.namespace = options.namespace || DEFAULT_NAMESPACE
    return options
}

/** Hashids are mixed case, DNS and Kubernetes names are not */
function serverId (database) {
    return database.Team.hashid.toLowerCase()
}

function names (database, options) {
    const id = serverId(database)
    return {
        id,
        name: `ts-${id}`,
        host: `${id}.${options.domain}`,
        namespace: options.namespace
    }
}

function labels (database) {
    return {
        'app.kubernetes.io/name': 'questdb',
        'app.kubernetes.io/managed-by': 'flowfuse',
        'flowfuse.com/component': COMPONENT,
        'flowfuse.com/team': database.Team.hashid,
        'flowfuse.com/timeseries': serverId(database)
    }
}

function secret (database, options, credentials) {
    const { name, namespace } = names(database, options)
    return {
        apiVersion: 'v1',
        kind: 'Secret',
        metadata: { name, namespace, labels: labels(database) },
        type: 'Opaque',
        stringData: {
            'http-user': credentials.username,
            'http-password': credentials.password
        }
    }
}

function persistentVolumeClaim (database, options, size) {
    const { name, namespace } = names(database, options)
    const spec = {
        accessModes: ['ReadWriteOnce'],
        resources: { requests: { storage: size.storage } }
    }
    if (options.storageClass) {
        spec.storageClassName = options.storageClass
    }
    return {
        apiVersion: 'v1',
        kind: 'PersistentVolumeClaim',
        metadata: { name, namespace, labels: labels(database) },
        spec
    }
}

function secretEnv (envName, secretName, key) {
    return { name: envName, valueFrom: { secretKeyRef: { name: secretName, key } } }
}

function containerResources (size) {
    const quantities = { cpu: String(size.cpu), memory: size.memory }
    return { requests: quantities, limits: { ...quantities } }
}

function deployment (database, options, size, image = DEFAULT_IMAGE) {
    const { name, namespace } = names(database, options)
    const podLabels = labels(database)
    const spec = {
        securityContext: {
            runAsNonRoot: true,
            runAsUser: QUESTDB_UID,
            runAsGroup: QUESTDB_UID,
            fsGroup: QUESTDB_UID
        },
        containers: [{
            name: 'questdb',
            image,
            ports: [
                { name: 'http', containerPort: HTTP_PORT },
                { name: 'health', containerPort: 9003 }
            ],
            env: [
                // The secret holds the values, so they never appear in the pod spec
                secretEnv('QDB_HTTP_USER', name, 'http-user'),
                secretEnv('QDB_HTTP_PASSWORD', name, 'http-password'),
                { name: 'QDB_PG_ENABLED', value: 'false' },
                { name: 'QDB_LINE_TCP_ENABLED', value: 'false' },
                { name: 'QDB_METRICS_ENABLED', value: 'true' },
                { name: 'QDB_RAM_USAGE_LIMIT_PERCENT', value: '80' },
                // With HTTP auth on, the health endpoint the probes use would otherwise need credentials
                { name: 'QDB_HTTP_HEALTH_CHECK_AUTHENTICATION_REQUIRED', value: 'false' },
                { name: 'QDB_CONFIG_VALIDATION_STRICT', value: 'true' }
            ],
            resources: containerResources(size),
            volumeMounts: [{ name: 'data', mountPath: '/var/lib/questdb' }],
            // QuestDB replays its WAL on start, so allow two minutes before liveness applies
            startupProbe: { httpGet: { path: '/', port: 'health' }, periodSeconds: 5, failureThreshold: 24 },
            readinessProbe: { httpGet: { path: '/', port: 'health' }, periodSeconds: 10 },
            livenessProbe: { httpGet: { path: '/', port: 'health' }, periodSeconds: 20, failureThreshold: 3 },
            securityContext: {
                allowPrivilegeEscalation: false,
                capabilities: { drop: ['ALL'] }
            }
        }],
        volumes: [{ name: 'data', persistentVolumeClaim: { claimName: name } }]
    }
    if (options.nodeSelector && Object.keys(options.nodeSelector).length) {
        spec.nodeSelector = options.nodeSelector
    }
    if (options.tolerations?.length) {
        spec.tolerations = options.tolerations
    }
    return {
        apiVersion: 'apps/v1',
        kind: 'Deployment',
        metadata: { name, namespace, labels: podLabels },
        spec: {
            replicas: 1,
            // A ReadWriteOnce volume can't attach to two pods during a rolling update
            strategy: { type: 'Recreate' },
            selector: { matchLabels: { 'flowfuse.com/timeseries': serverId(database) } },
            template: {
                metadata: {
                    labels: podLabels,
                    annotations: {
                        'prometheus.io/scrape': 'true',
                        'prometheus.io/port': '9003'
                    }
                },
                spec
            }
        }
    }
}

function service (database, options) {
    const { name, namespace } = names(database, options)
    return {
        apiVersion: 'v1',
        kind: 'Service',
        metadata: { name, namespace, labels: labels(database) },
        spec: {
            type: 'ClusterIP',
            selector: { 'flowfuse.com/timeseries': serverId(database) },
            ports: [{ name: 'http', port: HTTP_PORT, targetPort: 'http' }]
        }
    }
}

function ingress (database, options) {
    const { name, namespace, host } = names(database, options)
    const spec = {
        rules: [{
            host,
            http: {
                paths: [{
                    path: '/',
                    pathType: 'Prefix',
                    backend: { service: { name, port: { number: HTTP_PORT } } }
                }]
            }
        }]
    }
    if (options.ingressClass) {
        spec.ingressClassName = options.ingressClass
    }
    if (options.tlsSecretName) {
        spec.tls = [{ hosts: [host], secretName: options.tlsSecretName }]
    }
    const metadata = { name, namespace, labels: labels(database) }
    if (options.ingressAnnotations) {
        metadata.annotations = options.ingressAnnotations
    }
    return { apiVersion: 'networking.k8s.io/v1', kind: 'Ingress', metadata, spec }
}

function endpoints (database, options) {
    const { host } = names(database, options)
    if (options.secure) {
        return { external: { protocol: 'wss', host, port: 443 } }
    }
    return { external: { protocol: 'ws', host, port: 80 } }
}

/** The Deployment has rolled out its latest spec and the pod is ready */
function deploymentReady (deployment) {
    const status = deployment.status || {}
    const observed = status.observedGeneration ?? deployment.metadata?.generation ?? 0
    if (observed < (deployment.metadata?.generation ?? 0)) {
        return false
    }
    return (status.updatedReplicas ?? 0) >= 1 && (status.readyReplicas ?? 0) >= 1
}

/** @returns {'running'|'stopped'|'starting'|'error'} */
function deploymentState (deployment) {
    if ((deployment.spec?.replicas ?? 1) === 0) {
        return 'stopped'
    }
    const failed = (deployment.status?.conditions || []).some(c => c.type === 'Progressing' && c.status === 'False')
    if (failed) {
        return 'error'
    }
    return (deployment.status?.readyReplicas ?? 0) >= 1 ? 'running' : 'starting'
}

// Compares the parts of an Ingress the driver sets. Key order is ignored.
function sameIngress (a, b) {
    return stableJson(a) === stableJson(b)
}

function stableJson (value) {
    if (Array.isArray(value)) {
        return `[${value.map(stableJson).join(',')}]`
    }
    if (value && typeof value === 'object') {
        return `{${Object.keys(value).sort().filter(k => value[k] !== undefined).map(k => `${JSON.stringify(k)}:${stableJson(value[k])}`).join(',')}}`
    }
    return JSON.stringify(value)
}

function createApi (context) {
    const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms))
    const isNotFound = (err) => err?.code === 404 || err?.statusCode === 404 || err?.response?.statusCode === 404
    const isConflict = (err) => err?.code === 409 || err?.statusCode === 409 || err?.response?.statusCode === 409

    async function ignoreNotFound (promise) {
        try {
            return await promise
        } catch (err) {
            if (!isNotFound(err)) {
                throw err
            }
        }
    }

    /** @returns {Promise<boolean>} true when the object was created, false when it already existed */
    async function createIfAbsent (create) {
        try {
            await create()
            return true
        } catch (err) {
            if (isConflict(err)) {
                return false
            }
            throw err
        }
    }

    // Resolved on every call so a forge that doesn't manage time-series servers needs no settings
    function settings () {
        const { k8sApi, k8sAppApi, k8sNetApi, app, options } = context()
        return { k8sApi, k8sAppApi, k8sNetApi, app, options: resolveOptions(options, app.config.domain, app.config.base_url) }
    }

    function readDeployment (database) {
        const { k8sAppApi, options } = settings()
        const { name, namespace } = names(database, options)
        return k8sAppApi.readNamespacedDeployment({ name, namespace })
    }

    function replaceDeployment (deployment) {
        const { k8sAppApi } = settings()
        const { name, namespace } = deployment.metadata
        return k8sAppApi.replaceNamespacedDeployment({ name, namespace, body: deployment })
    }

    // The forge reaches the server through the in-cluster Service, not the public host
    function serviceUrl (database, options) {
        const { name, namespace } = names(database, options)
        return `http://${name}.${namespace}.svc:${HTTP_PORT}`
    }

    // The pod being ready is not enough: the wait ends when /ping answers through the Service
    async function waitForDatabase (database) {
        const { options } = settings()
        const timeout = options.readyTimeout ?? 300000
        const deadline = Date.now() + timeout
        let ready = false
        while (Date.now() < deadline) {
            if (!ready) {
                ready = deploymentReady(await readDeployment(database))
            }
            if (ready) {
                try {
                    await got.get(`${serviceUrl(database, options)}/ping`, { timeout: 5000 })
                    return
                } catch (err) {
                    // Not answering yet
                }
            }
            await sleep(3000)
        }
        throw new Error(`QuestDB did not become ready within ${timeout / 1000}s`)
    }

    async function scale (database, replicas) {
        const deployment = await readDeployment(database)
        deployment.spec.replicas = replicas
        await replaceDeployment(deployment)
    }

    async function setSecret (database, credentials) {
        const { k8sApi, options } = settings()
        const { name, namespace } = names(database, options)
        const fresh = secret(database, options, credentials)
        if (await createIfAbsent(() => k8sApi.createNamespacedSecret({ namespace, body: fresh }))) {
            return true
        }
        // The row holds the current credentials, so the Secret must match them
        const existing = await k8sApi.readNamespacedSecret({ name, namespace })
        existing.data = undefined
        existing.stringData = fresh.stringData
        await k8sApi.replaceNamespacedSecret({ name, namespace, body: existing })
        return false
    }

    // Environment from a Secret is only read at start, so the pod is restarted
    async function restart (database) {
        const deployment = await readDeployment(database)
        deployment.spec.template.metadata.annotations = {
            ...(deployment.spec.template.metadata.annotations || {}),
            'flowfuse.com/restartedAt': new Date().toISOString()
        }
        await replaceDeployment(deployment)
        await waitForDatabase(database)
    }

    // Creates the Ingress, or brings an existing one in line with the current settings, so a change
    // to tlsSecretName, ingressClass or ingressAnnotations reaches servers created before it.
    // Resolves true when the Ingress was created.
    async function syncIngress (database) {
        const { k8sNetApi, options } = settings()
        const { name, namespace } = names(database, options)
        const desired = ingress(database, options)
        if (await createIfAbsent(() => k8sNetApi.createNamespacedIngress({ namespace, body: desired }))) {
            return true
        }
        const existing = await k8sNetApi.readNamespacedIngress({ name, namespace })
        const current = { spec: existing.spec, labels: existing.metadata.labels, annotations: existing.metadata.annotations || {} }
        const wanted = { spec: desired.spec, labels: desired.metadata.labels, annotations: desired.metadata.annotations || {} }
        if (sameIngress(current, wanted)) {
            return false
        }
        existing.spec = desired.spec
        existing.metadata.labels = desired.metadata.labels
        existing.metadata.annotations = desired.metadata.annotations
        await k8sNetApi.replaceNamespacedIngress({ name, namespace, body: existing })
        return false
    }

    async function removeObjects (database) {
        const { k8sApi, k8sAppApi, k8sNetApi, options } = settings()
        const { name, namespace } = names(database, options)
        await ignoreNotFound(k8sNetApi.deleteNamespacedIngress({ name, namespace }))
        await ignoreNotFound(k8sApi.deleteNamespacedService({ name, namespace }))
        await ignoreNotFound(k8sAppApi.deleteNamespacedDeployment({ name, namespace }))
        await ignoreNotFound(k8sApi.deleteNamespacedPersistentVolumeClaim({ name, namespace }))
        await ignoreNotFound(k8sApi.deleteNamespacedSecret({ name, namespace }))
    }

    return {
        // One QuestDB server per team, in the time-series namespace. Existing objects are kept and
        // a failure only removes what this call created, so an existing volume and its data are
        // never deleted by a create.
        createTimeseriesDatabase: async (database, { credentials }) => {
            const { k8sApi, k8sAppApi, k8sNetApi, app, options } = settings()
            const image = options.image || DEFAULT_IMAGE
            const size = { ...DEFAULT_SIZE, ...options.size }
            const { id, name, namespace } = names(database, options)
            const created = []
            try {
                if (await setSecret(database, credentials)) {
                    created.push(() => k8sApi.deleteNamespacedSecret({ name, namespace }))
                }
                if (await createIfAbsent(() => k8sApi.createNamespacedPersistentVolumeClaim({ namespace, body: persistentVolumeClaim(database, options, size) }))) {
                    created.push(() => k8sApi.deleteNamespacedPersistentVolumeClaim({ name, namespace }))
                }
                if (await createIfAbsent(() => k8sAppApi.createNamespacedDeployment({ namespace, body: deployment(database, options, size, image) }))) {
                    created.push(() => k8sAppApi.deleteNamespacedDeployment({ name, namespace }))
                }
                if (await createIfAbsent(() => k8sApi.createNamespacedService({ namespace, body: service(database, options) }))) {
                    created.push(() => k8sApi.deleteNamespacedService({ name, namespace }))
                }
                if (await syncIngress(database)) {
                    created.push(() => k8sNetApi.deleteNamespacedIngress({ name, namespace }))
                }
                await waitForDatabase(database)
            } catch (err) {
                for (const undo of created.reverse()) {
                    await ignoreNotFound(undo()).catch(cleanupErr => {
                        app.log.error(`[k8s] cleanup after failed create of time-series database ${id} failed: ${cleanupErr.message}`)
                    })
                }
                throw err
            }
            return {
                endpoints: endpoints(database, options),
                meta: { namespace }
            }
        },
        removeTimeseriesDatabase: async (database) => {
            await removeObjects(database)
        },
        suspendTimeseriesDatabase: async (database) => {
            await scale(database, 0)
        },
        resumeTimeseriesDatabase: async (database) => {
            await scale(database, 1)
            await waitForDatabase(database)
        },
        rotateTimeseriesCredentials: async (database, credentials) => {
            await setSecret(database, credentials)
            await syncIngress(database)
            await restart(database)
        },
        // Brings every server's Ingress in line with the current settings. Run when the driver
        // starts; a failure on one server is logged and the others are still updated.
        reconcileTimeseriesIngresses: async () => {
            const { k8sAppApi, app, options } = settings()
            const result = await k8sAppApi.listNamespacedDeployment({
                namespace: options.namespace,
                labelSelector: `flowfuse.com/component=${COMPONENT}`
            })
            for (const item of result.items) {
                const hashid = item.metadata.labels?.['flowfuse.com/team']
                if (!hashid) {
                    continue
                }
                try {
                    await syncIngress({ Team: { hashid } })
                } catch (err) {
                    app.log.warn(`[k8s] Could not update the time-series ingress for team ${hashid}: ${err.message}`)
                }
            }
        },
        // Ids of every server in the namespace, whether or not the forge still has a row
        listTimeseriesDatabases: async () => {
            const { k8sAppApi, options } = settings()
            const result = await k8sAppApi.listNamespacedDeployment({
                namespace: options.namespace,
                labelSelector: `flowfuse.com/component=${COMPONENT}`
            })
            return result.items.map(item => item.metadata.labels?.['flowfuse.com/timeseries']).filter(Boolean)
        },
        getTimeseriesDatabaseState: async (database) => {
            try {
                return deploymentState(await readDeployment(database))
            } catch (err) {
                if (isNotFound(err)) {
                    return 'unknown'
                }
                throw err
            }
        }
    }
}

module.exports = {
    createApi,
    DEFAULT_IMAGE,
    DEFAULT_SIZE,
    DEFAULT_NAMESPACE,
    HTTP_PORT,
    resolveOptions,
    names,
    labels,
    secret,
    persistentVolumeClaim,
    containerResources,
    deployment,
    service,
    ingress,
    endpoints,
    deploymentReady,
    deploymentState
}
