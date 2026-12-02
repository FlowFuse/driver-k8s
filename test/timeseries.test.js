const test = require('node:test')
const assert = require('node:assert/strict')

const resources = require('../lib/timeseries.js')

const database = { Team: { hashid: 'TeamHash1' }, image: null }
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

test('uses the requested image, then the database image, then the default', () => {
    const image = (db, requested) => resources.deployment(db, options, size, requested).spec.template.spec.containers[0].image
    assert.equal(image(database), 'questdb/questdb:10.2.0')
    assert.equal(image({ ...database, image: 'q:1' }), 'q:1')
    assert.equal(image({ ...database, image: 'q:1' }, 'q:2'), 'q:2')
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

test('omits optional settings that are not configured', () => {
    const minimal = resources.resolveOptions({}, 'example.com')
    assert.equal(resources.persistentVolumeClaim(database, minimal, size).spec.storageClassName, undefined)
    assert.equal(resources.deployment(database, minimal, size).spec.template.spec.nodeSelector, undefined)
    assert.equal(resources.ingress(database, minimal).spec.tls, undefined)
    assert.equal(resources.ingress(database, minimal).spec.ingressClassName, undefined)
})

test('snapshots', async (t) => {
    await t.test('snapshot the server volume, labelled for the team and server', () => {
        const snapshot = resources.volumeSnapshot(database, options, 'ts-teamhash1-20261118030000')
        assert.equal(snapshot.apiVersion, 'snapshot.storage.k8s.io/v1')
        assert.equal(snapshot.kind, 'VolumeSnapshot')
        assert.equal(snapshot.metadata.namespace, 'flowfuse-timeseries')
        assert.deepEqual(snapshot.metadata.labels, { 'flowfuse.com/component': 'timeseries', 'flowfuse.com/team': 'TeamHash1', 'flowfuse.com/timeseries': 'teamhash1' })
        assert.deepEqual(snapshot.spec, { source: { persistentVolumeClaimName: 'ts-teamhash1' } })
    })

    await t.test('name the VolumeSnapshotClass only when one is configured', () => {
        const snapshot = resources.volumeSnapshot(database, { ...options, snapshotClass: 'ebs-snapshots' }, 'name')
        assert.equal(snapshot.spec.volumeSnapshotClassName, 'ebs-snapshots')
    })

    await t.test('are named after the server and the UTC time', () => {
        assert.equal(resources.snapshotName(database, new Date('2026-11-18T03:04:05.678Z')), 'ts-teamhash1-20261118030405')
    })

    await t.test('are selected per server', () => {
        assert.equal(resources.snapshotSelector(database), 'flowfuse.com/component=timeseries,flowfuse.com/timeseries=teamhash1')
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
