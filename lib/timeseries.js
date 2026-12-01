/**
 * Kubernetes objects for one team's QuestDB server. Pure functions so they can be tested
 * without a cluster. Every object is named `ts-<slug>` and lives in the time-series namespace.
 */

const DEFAULT_IMAGE = 'questdb/questdb:10.2.0'
const DEFAULT_NAMESPACE = 'flowfuse-timeseries'
const DEFAULT_INGRESS_NAMESPACE = 'ingress-nginx'
const QUESTDB_UID = 10001
const HTTP_PORT = 9000
const COMPONENT = 'timeseries'

// Only the QWP WebSocket endpoints and /ping are routed from outside: no web console, no REST API
const EXTERNAL_PATHS = ['/ping', '/write/v4', '/read/v1']

// QWP connections are long-lived WebSockets, so the proxy must not cut them after its default 60s
const WEBSOCKET_ANNOTATIONS = {
    'nginx.ingress.kubernetes.io/proxy-read-timeout': '3600',
    'nginx.ingress.kubernetes.io/proxy-send-timeout': '3600'
}

/**
 * Merges the `driver.options.timeseries` settings with the values derived from the rest of the
 * driver configuration.
 * @param {object} settings - `driver.options.timeseries`
 * @param {object} context
 * @param {string} [context.projectNamespace] - the namespace hosted instances run in
 * @param {string} [context.detectedNamespace] - the namespace the forge pod runs in
 */
function resolveOptions (settings, { projectNamespace, detectedNamespace } = {}) {
    const options = { ...settings }
    if (!options.domain) {
        throw new Error('driver.options.timeseries.domain is required')
    }
    options.namespace = options.namespace || DEFAULT_NAMESPACE
    options.instanceNamespace = options.instanceNamespace || projectNamespace || 'flowforge'
    options.forgeNamespace = options.forgeNamespace || detectedNamespace || 'flowforge'
    options.ingressNamespace = options.ingressNamespace || DEFAULT_INGRESS_NAMESPACE
    if (options.namespace === options.forgeNamespace || options.namespace === options.instanceNamespace) {
        throw new Error(`driver.options.timeseries.namespace must not be the forge or instance namespace (${options.namespace})`)
    }
    return options
}

function names (database, options) {
    const slug = database.meta.slug
    return {
        name: `ts-${slug}`,
        host: `${slug}.${options.domain}`,
        namespace: options.namespace
    }
}

function labels (team, database) {
    return {
        'app.kubernetes.io/name': 'questdb',
        'app.kubernetes.io/managed-by': 'flowfuse',
        'flowfuse.com/component': COMPONENT,
        'flowfuse.com/team': team.hashid,
        'flowfuse.com/timeseries': database.meta.slug
    }
}

function secret (team, database, options, credentials) {
    const { name, namespace } = names(database, options)
    return {
        apiVersion: 'v1',
        kind: 'Secret',
        metadata: { name, namespace, labels: labels(team, database) },
        type: 'Opaque',
        stringData: {
            'http-user': credentials.username,
            'http-password': credentials.password
        }
    }
}

function persistentVolumeClaim (team, database, options, tier) {
    const { name, namespace } = names(database, options)
    const spec = {
        accessModes: ['ReadWriteOnce'],
        resources: { requests: { storage: tier.storage } }
    }
    if (options.storageClass) {
        spec.storageClassName = options.storageClass
    }
    return {
        apiVersion: 'v1',
        kind: 'PersistentVolumeClaim',
        metadata: { name, namespace, labels: labels(team, database) },
        spec
    }
}

function secretEnv (envName, secretName, key) {
    return { name: envName, valueFrom: { secretKeyRef: { name: secretName, key } } }
}

function containerResources (tier) {
    const quantities = { cpu: String(tier.cpu), memory: tier.memory }
    return { requests: quantities, limits: { ...quantities } }
}

function deployment (team, database, options, tier, image) {
    const { name, namespace } = names(database, options)
    const podLabels = labels(team, database)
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
            resources: containerResources(tier),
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
            selector: { matchLabels: { 'flowfuse.com/timeseries': database.meta.slug } },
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

function service (team, database, options) {
    const { name, namespace } = names(database, options)
    return {
        apiVersion: 'v1',
        kind: 'Service',
        metadata: { name, namespace, labels: labels(team, database) },
        spec: {
            type: 'ClusterIP',
            selector: { 'flowfuse.com/timeseries': database.meta.slug },
            ports: [{ name: 'http', port: HTTP_PORT, targetPort: 'http' }]
        }
    }
}

function ingress (team, database, options) {
    const { name, namespace, host } = names(database, options)
    const spec = {
        rules: [{
            host,
            http: {
                paths: EXTERNAL_PATHS.map(path => ({
                    path,
                    pathType: 'Exact',
                    backend: { service: { name, port: { number: HTTP_PORT } } }
                }))
            }
        }]
    }
    if (options.ingressClass) {
        spec.ingressClassName = options.ingressClass
    }
    if (options.tlsSecretName) {
        spec.tls = [{ hosts: [host], secretName: options.tlsSecretName }]
    }
    return {
        apiVersion: 'networking.k8s.io/v1',
        kind: 'Ingress',
        metadata: {
            name,
            namespace,
            labels: labels(team, database),
            annotations: { ...WEBSOCKET_ANNOTATIONS, ...(options.ingressAnnotations || {}) }
        },
        spec
    }
}

function namespaceSelector (namespace) {
    return { namespaceSelector: { matchLabels: { 'kubernetes.io/metadata.name': namespace } } }
}

/** Lets only hosted instances, the forge and the ingress controller reach the server */
function networkPolicy (team, database, options) {
    const { name, namespace } = names(database, options)
    const sources = [...new Set([options.instanceNamespace, options.forgeNamespace, options.ingressNamespace])]
    return {
        apiVersion: 'networking.k8s.io/v1',
        kind: 'NetworkPolicy',
        metadata: { name, namespace, labels: labels(team, database) },
        spec: {
            podSelector: { matchLabels: { 'flowfuse.com/timeseries': database.meta.slug } },
            policyTypes: ['Ingress'],
            ingress: [{
                // @kubernetes/client-node serializes V1NetworkPolicyIngressRule.from from the
                // `_from` attribute and silently drops a plain `from` key
                _from: sources.map(source => namespaceSelector(source)),
                ports: [{ protocol: 'TCP', port: HTTP_PORT }]
            }]
        }
    }
}

/** The message of a Kubernetes API error's Status body, falling back to the error's own message */
function apiErrorMessage (err) {
    let body = err?.body
    if (typeof body === 'string') {
        try {
            body = JSON.parse(body)
        } catch (_) {
            body = null
        }
    }
    return body?.message || err?.message || String(err)
}

function endpoints (database, options) {
    const { name, namespace, host } = names(database, options)
    return {
        // Instances run in another namespace, so the service is addressed with its namespace
        internal: { host: `${name}.${namespace}.svc`, port: HTTP_PORT },
        external: { protocol: 'wss', host, port: 443 }
    }
}

/** A VolumeSnapshot of the server's PVC. The class is the cluster default unless one is named. */
function volumeSnapshot (team, database, options, name) {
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
                'flowfuse.com/team': team.hashid,
                'flowfuse.com/timeseries': database.meta.slug
            }
        },
        spec
    }
}

/** `ts-<slug>-<yyyymmddhhmmss>`, in UTC */
function snapshotName (database, date) {
    const stamp = date.toISOString().replace(/\D/g, '').slice(0, 14)
    return `ts-${database.meta.slug}-${stamp}`
}

function snapshotSelector (database) {
    return `flowfuse.com/component=${COMPONENT},flowfuse.com/timeseries=${database.meta.slug}`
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

function parseQuantity (value) {
    const match = String(value).match(/^(\d+(?:\.\d+)?)([KMGTPE]i?)?$/)
    if (!match) {
        return NaN
    }
    const powers = { K: 1, M: 2, G: 3, T: 4, P: 5, E: 6 }
    const unit = match[2] || ''
    const base = unit.endsWith('i') ? 1024 : 1000
    return Number(match[1]) * base ** (powers[unit[0]] || 0)
}

module.exports = {
    DEFAULT_IMAGE,
    DEFAULT_NAMESPACE,
    EXTERNAL_PATHS,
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
    networkPolicy,
    endpoints,
    apiErrorMessage,
    volumeSnapshot,
    snapshotName,
    snapshotSelector,
    snapshotTaken,
    deploymentReady,
    deploymentState,
    parseQuantity
}
