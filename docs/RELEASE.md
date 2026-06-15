# Minerva — Container Release & Deployment

How to cut a container release and deploy it to **AWS Fargate** or **EKS / Kubernetes**.

Minerva ships as a single container: one Hono process serving the static site **and** the API on
one origin. It runs in **fixture-replay mode** (no Dynatrace/Gemini credentials needed); the live
agent stays a local capability. See [`../DEPLOY.md`](../DEPLOY.md) for the Vercel deploy and the
fixture-vs-live distinction.

## At a glance

| | |
|---|---|
| Image | `ghcr.io/llamojha/minerva-dt` |
| Listens on | `:8787` (override with `PORT`) |
| Base path | `/minerva` (override with `MINERVA_BASE_PATH`; `""` = root) |
| Health check | `GET ${MINERVA_BASE_PATH}/api/health` → `{"ok":true}` |
| Architecture | `linux/amd64` (Fargate default) |
| Runtime user | non-root (`node`) |

### Runtime configuration (env vars)

| Var | Default | Purpose |
|-----|---------|---------|
| `PORT` | `8787` | Listen port. |
| `MINERVA_BASE_PATH` | `/minerva` | Path prefix the app is mounted under. AWS ALB path rules forward the full path (they do **not** strip the prefix), so the app owns it. Set `""` to serve at root. |
| `MINERVA_REPLAY_SPEED` | `1` | Scales the SSE replay cadence (e.g. `3` = faster). |
| `NODE_ENV` | `production` | Set in the image. |

`DT_*` / `GEMINI_API_KEY` are **not required** for the fixture-backed deploy.

---

## 1. Cut a release (build & publish the image)

### Automated (CI — preferred)

[`.github/workflows/docker-publish.yml`](../.github/workflows/docker-publish.yml) builds and pushes
to GHCR on:

- push to `main` or `release`
- a `v*` tag (e.g. `v1.2.3`)
- manual run (Actions tab → **Build & publish container** → *Run workflow*)

**To release a versioned image, push a tag:**

```bash
git tag v1.2.3
git push origin v1.2.3
```

Tags produced: branch name, short SHA (`sha-abc1234`), the semver (`1.2.3`), and `latest` (only on
`main`). Pin deployments to an **immutable** tag — the semver or the `sha-` tag — not `latest`.

> **First publish is private.** GHCR creates the package as private. Either make it public
> (GitHub → repo → Packages → `minerva-dt` → Package settings → *Change visibility*), or give the
> cluster registry pull credentials (see the deploy sections below).

### Manual (local fallback)

```bash
# amd64 for Fargate/EKS, even from an Apple Silicon Mac
docker build --platform linux/amd64 -t ghcr.io/llamojha/minerva-dt:v1.2.3 .

echo "$GITHUB_PAT" | docker login ghcr.io -u llamojha --password-stdin   # PAT needs write:packages
docker push ghcr.io/llamojha/minerva-dt:v1.2.3
```

### Verify the image before shipping

```bash
docker run --rm -p 8787:8787 ghcr.io/llamojha/minerva-dt:v1.2.3
curl -s localhost:8787/minerva/api/health     # → {"ok":true}
```

---

## 2. Deploy to AWS Fargate

Fargate pulls from GHCR, runs the task behind an ALB that routes `/minerva/*` to it.

### Registry access

- **Public image:** no extra config.
- **Private image:** store a GHCR token and reference it from the task definition.

```bash
aws secretsmanager create-secret \
  --name ghcr-pull \
  --secret-string '{"username":"llamojha","password":"<GHCR_PAT_with_read:packages>"}'
```

### Task definition (`minerva-task.json`)

```json
{
  "family": "minerva",
  "requiresCompatibilities": ["FARGATE"],
  "networkMode": "awsvpc",
  "cpu": "512",
  "memory": "1024",
  "runtimePlatform": { "cpuArchitecture": "X86_64", "operatingSystemFamily": "LINUX" },
  "executionRoleArn": "arn:aws:iam::<acct>:role/ecsTaskExecutionRole",
  "containerDefinitions": [
    {
      "name": "minerva",
      "image": "ghcr.io/llamojha/minerva-dt:v1.2.3",
      "essential": true,
      "portMappings": [{ "containerPort": 8787, "protocol": "tcp" }],
      "environment": [
        { "name": "MINERVA_BASE_PATH", "value": "/minerva" },
        { "name": "PORT", "value": "8787" }
      ],
      "healthCheck": {
        "command": ["CMD-SHELL", "wget -qO- http://127.0.0.1:8787/minerva/api/health || exit 1"],
        "interval": 30, "timeout": 5, "retries": 3, "startPeriod": 15
      },
      "repositoryCredentials": {
        "credentialsParameter": "arn:aws:secretsmanager:<region>:<acct>:secret:ghcr-pull"
      },
      "logConfiguration": {
        "logDriver": "awslogs",
        "options": {
          "awslogs-group": "/ecs/minerva",
          "awslogs-region": "<region>",
          "awslogs-stream-prefix": "minerva"
        }
      }
    }
  ]
}
```

> Drop `repositoryCredentials` if the image is public. The `executionRole` needs
> `secretsmanager:GetSecretValue` on the `ghcr-pull` secret when it is present.

### Register, then run as a service

```bash
aws ecs register-task-definition --cli-input-json file://minerva-task.json

aws ecs create-service \
  --cluster <cluster> \
  --service-name minerva \
  --task-definition minerva \
  --desired-count 2 \
  --launch-type FARGATE \
  --network-configuration 'awsvpcConfiguration={subnets=[subnet-...],securityGroups=[sg-...],assignPublicIp=DISABLED}' \
  --load-balancers 'targetGroupArn=arn:aws:elasticloadbalancing:...:targetgroup/minerva/...,containerName=minerva,containerPort=8787'
```

### Shared ALB wiring

On the **shared** ALB, add a listener rule that forwards `/minerva*` to the Minerva target group:

```bash
aws elbv2 create-rule \
  --listener-arn <shared-listener-arn> \
  --priority 50 \
  --conditions 'Field=path-pattern,Values=/minerva*' \
  --actions 'Type=forward,TargetGroupArn=<minerva-tg-arn>'
```

Target group health check → **path `/minerva/api/health`**, port `traffic-port`, expected `200`.

The ALB forwards the full `/minerva/...` path (it does not strip the prefix), which is exactly why
`MINERVA_BASE_PATH=/minerva` must match the rule. If your shared ALB *does* strip the prefix (some
setups front it with something that rewrites), set `MINERVA_BASE_PATH=""` instead.

### Roll out a new version

```bash
# register the new task def revision (new image tag), then:
aws ecs update-service --cluster <cluster> --service minerva --task-definition minerva --force-new-deployment
```

Fargate does a rolling replace; the ALB health check gates traffic to healthy tasks. To roll back,
`update-service` to the previous task-definition revision.

---

## 3. Deploy to EKS / Kubernetes

### Registry access (private image)

```bash
kubectl create secret docker-registry ghcr-pull \
  --docker-server=ghcr.io \
  --docker-username=llamojha \
  --docker-password=<GHCR_PAT_with_read:packages> \
  -n minerva
```

Reference it via `imagePullSecrets` (shown below). Omit for a public image.

### Manifests (`k8s/minerva.yaml`)

```yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: minerva
  namespace: minerva
spec:
  replicas: 2
  selector:
    matchLabels: { app: minerva }
  template:
    metadata:
      labels: { app: minerva }
    spec:
      imagePullSecrets:
        - name: ghcr-pull          # drop if the image is public
      containers:
        - name: minerva
          image: ghcr.io/llamojha/minerva-dt:v1.2.3
          ports:
            - containerPort: 8787
          env:
            - name: MINERVA_BASE_PATH
              value: "/minerva"
            - name: PORT
              value: "8787"
          readinessProbe:
            httpGet: { path: /minerva/api/health, port: 8787 }
            initialDelaySeconds: 5
            periodSeconds: 10
          livenessProbe:
            httpGet: { path: /minerva/api/health, port: 8787 }
            initialDelaySeconds: 15
            periodSeconds: 20
          resources:
            requests: { cpu: "250m", memory: "256Mi" }
            limits:   { cpu: "500m", memory: "512Mi" }
          securityContext:
            runAsNonRoot: true
            allowPrivilegeEscalation: false
---
apiVersion: v1
kind: Service
metadata:
  name: minerva
  namespace: minerva
spec:
  selector: { app: minerva }
  ports:
    - port: 80
      targetPort: 8787
---
# AWS Load Balancer Controller (ALB Ingress). For nginx-ingress, swap annotations accordingly.
apiVersion: networking.k8s.io/v1
kind: Ingress
metadata:
  name: minerva
  namespace: minerva
  annotations:
    kubernetes.io/ingress.class: alb
    alb.ingress.kubernetes.io/scheme: internet-facing
    alb.ingress.kubernetes.io/target-type: ip
    alb.ingress.kubernetes.io/healthcheck-path: /minerva/api/health
    # Reuse the shared ALB by sharing a group name across ingresses:
    alb.ingress.kubernetes.io/group.name: shared
spec:
  rules:
    - http:
        paths:
          - path: /minerva
            pathType: Prefix
            backend:
              service:
                name: minerva
                port: { number: 80 }
```

```bash
kubectl create namespace minerva
kubectl apply -f k8s/minerva.yaml
kubectl rollout status deployment/minerva -n minerva
```

> The ALB forwards the full `/minerva` path, so `MINERVA_BASE_PATH=/minerva` matches the Ingress
> rule. If you front Minerva with an nginx Ingress that **rewrites** the prefix to `/`
> (`nginx.ingress.kubernetes.io/rewrite-target: /`), set `MINERVA_BASE_PATH=""` instead.

### Roll out a new version

```bash
kubectl set image deployment/minerva minerva=ghcr.io/llamojha/minerva-dt:v1.2.4 -n minerva
kubectl rollout status deployment/minerva -n minerva
# roll back if needed:
kubectl rollout undo deployment/minerva -n minerva
```

---

## Smoke test (any environment)

After traffic is live, confirm the full flow through the load balancer:

```bash
BASE=https://<host>/minerva

curl -s $BASE/api/health                      # {"ok":true}
curl -s -o /dev/null -w "%{http_code}\n" $BASE/   # 200 — app shell

# objective → SSE stream
RID=$(curl -s -X POST $BASE/api/objectives \
  -H 'content-type: application/json' \
  -d '{"kind":"improve-performance","statement":"Improve checkout performance"}' \
  | sed -n 's/.*"runId":"\([^"]*\)".*/\1/p')
curl -N "$BASE/api/objectives/$RID/events"    # streams investigation → ranked board
```
