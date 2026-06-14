# Character Studio

Character Studio is a queue-backed web application for ComfyUI-oriented image, video, canvas, LoRA, case and artifact workflows.

This repository is prepared as a deployable source package. It contains the application code, Docker deployment files, Kubernetes templates, and operational setup notes. It intentionally does **not** contain production secrets, model files, ComfyUI installations, S3 data, Postgres dumps, Redis state, or private SSH keys.

## Repository Layout

```text
app/                    Node.js application
app/Dockerfile          Production container build
deploy/docker/          Docker Compose deployment
deploy/kubernetes/      Kubernetes manifests and kustomize setup
deploy/comfy-models/    ComfyUI model bootstrap manifest and instructions
docs/                   Operations and setup documentation
scripts/                Build/deploy helper scripts
.env.example            Local Docker environment template
```

## Runtime Architecture

- `character-studio-web`: HTTP UI/API process, normally 2 replicas in Kubernetes.
- `character-studio-worker`: queue/worker/internal API process, normally 1 replica.
- `Postgres`: durable job/user/case/config metadata.
- `Redis`: queue coordination, locks, worker tasks and fast shared state.
- `S3`: optional but recommended artifact storage for generated results, zips, cases and previews.
- `ComfyUI`: external GPU backend. Character Studio orchestrates jobs but does not ship ComfyUI or model weights.

## Required External Services

For production you need:

- A reachable ComfyUI backend with the expected checkpoints and custom nodes.
- Postgres 16 or compatible.
- Redis 7 or compatible.
- S3-compatible object storage if `MDSO_S3_ENABLED=true`.
- Optional SSH access from worker to ComfyUI hosts for LoRA sync/postprocessing.
- TLS/Ingress or reverse proxy for public access.

## Docker Quick Start

```bash
cp .env.example .env
# edit .env: set admin password, internal token, ComfyUI host and storage settings
./scripts/build-image.sh character-studio:local
docker compose -f deploy/docker/docker-compose.yml --env-file .env up -d
```

Open `http://localhost:3000`.

## Kubernetes Quick Start

```bash
cp deploy/kubernetes/secret.template.yaml deploy/kubernetes/secret.yaml
# edit secret.yaml and configmap.yaml
kubectl apply -k deploy/kubernetes
kubectl -n character-studio get pods -o wide
```

For a scripted rollout:

```bash
./scripts/deploy-kubernetes.sh
```

Before using `ingress.example.yaml`, copy it to `ingress.yaml`, set the host/TLS issuer, and add it to `deploy/kubernetes/kustomization.yaml`.

## ComfyUI Model Bootstrap

The repository includes a dependency-free bootstrap helper for provisioning model files on ComfyUI hosts:

```bash
cp deploy/comfy-models/models.example.json deploy/comfy-models/models.local.json
# edit models.local.json with licensed URLs or Hugging Face repo/filename sources
./scripts/bootstrap-comfy-models.py \
  --manifest deploy/comfy-models/models.local.json \
  --comfy-root /opt/comfyui/ComfyUI
```

See `deploy/comfy-models/README.md` for token handling, workload filters, checksums, and target-path details.

## Image Build

Default image placeholder in Kubernetes is:

```text
ghcr.io/OWNER/character-studio:latest
```

Replace it via `deploy/kubernetes/kustomization.yaml` or with:

```bash
kubectl -n character-studio set image deploy/character-studio-web web=ghcr.io/YOUR_ORG/character-studio:TAG
kubectl -n character-studio set image deploy/character-studio-worker worker=ghcr.io/YOUR_ORG/character-studio:TAG
```

## Secrets Policy

Do not commit real values for:

- `MDSO_BOOTSTRAP_ADMIN_PASSWORD`
- `MDSO_INTERNAL_API_TOKEN`
- Postgres passwords
- S3 access keys
- Report API credentials
- SSH private keys and known-hosts files if they expose private infrastructure

Use Kubernetes Secrets, Docker `.env`, or your external secret manager.

## Compatibility Note

Some environment variables keep their historical `MDSO_*` names for application compatibility. The product-facing name is Character Studio.
