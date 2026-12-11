const test = require('node:test')
const assert = require('node:assert/strict')

const resources = require('../lib/timeseries.js')

const database = { Team: { hashid: 'TeamHash1' } }
const size = { cpu: '1', memory: '2Gi', storage: '20Gi' }
const credentials = { username: 't_teamhash1', password: 'http-SECRET-1' }
const options = resources.resolveOptions({
    storageClass: 'gp3-questdb',
    ingressClass: 'traefik',
    ingressAnnotations: { 'cert-manager.io/cluster-issuer': 'letsencrypt' },
    tlsSecretName: 'ts-wildcard',
    nodeSelector: { role: 'questdb' },
    tolerations: [{ key: 'questdb', operator: 'Exists', effect: 'NoSchedule' }]
}, 'example.com')

test('resolveOptions', async (t) => {
    await t.test('defaults the namespace and the domain', () => {
        assert.equal(options.namespace, 'flowfuse-timeseries')
        assert.equal(options.domain, 'ts.example.com')
    })

    await t.test('lets the domain setting override the default', () => {
        const resolved = resources.resolveOptions({ domain: 'ts.flowfuse.com', namespace: 'ts' }, 'flowfuse.cloud')
        assert.deepEqual([resolved.domain, resolved.namespace], ['ts.flowfuse.com', 'ts'])
    })

    await t.test('requires a domain when there is no base domain', () => {
        assert.throws(() => resources.resolveOptions({}), /domain is required/)
    })
})

test('names every object after the team hashid in the time-series namespace', () => {
    for (const object of [
        resources.secret(database, options, credentials),
        resources.persistentVolumeClaim(database, options, size),
        resources.deployment(database, options, size),
        resources.service(database, options),
        resources.ingress(database, options)
    ]) {
        assert.equal(object.metadata.name, 'ts-teamhash1')
        assert.equal(object.metadata.namespace, 'flowfuse-timeseries')
        assert.equal(object.metadata.labels['flowfuse.com/component'], 'timeseries')
        assert.equal(object.metadata.labels['flowfuse.com/team'], 'TeamHash1')
        assert.equal(object.metadata.labels['flowfuse.com/timeseries'], 'teamhash1')
    }
})

test('keeps credentials in the Secret and out of the pod spec', () => {
    const deployment = resources.deployment(database, options, size)
    assert.ok(!JSON.stringify(deployment).includes('SECRET'))
    const env = deployment.spec.template.spec.containers[0].env
    assert.deepEqual(env.find(e => e.name === 'QDB_HTTP_PASSWORD'), { name: 'QDB_HTTP_PASSWORD', valueFrom: { secretKeyRef: { name: 'ts-teamhash1', key: 'http-password' } } })
    assert.deepEqual(env.find(e => e.name === 'QDB_HTTP_USER'), { name: 'QDB_HTTP_USER', valueFrom: { secretKeyRef: { name: 'ts-teamhash1', key: 'http-user' } } })
    assert.deepEqual(resources.secret(database, options, credentials).stringData, { 'http-user': 't_teamhash1', 'http-password': 'http-SECRET-1' })
})

test('runs one non-root pod with a Recreate strategy, guaranteed resources and the node placement', () => {
    const deployment = resources.deployment(database, options, size)
    assert.equal(deployment.spec.replicas, 1)
    assert.deepEqual(deployment.spec.strategy, { type: 'Recreate' })
    const pod = deployment.spec.template.spec
    assert.equal(pod.securityContext.runAsNonRoot, true)
    assert.equal(pod.securityContext.runAsUser, 10001)
    assert.equal(pod.securityContext.fsGroup, 10001)
    assert.deepEqual(pod.containers[0].resources, { requests: { cpu: '1', memory: '2Gi' }, limits: { cpu: '1', memory: '2Gi' } })
    assert.deepEqual(pod.nodeSelector, { role: 'questdb' })
    assert.equal(pod.tolerations.length, 1)
    assert.ok(pod.containers[0].env.some(e => e.name === 'QDB_HTTP_HEALTH_CHECK_AUTHENTICATION_REQUIRED' && e.value === 'false'))
})

test('disables PGWire and TCP ILP and exposes only the HTTP and health ports', () => {
    const container = resources.deployment(database, options, size).spec.template.spec.containers[0]
    assert.deepEqual(container.env.filter(e => e.value !== undefined && /ENABLED$/.test(e.name) && /PG|LINE_TCP/.test(e.name)), [
        { name: 'QDB_PG_ENABLED', value: 'false' },
        { name: 'QDB_LINE_TCP_ENABLED', value: 'false' }
    ])
    assert.deepEqual(container.ports.map(p => p.containerPort), [9000, 9003])
    assert.ok(!JSON.stringify(container).includes('8812'))
})

test('uses the requested image, then the default', () => {
    const image = requested => resources.deployment(database, options, size, requested).spec.template.spec.containers[0].image
    assert.equal(image(), resources.DEFAULT_IMAGE)
    assert.equal(image('q:2'), 'q:2')
})

test('requests the size storage from the configured StorageClass', () => {
    const pvc = resources.persistentVolumeClaim(database, options, size)
    assert.deepEqual(pvc.spec, { accessModes: ['ReadWriteOnce'], resources: { requests: { storage: '20Gi' } }, storageClassName: 'gp3-questdb' })
})

test('routes every path of the host through the ingress', () => {
    const ingress = resources.ingress(database, options)
    const rule = ingress.spec.rules[0]
    assert.equal(rule.host, 'teamhash1.ts.example.com')
    assert.deepEqual(rule.http.paths.map(p => [p.path, p.pathType]), [['/', 'Prefix']])
    assert.equal(rule.http.paths[0].backend.service.port.number, 9000)
    assert.equal(ingress.spec.ingressClassName, 'traefik')
    assert.deepEqual(ingress.spec.tls, [{ hosts: ['teamhash1.ts.example.com'], secretName: 'ts-wildcard' }])
})

test('adds only the configured ingress annotations', () => {
    assert.deepEqual(resources.ingress(database, options).metadata.annotations, { 'cert-manager.io/cluster-issuer': 'letsencrypt' })
    assert.equal(resources.ingress(database, { ...options, ingressAnnotations: undefined }).metadata.annotations, undefined)
})

test('exposes HTTP inside the cluster only', () => {
    const service = resources.service(database, options)
    assert.equal(service.spec.type, 'ClusterIP')
    assert.deepEqual(service.spec.ports.map(p => p.port), [9000])
})

test('exposes only the external endpoint', () => {
    assert.deepEqual(resources.endpoints(database, options), {
        external: { protocol: 'wss', host: 'teamhash1.ts.example.com', port: 443 }
    })
})

test('uses wss when the base URL is https and ws when it is http', () => {
    const secure = resources.resolveOptions({}, 'example.com', 'https://forge.example.com')
    assert.deepEqual(resources.endpoints(database, secure), {
        external: { protocol: 'wss', host: 'teamhash1.ts.example.com', port: 443 }
    })
    const plain = resources.resolveOptions({}, 'example.com', 'http://forge.example.com')
    assert.deepEqual(resources.endpoints(database, plain), {
        external: { protocol: 'ws', host: 'teamhash1.ts.example.com', port: 80 }
    })
})

test('omits optional settings that are not configured', () => {
    const minimal = resources.resolveOptions({}, 'example.com')
    assert.equal(resources.persistentVolumeClaim(database, minimal, size).spec.storageClassName, undefined)
    assert.equal(resources.deployment(database, minimal, size).spec.template.spec.nodeSelector, undefined)
    assert.equal(resources.ingress(database, minimal).spec.tls, undefined)
    assert.equal(resources.ingress(database, minimal).spec.ingressClassName, undefined)
})

test('rollout', async (t) => {
    await t.test('is ready once the pod runs the latest spec', () => {
        assert.equal(resources.deploymentReady({ metadata: { generation: 2 }, status: { observedGeneration: 2, updatedReplicas: 1, readyReplicas: 1 } }), true)
    })

    await t.test('is not ready while the controller has not seen the latest spec', () => {
        assert.equal(resources.deploymentReady({ metadata: { generation: 3 }, status: { observedGeneration: 2, updatedReplicas: 1, readyReplicas: 1 } }), false)
    })

    await t.test('is not ready while the pod is not updated or not ready', () => {
        assert.equal(resources.deploymentReady({ metadata: { generation: 2 }, status: { observedGeneration: 2, readyReplicas: 1 } }), false)
        assert.equal(resources.deploymentReady({ metadata: { generation: 2 }, status: { observedGeneration: 2, updatedReplicas: 1 } }), false)
        assert.equal(resources.deploymentReady({ metadata: { generation: 1 } }), false)
    })
})

test('state', async (t) => {
    await t.test('is stopped at zero replicas', () => {
        assert.equal(resources.deploymentState({ spec: { replicas: 0 }, status: {} }), 'stopped')
    })

    await t.test('is running with a ready replica', () => {
        assert.equal(resources.deploymentState({ spec: { replicas: 1 }, status: { readyReplicas: 1 } }), 'running')
    })

    await t.test('is starting while no replica is ready', () => {
        assert.equal(resources.deploymentState({ spec: { replicas: 1 }, status: {} }), 'starting')
    })

    await t.test('is error once the rollout has failed', () => {
        assert.equal(resources.deploymentState({ spec: { replicas: 1 }, status: { conditions: [{ type: 'Progressing', status: 'False' }] } }), 'error')
    })
})

test('ingress sync', async (t) => {
    // A fake networking client holding Ingress objects by name
    function fakeCluster (settings = {}) {
        const ingresses = new Map()
        const calls = { replace: 0 }
        const conflict = () => Object.assign(new Error('exists'), { code: 409 })
        const k8sNetApi = {
            createNamespacedIngress: async ({ body }) => {
                if (ingresses.has(body.metadata.name)) throw conflict()
                ingresses.set(body.metadata.name, structuredClone(body))
            },
            readNamespacedIngress: async ({ name }) => structuredClone(ingresses.get(name)),
            replaceNamespacedIngress: async ({ name, body }) => {
                calls.replace++
                ingresses.set(name, structuredClone(body))
            }
        }
        const deployments = [{ metadata: { labels: { 'flowfuse.com/team': 'TeamHash1' } } }, { metadata: { labels: { 'flowfuse.com/team': 'TeamHash2' } } }]
        const k8sAppApi = { listNamespacedDeployment: async () => ({ items: deployments }) }
        const warnings = []
        const context = {
            k8sNetApi,
            k8sAppApi,
            app: { config: { domain: 'example.com', base_url: 'https://forge.example.com' }, log: { warn: (m) => warnings.push(m), error: () => {} } },
            options: settings
        }
        const api = resources.createApi(() => context)
        return { api, ingresses, calls, context, warnings }
    }

    await t.test('applies a later tlsSecretName to an existing ingress', async () => {
        const { api, ingresses, context } = fakeCluster({ ingressClass: 'traefik' })
        await k8sCreate(context, database)
        assert.equal(ingresses.get('ts-teamhash1').spec.tls, undefined)

        context.options = { ingressClass: 'traefik', tlsSecretName: 'ts-wildcard', ingressAnnotations: { a: 'b' } }
        await api.reconcileTimeseriesIngresses()
        const updated = ingresses.get('ts-teamhash1')
        assert.deepEqual(updated.spec.tls, [{ hosts: ['teamhash1.ts.example.com'], secretName: 'ts-wildcard' }])
        assert.deepEqual(updated.metadata.annotations, { a: 'b' })
    })

    await t.test('leaves an ingress that already matches untouched', async () => {
        const { api, calls, context } = fakeCluster({ tlsSecretName: 'ts-wildcard' })
        await k8sCreate(context, database)
        await api.reconcileTimeseriesIngresses()
        assert.equal(calls.replace, 0)
    })

    await t.test('creates a missing ingress and keeps going when one server fails', async () => {
        const { api, ingresses, context, warnings } = fakeCluster({})
        const create = context.k8sNetApi.createNamespacedIngress
        context.k8sNetApi.createNamespacedIngress = async (args) => {
            if (args.body.metadata.name === 'ts-teamhash1') throw new Error('forbidden')
            return create(args)
        }
        await api.reconcileTimeseriesIngresses()
        assert.ok(ingresses.has('ts-teamhash2'))
        assert.match(warnings[0], /team TeamHash1: forbidden/)
    })

    // The Ingress as createTimeseriesDatabase leaves it, without running a full create
    async function k8sCreate (context, db) {
        const options = resources.resolveOptions(context.options, context.app.config.domain, context.app.config.base_url)
        await context.k8sNetApi.createNamespacedIngress({ namespace: options.namespace, body: resources.ingress(db, options) })
    }
})
