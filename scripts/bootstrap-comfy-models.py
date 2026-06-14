#!/usr/bin/env python3
"""Download and verify ComfyUI model files from a manifest.

The script is intentionally dependency-free. Copy
`deploy/comfy-models/models.example.json` to `models.local.json`, fill the
sources you are licensed to use, then run this on each ComfyUI host.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import pathlib
import shutil
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
from typing import Any, Dict, Iterable, List, Optional, Tuple

DEFAULT_MANIFEST = "deploy/comfy-models/models.local.json"
EXAMPLE_MANIFEST = "deploy/comfy-models/models.example.json"
CHUNK_SIZE = 8 * 1024 * 1024


class BootstrapError(RuntimeError):
    pass


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Bootstrap ComfyUI models for Character Studio.")
    parser.add_argument("--manifest", default=DEFAULT_MANIFEST, help=f"Manifest JSON path. Default: {DEFAULT_MANIFEST}")
    parser.add_argument("--comfy-root", default=None, help="ComfyUI root. Overrides manifest defaultComfyRoot.")
    parser.add_argument("--workload", action="append", default=[], help="Only process models tagged with this workload. Can be repeated.")
    parser.add_argument("--required-only", action="store_true", help="Only process entries with required=true.")
    parser.add_argument("--dry-run", action="store_true", help="Show planned actions without downloading.")
    parser.add_argument("--force", action="store_true", help="Redownload existing files.")
    parser.add_argument("--fail-on-missing-source", action="store_true", help="Fail when a manifest entry has no downloadable source.")
    parser.add_argument("--hf-token-file", default=None, help="File containing a Hugging Face token. Env HF_TOKEN/HUGGINGFACE_TOKEN is also supported.")
    parser.add_argument("--bearer-token", default=None, help="Bearer token for generic URL downloads. Env MODEL_DOWNLOAD_TOKEN is also supported.")
    parser.add_argument("--connect-timeout", type=int, default=30, help="HTTP connect/read timeout in seconds.")
    return parser.parse_args()


def load_json(path: pathlib.Path) -> Dict[str, Any]:
    try:
        with path.open("r", encoding="utf-8") as handle:
            data = json.load(handle)
    except FileNotFoundError as exc:
        raise BootstrapError(f"Manifest not found: {path}") from exc
    except json.JSONDecodeError as exc:
        raise BootstrapError(f"Invalid JSON in {path}: {exc}") from exc
    if not isinstance(data, dict):
        raise BootstrapError("Manifest root must be a JSON object.")
    return data


def read_token_file(path: Optional[str]) -> str:
    if not path:
        return ""
    token_path = pathlib.Path(path).expanduser()
    try:
        return token_path.read_text(encoding="utf-8").strip()
    except FileNotFoundError as exc:
        raise BootstrapError(f"Token file not found: {token_path}") from exc


def token_from_env_or_file(args: argparse.Namespace) -> Tuple[str, str]:
    hf_token = read_token_file(args.hf_token_file) or os.environ.get("HF_TOKEN", "") or os.environ.get("HUGGINGFACE_TOKEN", "")
    generic_token = args.bearer_token or os.environ.get("MODEL_DOWNLOAD_TOKEN", "")
    return hf_token.strip(), generic_token.strip()


def normalize_target(comfy_root: pathlib.Path, target: str) -> pathlib.Path:
    if not target or not isinstance(target, str):
        raise BootstrapError("Model entry target must be a non-empty string.")
    raw = pathlib.Path(target)
    if raw.is_absolute():
        raise BootstrapError(f"Refusing absolute target in manifest: {target}")
    parts = raw.parts
    if any(part == ".." for part in parts):
        raise BootstrapError(f"Refusing target path with '..': {target}")
    return comfy_root / raw


def iter_selected_models(models: Iterable[Dict[str, Any]], workloads: List[str], required_only: bool) -> Iterable[Dict[str, Any]]:
    workload_set = {item.strip().lower() for item in workloads if item.strip()}
    for model in models:
        if not isinstance(model, dict):
            raise BootstrapError("Every manifest model entry must be an object.")
        if required_only and not bool(model.get("required")):
            continue
        if workload_set:
            model_workloads = {str(item).strip().lower() for item in model.get("workloads", [])}
            if not workload_set.intersection(model_workloads):
                continue
        yield model


def source_info(model: Dict[str, Any]) -> Tuple[str, Optional[str], Dict[str, str]]:
    source = model.get("source") or {}
    if not isinstance(source, dict):
        raise BootstrapError(f"source must be an object for {model.get('id', model.get('name', '<unknown>'))}")
    source_type = str(source.get("type") or "").strip().lower()
    headers: Dict[str, str] = {}

    explicit_url = source.get("url") or model.get("url")
    if explicit_url:
        return "huggingface" if source_type == "huggingface" else "url", str(explicit_url), headers

    repo = source.get("repo") or model.get("repo")
    filename = source.get("filename") or model.get("filename")
    if repo and filename:
        revision = str(source.get("revision") or model.get("revision") or "main")
        quoted_filename = "/".join(urllib.parse.quote(part) for part in str(filename).split("/"))
        quoted_revision = urllib.parse.quote(revision, safe="")
        url = f"https://huggingface.co/{repo}/resolve/{quoted_revision}/{quoted_filename}"
        return "huggingface", url, headers

    if source_type in ("manual", "", "none"):
        return "manual", None, headers

    raise BootstrapError(f"Unsupported source.type '{source_type}' for {model.get('id', model.get('name', '<unknown>'))}")


def expected_sha256(model: Dict[str, Any]) -> str:
    source = model.get("source") if isinstance(model.get("source"), dict) else {}
    return str(model.get("sha256") or source.get("sha256") or "").strip().lower()


def file_sha256(path: pathlib.Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(CHUNK_SIZE), b""):
            digest.update(chunk)
    return digest.hexdigest()


def verify_checksum(path: pathlib.Path, expected: str) -> None:
    if not expected:
        return
    actual = file_sha256(path)
    if actual.lower() != expected.lower():
        raise BootstrapError(f"Checksum mismatch for {path}: expected {expected}, got {actual}")


def request_headers(source_type: str, hf_token: str, generic_token: str) -> Dict[str, str]:
    headers = {"User-Agent": "character-studio-comfy-bootstrap/1.0"}
    if source_type == "huggingface" and hf_token:
        headers["Authorization"] = f"Bearer {hf_token}"
    elif source_type == "url" and generic_token:
        headers["Authorization"] = f"Bearer {generic_token}"
    return headers


def human_size(num_bytes: int) -> str:
    value = float(num_bytes)
    for unit in ("B", "KiB", "MiB", "GiB", "TiB"):
        if value < 1024 or unit == "TiB":
            return f"{value:.1f} {unit}"
        value /= 1024
    return f"{num_bytes} B"


def download(url: str, target: pathlib.Path, headers: Dict[str, str], timeout: int) -> None:
    target.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix=f".{target.name}.", suffix=".part", dir=str(target.parent))
    os.close(fd)
    tmp_path = pathlib.Path(tmp_name)
    started = time.monotonic()
    try:
        request = urllib.request.Request(url, headers=headers)
        with urllib.request.urlopen(request, timeout=timeout) as response, tmp_path.open("wb") as output:
            shutil.copyfileobj(response, output, length=CHUNK_SIZE)
        tmp_path.replace(target)
    except urllib.error.HTTPError as exc:
        body = exc.read(300).decode("utf-8", errors="replace") if exc.fp else ""
        raise BootstrapError(f"HTTP {exc.code} while downloading {url}: {body}") from exc
    except urllib.error.URLError as exc:
        raise BootstrapError(f"Download failed for {url}: {exc.reason}") from exc
    finally:
        if tmp_path.exists():
            tmp_path.unlink()
    elapsed = max(time.monotonic() - started, 0.001)
    size = target.stat().st_size
    print(f"downloaded {target} ({human_size(size)}, {human_size(int(size / elapsed))}/s)")


def main() -> int:
    args = parse_args()
    manifest_path = pathlib.Path(args.manifest).expanduser()
    if not manifest_path.exists() and args.manifest == DEFAULT_MANIFEST and pathlib.Path(EXAMPLE_MANIFEST).exists():
        print(f"manifest {DEFAULT_MANIFEST} not found; using {EXAMPLE_MANIFEST} for dry planning", file=sys.stderr)
        manifest_path = pathlib.Path(EXAMPLE_MANIFEST)
    manifest = load_json(manifest_path)
    models = manifest.get("models", [])
    if not isinstance(models, list):
        raise BootstrapError("Manifest field 'models' must be a list.")

    comfy_root = pathlib.Path(args.comfy_root or manifest.get("defaultComfyRoot") or "/opt/comfyui/ComfyUI").expanduser()
    hf_token, generic_token = token_from_env_or_file(args)
    selected = list(iter_selected_models(models, args.workload, args.required_only))
    if not selected:
        print("No models selected.")
        return 0

    missing_sources = 0
    failures = 0
    print(f"ComfyUI root: {comfy_root}")
    print(f"Manifest: {manifest_path}")
    print(f"Selected models: {len(selected)}")

    for model in selected:
        model_id = str(model.get("id") or model.get("name") or model.get("target") or "<unknown>")
        target = normalize_target(comfy_root, str(model.get("target") or ""))
        expected = expected_sha256(model)
        try:
            source_type, url, _ = source_info(model)
            if target.exists() and not args.force:
                verify_checksum(target, expected)
                print(f"ok existing: {model_id} -> {target}")
                continue
            if not url:
                missing_sources += 1
                label = "required" if bool(model.get("required")) else "optional"
                print(f"manual source missing ({label}): {model_id} -> {target}")
                continue
            headers = request_headers(source_type, hf_token, generic_token)
            if args.dry_run:
                token_note = " with bearer token" if "Authorization" in headers else ""
                print(f"would download{token_note}: {model_id} -> {target}")
                print(f"  {url}")
                continue
            print(f"downloading: {model_id} -> {target}")
            download(url, target, headers, args.connect_timeout)
            verify_checksum(target, expected)
        except BootstrapError as exc:
            failures += 1
            print(f"error: {model_id}: {exc}", file=sys.stderr)

    if failures:
        return 1
    if missing_sources and args.fail_on_missing_source:
        print(f"Missing downloadable source for {missing_sources} selected model(s).", file=sys.stderr)
        return 2
    if missing_sources:
        print(f"Skipped {missing_sources} model(s) with manual/empty source. Fill models.local.json to download them.")
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except BootstrapError as exc:
        print(f"fatal: {exc}", file=sys.stderr)
        raise SystemExit(1)
