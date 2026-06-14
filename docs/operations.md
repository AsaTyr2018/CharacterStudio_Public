# Operations

## Kubernetes Health Checks

```bash
kubectl -n character-studio get deploy,pods,svc,ingress,pvc
kubectl -n character-studio logs deploy/character-studio-web --tail=100
kubectl -n character-studio logs deploy/character-studio-worker --tail=100
```

## Rollout

1. Build and push image.
2. Update image tag in `deploy/kubernetes/kustomization.yaml`.
3. Apply:

```bash
kubectl apply -k deploy/kubernetes
kubectl -n character-studio rollout status deploy/character-studio-web
kubectl -n character-studio rollout status deploy/character-studio-worker
```

## Backup Targets

Back up these stores:

- Postgres database.
- S3 bucket/prefix.
- `/app/data` PVC if S3 is disabled or for non-S3 local metadata.
- LoRA metadata and uploaded LoRA files if not fully synced to ComfyUI hosts.

## Restore Notes

A clean restore requires:

- Same or newer application image.
- Postgres restore.
- S3 bucket restore or same bucket mounted/reachable.
- Redis can usually start empty; active/running jobs may need manual cleanup.
- ComfyUI hosts with matching model/checkpoint/LoRA filenames.
