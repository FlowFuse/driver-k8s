/**
 * Helpers and the driver methods for the per-team QuestDB servers the Kubernetes driver manages.
 *
 * Every object is named `ts-<id>`, where `<id>` is the lowercased team hashid, and lives in the
 * time-series namespace. Instances and devices reach a server through the Ingress host
 * `<id>.<domain>`; the forge reaches it through the in-cluster Service address.
 */
const got = require('got').extend({ retry: { limit: 0 } })

const DEFAULT_IMAGE = 'questdb/questdb:10.2.0'
const DEFAULT_NAMESPACE = 'flowfuse-timeseries'
const QUESTDB_UID = 10001
const HTTP_PORT = 9000
const COMPONENT = 'timeseries'
const SNAPSHOT_API = { group: 'snapshot.storage.k8s.io', version: 'v1', plural: 'volumesnapshots' }

/**
 * Merges the `driver.options.timeseries` settings with the default domain, `ts.` plus the
 * instance base domain.
 * @param {object} settings - `driver.options.timeseries`
 * @param {string} [baseDomain] - the platform base domain
 */
function resolveOptions (settings, baseDomain) {
    const options = { ...settings }
    options.domain = options.domain || (baseDomain ? `ts.${baseDomain}` : undefined)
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

function deployment (database, options, size, image) {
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
            image: image || database.image || DEFAULT_IMAGE,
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
    return { external: { protocol: 'wss', host, port: 443 } }
}

/** A VolumeSnapshot of the server's PVC. The class is the cluster default unless one is named. */
function volumeSnapshot (database, options, name) {
    const { name: claim, namespace } = names(database, options)
    const spec = { source: { persistentVolumeClaimName: claim } }
    if (options.snapshotClass) {
        spec.volumeSnapshotClassName = options.snapshotClass
    }
    return {
        apiVersion: 'snapshot.storage.k8s.io/v1',
        kind: 'VolumeSnapshot',
        metadata: {
            name,
            namespace,
            labels: {
                'flowfuse.com/component': COMPONENT,
                'flowfuse.com/team': database.Team.hashid,
                'flowfuse.com/timeseries': serverId(database)
            }
        },
        spec
    }
}

/** `ts-<id>-<yyyymmddhhmmss>`, in UTC */
function snapshotName (database, date) {
    const stamp = date.toISOString().replace(/\D/g, '').slice(0, 14)
    return `ts-${serverId(database)}-${stamp}`
}

function snapshotSelector (database) {
    return `flowfuse.com/component=${COMPONENT},flowfuse.com/timeseries=${serverId(database)}`
}

/** The snapshot has been taken from the volume, so the checkpoint can be released */
function snapshotTaken (snapshot) {
    return !!(snapshot?.status?.creationTime || snapshot?.status?.readyToUse)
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
        const { k8sApi, k8sAppApi, k8sNetApi, k8sCustomApi, app, options } = context()
        return { k8sApi, k8sAppApi, k8sNetApi, k8sCustomApi, app, options: resolveOptions(options, app.config.domain) }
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

    async function removeObjects (database) {
        const { k8sApi, k8sAppApi, k8sNetApi, options } = settings()
        const { name, namespace } = names(database, options)
        await ignoreNotFound(k8sNetApi.deleteNamespacedIngress({ name, namespace }))
        await ignoreNotFound(k8sApi.deleteNamespacedService({ name, namespace }))
        await ignoreNotFound(k8sAppApi.deleteNamespacedDeployment({ name, namespace }))
        await ignoreNotFound(k8sApi.deleteNamespacedPersistentVolumeClaim({ name, namespace }))
        await ignoreNotFound(k8sApi.deleteNamespacedSecret({ name, namespace }))
    }

    // CHECKPOINT statements go over the REST API on the in-cluster address
    async function exec (database, credentials, query) {
        const { options } = settings()
        await got.get(`${serviceUrl(database, options)}/exec`, {
            searchParams: { query },
            username: credentials.username,
            password: credentials.password,
            timeout: 10000
        })
    }

    async function waitForSnapshot (name) {
        const { k8sCustomApi, options } = settings()
        const timeout = options.snapshotTimeout ?? 300000
        const deadline = Date.now() + timeout
        while (Date.now() < deadline) {
            const snapshot = await k8sCustomApi.getNamespacedCustomObject({ ...SNAPSHOT_API, namespace: options.namespace, name })
            if (snapshotTaken(snapshot)) {
                return
            }
            if (snapshot.status?.error?.message) {
                throw new Error(`Snapshot ${name} failed: ${snapshot.status.error.message}`)
            }
            await sleep(2000)
        }
        throw new Error(`Snapshot ${name} was not taken within ${timeout / 1000}s`)
    }

    return {
        // One QuestDB server per team, in the time-series namespace. Existing objects are kept and
        // a failure only removes what this call created, so an existing volume and its data are
        // never deleted by a create.
        createTimeseriesDatabase: async (database, { credentials, size, image }) => {
            const { k8sApi, k8sAppApi, k8sNetApi, app, options } = settings()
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
                if (await createIfAbsent(() => k8sNetApi.createNamespacedIngress({ namespace, body: ingress(database, options) }))) {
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
            await restart(database)
        },
        upgradeTimeseriesDatabase: async (database, image) => {
            const current = await readDeployment(database)
            current.spec.template.spec.containers[0].image = image
            await replaceDeployment(current)
            await waitForDatabase(database)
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
        },
        // The checkpoint makes the volume consistent while the snapshot is taken, and is always released
        backupTimeseriesDatabase: async (database, credentials) => {
            const { k8sCustomApi, app, options } = settings()
            const name = snapshotName(database, new Date())
            await exec(database, credentials, 'CHECKPOINT CREATE')
            try {
                await k8sCustomApi.createNamespacedCustomObject({
                    ...SNAPSHOT_API,
                    namespace: options.namespace,
                    body: volumeSnapshot(database, options, name)
                })
                await waitForSnapshot(name)
            } finally {
                await exec(database, credentials, 'CHECKPOINT RELEASE').catch(err => {
                    app.log.error(`[k8s] CHECKPOINT RELEASE failed for time-series database ${serverId(database)}: ${err.message}`)
                })
            }
        },
        listTimeseriesSnapshots: async (database) => {
            const { k8sCustomApi, options } = settings()
            const result = await k8sCustomApi.listNamespacedCustomObject({
                ...SNAPSHOT_API,
                namespace: options.namespace,
                labelSelector: snapshotSelector(database)
            })
            return result.items.map(item => ({
                name: item.metadata.name,
                createdAt: new Date(item.status?.creationTime || item.metadata.creationTimestamp)
            }))
        },
        deleteTimeseriesSnapshot: async (database, name) => {
            const { k8sCustomApi, options } = settings()
            await ignoreNotFound(k8sCustomApi.deleteNamespacedCustomObject({ ...SNAPSHOT_API, namespace: options.namespace, name }))
        }
    }
}

module.exports = {
    createApi,
    DEFAULT_IMAGE,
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
    volumeSnapshot,
    snapshotName,
    snapshotSelector,
    snapshotTaken,
    deploymentReady,
    deploymentState
}
