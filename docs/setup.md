# Setup Guide

## 1. Prepare ComfyUI

Install and test ComfyUI separately. Character Studio expects a reachable HTTP API and model files already placed on the ComfyUI host.

Minimum expected model classes depend on enabled workflows:

- Qwen image edit/generation checkpoint for I2I/T2I/Canvas.
- I2V model/profile for video workflows.
- Hunyuan3D or configured 3D model for I23D/T23D.
- ACE Step or configured audio checkpoint for audio generation.
- LoRAs in the configured ComfyUI LoRA directory.

The repository includes a manifest-driven bootstrap helper:

```bash
cp deploy/comfy-models/models.example.json deploy/comfy-models/models.local.json
# Fill source.url or source.repo/source.filename for licensed model sources.
./scripts/bootstrap-comfy-models.py \
  --manifest deploy/comfy-models/models.local.json \
  --comfy-root /opt/comfyui/ComfyUI
```

Use `--dry-run` before the first download. Use `--workload i2i`, `--workload i2v`, `--workload audio`, or `--required-only` to provision a subset. Keep `models.local.json` and token files out of Git.

## 2. Configure Character Studio

Core values:

- `MDSO_DATABASE_URL`
- `MDSO_REDIS_URL`
- `MDSO_INTERNAL_API_TOKEN`
- `MDSO_BOOTSTRAP_ADMIN_*`
- `COMFYUI_HOST`

For production, enable S3:

- `MDSO_S3_ENABLED=true`
- `MDSO_S3_ENDPOINT`
- `MDSO_S3_BUCKET`
- `MDSO_S3_ACCESS_KEY_ID`
- `MDSO_S3_SECRET_ACCESS_KEY`

## 3. Start Services

Use either Docker Compose or Kubernetes manifests from `deploy/`.

## 4. First Login

On first startup the app bootstraps the admin account from `MDSO_BOOTSTRAP_ADMIN_USERNAME`, `MDSO_BOOTSTRAP_ADMIN_EMAIL`, and `MDSO_BOOTSTRAP_ADMIN_PASSWORD` if no users exist.

Change the password after first login and remove or rotate bootstrap credentials afterwards.

## 5. Validate

- Login page opens.
- `/config` shows backend reachability.
- Queue manager can see Redis-backed queue state.
- A small T2I or I2I test job completes.
- Generated artifacts are visible and, if S3 is enabled, present in the configured bucket.
