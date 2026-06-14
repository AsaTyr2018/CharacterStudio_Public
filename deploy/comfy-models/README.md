# ComfyUI Model Bootstrap

Character Studio does not ship model weights. This directory provides a repeatable bootstrap path for ComfyUI hosts.

## Workflow

1. Copy the example manifest:

   ```bash
   cp deploy/comfy-models/models.example.json deploy/comfy-models/models.local.json
   ```

2. Edit `models.local.json` and fill the `source` for every model you are licensed to download.

   Generic URL source:

   ```json
   {
     "source": {
       "type": "url",
       "url": "https://example.internal/models/Qwen-Rapid-AIO-NSFW-v23.safetensors",
       "sha256": "optional_sha256"
     }
   }
   ```

   Hugging Face source:

   ```json
   {
     "source": {
       "type": "huggingface",
       "url": "https://huggingface.co/owner/repo-name/resolve/main/path/in/repo/model.safetensors",
       "repo": "owner/repo-name",
       "filename": "path/in/repo/model.safetensors",
       "revision": "main",
       "sha256": "optional_sha256"
     }
   }
   ```

   `url` is optional when `repo` and `filename` are present. It is included in the default Qwen entries so the Character Studio baseline source is explicit.

3. Run the bootstrap on each ComfyUI host:

   ```bash
   ./scripts/bootstrap-comfy-models.py \
     --manifest deploy/comfy-models/models.local.json \
     --comfy-root /opt/comfyui/ComfyUI
   ```

## Tokens

Supported token sources:

- `HF_TOKEN` or `HUGGINGFACE_TOKEN` for Hugging Face URLs.
- `--hf-token-file /path/to/token` for Hugging Face URLs.
- `MODEL_DOWNLOAD_TOKEN` or `--bearer-token` for generic URL downloads.

Do not commit `models.local.json` if it contains private URLs or checksums that disclose private storage layout.

## Useful Filters

Download only required image models:

```bash
./scripts/bootstrap-comfy-models.py --workload i2i --required-only
```

Preview all configured operations:

```bash
./scripts/bootstrap-comfy-models.py --dry-run
```

Fail CI/provisioning if selected entries still have manual sources:

```bash
./scripts/bootstrap-comfy-models.py --fail-on-missing-source
```

## Target Paths

Targets are relative to the ComfyUI root, for example:

- `models/checkpoints/...`
- `models/vae/...`
- `models/unet/...`
- `models/clip/...`
- `models/loras/...`
- `models/upscale_models/...`

Adjust paths in `models.local.json` if a custom ComfyUI node expects a different directory.
