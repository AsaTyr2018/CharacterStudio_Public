# Configuration Reference

The application currently uses historical `MDSO_*` environment variable names. Keep them unless the code is migrated.

## Required

- `MDSO_DATABASE_URL`
- `MDSO_REDIS_URL`
- `MDSO_INTERNAL_API_TOKEN`
- `MDSO_BOOTSTRAP_ADMIN_PASSWORD` for first bootstrap
- `COMFYUI_HOST`

## Recommended Production

- `MDSO_S3_ENABLED=true`
- `MDSO_S3_ENDPOINT`
- `MDSO_S3_BUCKET`
- `MDSO_S3_REGION`
- `MDSO_S3_ACCESS_KEY_ID`
- `MDSO_S3_SECRET_ACCESS_KEY`
- `MDSO_WORKER_INTERNAL_URL=http://character-studio-worker-internal:3004`

## Optional Integrations

- LoRA SSH sync: `MDSO_LORA_SSH_*`
- Postprocess SSH: `MDSO_POSTPROCESS_*`
- Reports/Kanban: `MDSO_REPORTS_*`

Do not store real secret values in Git.
