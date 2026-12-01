# FlowForge Docker Container Driver

FlowForge driver to create projects as docker containers

## Configuration

In the `flowforge.yml` file

```yaml
...
driver:
  type: kubernetes
  options:
    registry: containers.flowforge.com
    projectSelector:
      role: projects
    projectNamespace: flowforge
    projectLabels:
      environment: production
      team: alpha
    cloudProvider: aws
    privateCA: ff-ca-certs
    certManagerIssuer: lets-encrypt
    k8sDelay: 1000
    k8sRetries: 10
    logPassthrough: true
    customHostname:
      enabled: true
      cnameTarget: custom-loadbalancer.example.com
      certManagerIssuer: lets-encrypt
      ingressClass: custom-nginx
    storage:
      enabled: true
      storageClass: nfs-storage
      accessMode: ReadWriteMany
      size: 5Gi
    podSecurityContext:
      runAsUser: 1000
      runAsGroup: 1000
      fsGroup: 1000
```

- `registry` is the Docker Registry to load Stack Containers from
- `projectNamespace` the namespace Project pods should run in
- `projectSelector` a list of labels that should be used to select which nodes Project Pods
should run on
- `projectLabels` a list of custom labels that should be applied to all resources created for Projects (Pods, Services, Ingresses, PVCs)
- `projectProbes` optional configuration for liveness, readiness and startup probes for project containers
- `projectProbes.livenessProbe` custom liveness probe configuration (default not set)
- `projectProbes.readinessProbe` custom readiness probe configuration (default not set)
- `projectProbes.startupProbe` custom startup probe configuration (default not set)
- `cloudProvider` normally not set, but can be `aws` This triggers the adding of
AWS EKS specific annotation for ALB Ingress. or `openshift` to allow running on OpenShift (Enterprise license only)
- `privateCA` name of ConfigMap holding PEM CA Cert Bundle (file name `certs.pem`) Optional
- `certManagerIssuer` name of the ClusterIssuer to use to create HTTPS certs for instances (default not set)
- `k8sRetries` how many times to retry actions against the K8s API
- `k8sDelay` how long to wait (in ms) between retries to the K8s API
- `logPassthrough` Have Node-RED logs printed in JSON format to container stdout (default false)
- `customHostname` Settings linked to allowing instances to have a second hostname
- `customHostname.enabled` (default false)
- `customHostname.cnameTarget` The hostname users should configure their DNS entries to point at. Required. (default not set)
- `customHostname.certManagerIssuer` Name of the Cluster issuer to use to create HTTPS certs for the custom hostname (default not set)
- `customHostname.ingressClass` Name of the IngressClass to use to expose the custom hostname (default not set)
- `storage.enabled` Mounts a persistent volume on `/data/storage` (default false)
- `storage.storageClass` Name of StorageClass to use to allocate the volume (default not set)
- `storage.storageClassEFSTag` Used instead of `storage.storageClass` when needing to shard across multiple EFS file systems (default not set)
- `storage.accessMode` PersistentVolumeClaim access mode. Allowed values: `ReadWriteOnce`, `ReadWriteMany`, `ReadWriteOncePod` (default `ReadWriteMany`). Important note: selecting different access mode affects the High Availability capabilities of Hosted Instances (projects). Change this parameter with caution and refer to Kubernetes documentation for details on access modes and their implications.
- `storage.size` Size of the volume to request (default not set)
- `podSecurityContext` Settings linked to the [security context of the pod](https://kubernetes.io/docs/tasks/configure-pod-container/security-context/)
- `containerSecurityContext` Settings linked to the [security context of the container](https://kubernetes.io/docs/tasks/configure-pod-container/security-context/)
- `service.type` Type of service to create for the editor (allowed `ClusterIP` or `NodePort`, default `ClusterIP`)
- `schedulerName` name of the custom Kubernetes scheduler to use for Project Pods and MQTT agent Pods (default not set, uses default Kubernetes scheduler)

### Time-series databases

The driver can run one QuestDB server per team for the FlowFuse time-series feature.
Each server gets a Secret, PersistentVolumeClaim, Deployment, Service, NetworkPolicy and Ingress named `ts-<slug>`, in a namespace of its own that is never the forge or instance namespace.
The Ingress exposes exactly `/ping`, `/write/v4` and `/read/v1`, with long WebSocket timeouts.
The NetworkPolicy admits only the instance namespace, the forge namespace and the ingress controller namespace.
PGWire and TCP ILP are disabled on the servers.

These settings go under `driver.options.timeseries`:

- `domain` required, servers are exposed on `<slug>.<domain>`
- `namespace` the namespace the servers run in, it must already exist (default `flowfuse-timeseries`)
- `storageClass` StorageClass for the data volumes (default not set, uses the cluster default)
- `snapshotClass` VolumeSnapshotClass used by backups (default not set, uses the cluster default)
- `ingressClass` IngressClass for the servers (default not set)
- `ingressAnnotations` extra Ingress annotations, these override the default `nginx.ingress.kubernetes.io/proxy-read-timeout` and `proxy-send-timeout` of 3600 seconds
- `tlsSecretName` TLS Secret for the Ingress, it must exist in the time-series namespace (default not set)
- `nodeSelector` node selector for the server pods (default not set)
- `tolerations` tolerations for the server pods (default not set)
- `instanceNamespace` namespace hosted instances run in, allowed by the NetworkPolicy (default `projectNamespace`)
- `forgeNamespace` namespace FlowFuse runs in, allowed by the NetworkPolicy so it can ping servers and run backups (default the namespace of the pod's service account, or `default` when it can't be read)
- `ingressNamespace` namespace of the ingress controller, allowed by the NetworkPolicy (default `ingress-nginx`)
- `readyTimeout` how long to wait for a server to answer `/ping`, in ms (default 300000)
- `snapshotTimeout` how long to wait for a VolumeSnapshot to be taken, in ms (default 300000)

The FlowFuse service account needs these permissions in the time-series namespace:

| apiGroups | resources | verbs |
|---|---|---|
| `""` | `secrets`, `persistentvolumeclaims`, `services` | `create`, `get`, `update`, `delete` |
| `apps` | `deployments` | `create`, `get`, `list`, `update`, `delete` |
| `networking.k8s.io` | `ingresses`, `networkpolicies` | `create`, `get`, `delete` |
| `snapshot.storage.k8s.io` | `volumesnapshots` | `create`, `get`, `list`, `delete` |

Expects to pick up K8s credentials from the environment

### Configuration via environment variables

Next variables are read from flowforge process environment in runtime:

* `INGRESS_CLASS_NAME` - `Ingress` class name for editor instances
* `INGRESS_ANNOTATIONS` - `Ingress` annotations for editor instances as JSON-encoded object
* `DEPLOYMENT_TOLERATIONS` - Editor `Deployment` tolerations as JSON-encoded object
* `EDITOR_SERVICE_ACCOUNT` - Editor service account. 
