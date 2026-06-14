# Docker Deployment

1. Copy `.env.example` to `.env` at repository root.
2. Set `MDSO_BOOTSTRAP_ADMIN_PASSWORD`, `MDSO_INTERNAL_API_TOKEN`, database URL, Redis URL and ComfyUI host.
3. Start:

```bash
docker compose -f deploy/docker/docker-compose.yml --env-file .env up -d --build
```

Open `http://localhost:3000` and log in with the bootstrap admin.

For production, replace the example Postgres password, enable S3 artifact storage, and put TLS/reverse proxy in front of the web service.
