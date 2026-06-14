#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
KUBE_DIR="$ROOT_DIR/deploy/kubernetes"

if [[ ! -f "$KUBE_DIR/secret.yaml" ]]; then
  echo "Missing $KUBE_DIR/secret.yaml" >&2
  echo "Copy secret.template.yaml to secret.yaml and fill all secret values first." >&2
  exit 1
fi

kubectl apply -k "$KUBE_DIR"
kubectl -n character-studio rollout status deploy/character-studio-postgres --timeout=180s
kubectl -n character-studio rollout status deploy/character-studio-redis --timeout=180s
kubectl -n character-studio rollout status deploy/character-studio-web --timeout=180s
kubectl -n character-studio rollout status deploy/character-studio-worker --timeout=180s
kubectl -n character-studio get pods -o wide
