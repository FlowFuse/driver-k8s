const test = require('node:test')
const assert = require('node:assert/strict')

const resources = require('../lib/timeseries.js')

const team = { hashid: 'TeamHash1' }
const database = { meta: { slug: 'abc123def456' }, image: null }
const tier = { cpu: '1', memory: '2Gi', storage: '20Gi' }
const credentials = { username: 't_abc123def456', password: 'http-SECRET-1' }
const options = resources.resolveOptions({
    domain: 'ts.example.com',
    storageClass: 'gp3-questdb',
    ingressClass: 'nginx',
    ingressAnnotations: { 'cert-manager.io/cluster-issuer': 'letsencrypt' },
    tlsSecretName: 'ts-wildcard',
    nodeSelector: { role: 'questdb' },
    tolerations: [{ key: 'questdb', operator: 'Exists', effect: 'NoSchedule' }]
}, { projectNamespace: 'instances', detectedNamespace: 'forge' })

test('resolveOptions', async (t) => {
    await t.test('defaults the namespaces', () => {
        assert.equal(options.namespace, 'flowfuse-timeseries')
        assert.equal(options.instanceNamespace, 'instances')
        assert.equal(options.forgeNamespace, 'forge')
        assert.equal(options.ingressNamespace, 'ingress-nginx')
    })

    await t.test('prefers explicit settings', () => {
        const resolved = resources.resolveOptions({
            domain: 'd',
            namespace: 'ts',
            instanceNamespace: 'i',
            forgeNamespace: 'f',
            ingressNamespace: 'ing'
        }, { projectNamespace: 'instances', detectedNamespace: 'forge' })
        assert.deepEqual([resolved.namespace, resolved.instanceNamespace, resolved.forgeNamespace, resolved.ingressNamespace], ['ts', 'i', 'f', 'ing'])
    })

    await t.test('requires a domain', () => {
        assert.throws(() => resources.resolveOptions({}, {}), /domain is required/)
    })

    await t.test('refuses the forge or instance namespace', () => {
        assert.throws(() => resources.resolveOptions({ domain: 'd', namespace: 'forge' }, { detectedNamespace: 'forge' }), /must not be/)
        assert.throws(() => resources.resolveOptions({ domain: 'd', namespace: 'instances' }, { projectNamespace: 'instances', detectedNamespace: 'forge' }), /must not be/)
    })
})

test('names every object after the slug in the time-series namespace', () => {
    for (const object of [
        resources.secret(team, database, options, credentials),
        resources.persistentVolumeClaim(team, database, options, tier),
        resources.deployment(team, database, options, tier),
        resources.service(team, database, options),
        resources.ingress(team, database, options),
        resources.networkPolicy(team, database, options)
    ]) {
        assert.equal(object.metadata.name, 'ts-abc123def456')
        assert.equal(object.metadata.namespace, 'flowfuse-timeseries')
        assert.equal(object.metadata.labels['flowfuse.com/component'], 'timeseries')
        assert.equal(object.metadata.labels['flowfuse.com/team'], 'TeamHash1')
        assert.equal(object.metadata.labels['flowfuse.com/timeseries'], 'abc123def456')
    }
})

test('keeps credentials in the Secret and out of the pod spec', () => {
    const deployment = resources.deployment(team, database, options, tier)
    assert.ok(!JSON.stringify(deployment).includes('SECRET'))
    const env = deployment.spec.template.spec.containers[0].env
    assert.deepEqual(env.find(e => e.name === 'QDB_HTTP_PASSWORD'), { name: 'QDB_HTTP_PASSWORD', valueFrom: { secretKeyRef: { name: 'ts-abc123def456', key: 'http-password' } } })
    assert.deepEqual(env.find(e => e.name === 'QDB_HTTP_USER'), { name: 'QDB_HTTP_USER', valueFrom: { secretKeyRef: { name: 'ts-abc123def456', key: 'http-user' } } })
    assert.deepEqual(resources.secret(team, database, options, credentials).stringData, { 'http-user': 't_abc123def456', 'http-password': 'http-SECRET-1' })
})

test('runs one non-root pod with a Recreate strategy, guaranteed resources and the node placement', () => {
    const deployment = resources.deployment(team, database, options, tier)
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
    const container = resources.deployment(team, database, options, tier).spec.template.spec.containers[0]
    assert.deepEqual(container.env.filter(e => e.value !== undefined && /ENABLED$/.test(e.name) && /PG|LINE_TCP/.test(e.name)), [
        { name: 'QDB_PG_ENABLED', value: 'false' },
        { name: 'QDB_LINE_TCP_ENABLED', value: 'false' }
    ])
    assert.deepEqual(container.ports.map(p => p.containerPort), [9000, 9003])
    assert.ok(!JSON.stringify(container).includes('8812'))
})

test('uses the requested image, then the database image, then the default', () => {
    const image = (db, requested) => resources.deployment(team, db, options, tier, requested).spec.template.spec.containers[0].image
    assert.equal(image(database), 'questdb/questdb:10.2.0')
    assert.equal(image({ ...database, image: 'q:1' }), 'q:1')
    assert.equal(image({ ...database, image: 'q:1' }, 'q:2'), 'q:2')
})

test('requests the tier storage from the configured StorageClass', () => {
    const pvc = resources.persistentVolumeClaim(team, database, options, tier)
    assert.deepEqual(pvc.spec, { accessModes: ['ReadWriteOnce'], resources: { requests: { storage: '20Gi' } }, storageClassName: 'gp3-questdb' })
})

test('routes only /ping, /write/v4 and /read/v1 through the ingress', () => {
    const ingress = resources.ingress(team, database, options)
    const rule = ingress.spec.rules[0]
    assert.equal(rule.host, 'abc123def456.ts.example.com')
    assert.deepEqual(rule.http.paths.map(p => p.path), ['/ping', '/write/v4', '/read/v1'])
    assert.ok(rule.http.paths.every(p => p.pathType === 'Exact'))
    assert.ok(rule.http.paths.every(p => p.backend.service.port.number === 9000))
    assert.equal(ingress.spec.ingressClassName, 'nginx')
    assert.deepEqual(ingress.spec.tls, [{ hosts: ['abc123def456.ts.example.com'], secretName: 'ts-wildcard' }])
})

test('gives the ingress long WebSocket timeouts that configured annotations can override', () => {
    assert.deepEqual(resources.ingress(team, database, options).metadata.annotations, {
        'nginx.ingress.kubernetes.io/proxy-read-timeout': '3600',
        'nginx.ingress.kubernetes.io/proxy-send-timeout': '3600',
        'cert-manager.io/cluster-issuer': 'letsencrypt'
    })
    const overridden = resources.ingress(team, database, { ...options, ingressAnnotations: { 'nginx.ingress.kubernetes.io/proxy-read-timeout': '600' } })
    assert.equal(overridden.metadata.annotations['nginx.ingress.kubernetes.io/proxy-read-timeout'], '600')
})

test('exposes HTTP inside the cluster only', () => {
    const service = resources.service(team, database, options)
    assert.equal(service.spec.type, 'ClusterIP')
    assert.deepEqual(service.spec.ports.map(p => p.port), [9000])
})

test('admits only the instance, forge and ingress namespaces', () => {
    const policy = resources.networkPolicy(team, database, options)
    assert.deepEqual(policy.spec.podSelector, { matchLabels: { 'flowfuse.com/timeseries': 'abc123def456' } })
    assert.deepEqual(policy.spec.policyTypes, ['Ingress'])
    assert.equal(policy.spec.ingress.length, 1)
    const allowed = policy.spec.ingress[0]._from.map(f => f.namespaceSelector.matchLabels['kubernetes.io/metadata.name'])
    assert.deepEqual(allowed, ['instances', 'forge', 'ingress-nginx'])
    assert.deepEqual(policy.spec.ingress[0].ports, [{ protocol: 'TCP', port: 9000 }])
})

test('keeps the namespace selectors when the client serializes the policy', async () => {
    const { ObjectSerializer } = await import('@kubernetes/client-node/dist/gen/models/ObjectSerializer.js')
    const policy = resources.networkPolicy(team, database, options)
    const sent = ObjectSerializer.serialize(policy, 'V1NetworkPolicy')
    assert.equal(sent.spec.ingress[0].from.length, 3)
})

test('falls back to the default namespace for the forge when it cannot be detected', () => {
    const resolved = resources.resolveOptions({ domain: 'd' }, { projectNamespace: 'flowforge' })
    assert.equal(resolved.forgeNamespace, 'default')
})

test('lists a namespace once when roles share it', () => {
    const shared = resources.resolveOptions({ domain: 'd', ingressNamespace: 'forge' }, { projectNamespace: 'forge', detectedNamespace: 'forge' })
    const policy = resources.networkPolicy(team, database, shared)
    assert.equal(policy.spec.ingress[0]._from.length, 1)
})

test('addresses the service with its namespace for instances in other namespaces', () => {
    assert.deepEqual(resources.endpoints(database, options), {
        internal: { host: 'ts-abc123def456.flowfuse-timeseries.svc', port: 9000 },
        external: { protocol: 'wss', host: 'abc123def456.ts.example.com', port: 443 }
    })
})

test('omits optional settings that are not configured', () => {
    const minimal = resources.resolveOptions({ domain: 'ts.example.com' }, { detectedNamespace: 'forge' })
    assert.equal(resources.persistentVolumeClaim(team, database, minimal, tier).spec.storageClassName, undefined)
    assert.equal(resources.deployment(team, database, minimal, tier).spec.template.spec.nodeSelector, undefined)
    assert.equal(resources.ingress(team, database, minimal).spec.tls, undefined)
    assert.equal(resources.ingress(team, database, minimal).spec.ingressClassName, undefined)
})

test('compares storage sizes across units', () => {
    assert.ok(resources.parseQuantity('100Gi') > resources.parseQuantity('20Gi'))
    assert.equal(resources.parseQuantity('1Ti'), 1024 ** 4)
    assert.equal(resources.parseQuantity('5G'), 5e9)
    assert.ok(Number.isNaN(resources.parseQuantity('lots')))
})

test('snapshots', async (t) => {
    await t.test('snapshot the server volume, labelled for the team and server', () => {
        const snapshot = resources.volumeSnapshot(team, database, options, 'ts-abc123def456-20261118030000')
        assert.equal(snapshot.apiVersion, 'snapshot.storage.k8s.io/v1')
        assert.equal(snapshot.kind, 'VolumeSnapshot')
        assert.equal(snapshot.metadata.namespace, 'flowfuse-timeseries')
        assert.deepEqual(snapshot.metadata.labels, { 'flowfuse.com/component': 'timeseries', 'flowfuse.com/team': 'TeamHash1', 'flowfuse.com/timeseries': 'abc123def456' })
        assert.deepEqual(snapshot.spec, { source: { persistentVolumeClaimName: 'ts-abc123def456' } })
    })

    await t.test('name the VolumeSnapshotClass only when one is configured', () => {
        const snapshot = resources.volumeSnapshot(team, database, { ...options, snapshotClass: 'ebs-snapshots' }, 'name')
        assert.equal(snapshot.spec.volumeSnapshotClassName, 'ebs-snapshots')
    })

    await t.test('are named after the server and the UTC time', () => {
        assert.equal(resources.snapshotName(database, new Date('2026-11-18T03:04:05.678Z')), 'ts-abc123def456-20261118030405')
    })

    await t.test('are selected per server', () => {
        assert.equal(resources.snapshotSelector(database), 'flowfuse.com/component=timeseries,flowfuse.com/timeseries=abc123def456')
    })

    await t.test('count as taken once they have a creation time or are ready', () => {
        assert.equal(resources.snapshotTaken({}), false)
        assert.equal(resources.snapshotTaken({ status: {} }), false)
        assert.equal(resources.snapshotTaken({ status: { creationTime: '2026-11-18T03:00:00Z' } }), true)
        assert.equal(resources.snapshotTaken({ status: { readyToUse: true } }), true)
    })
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

test('takes the Status message out of a Kubernetes API error', () => {
    const err = new Error('HTTP-Code: 403 Message: Unknown API Status Code! Body: ... Headers: ...')
    err.body = JSON.stringify({ kind: 'Status', message: 'only dynamically provisioned pvc can be resized' })
    assert.equal(resources.apiErrorMessage(err), 'only dynamically provisioned pvc can be resized')
    assert.equal(resources.apiErrorMessage(new Error('plain')), 'plain')
    const unparsable = new Error('raw')
    unparsable.body = 'not json'
    assert.equal(resources.apiErrorMessage(unparsable), 'raw')
})
