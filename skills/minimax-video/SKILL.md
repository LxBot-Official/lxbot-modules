---
name: minimax-video
description: Generate videos with MiniMax V2 (MiniMax-H3 family) via the LXBOT_SECRET_GATEWAY outbound credential gateway (global grant `minimax`) and the zero-dependency CLI script, including text-to-video, first/last frame image-to-video, multimodal reference generation, automatic local media upload, status polling, and MP4 download.
---

# MiniMax Video Generation V2 (MiniMax-H3)

Use the zero-dependency Node.js CLI at `/agent/current/global/skills/minimax-video/scripts/minimax_video.cjs` to create, poll, wait/download, and cancel MiniMax V2 video generation tasks, and to upload local media files directly into `mm_file://{file_id}` URIs.

Requests are routed through the platform outbound credential gateway `${LXBOT_SECRET_GATEWAY:-http://127.0.0.1:1081}/g/minimax/...` backed by the global `secret_grants` authorization **`minimax`** (`https://api.minimax.cn`). The gateway automatically injects `Authorization: Bearer <API_KEY>` on the verified HTTPS tunnel—never pass API keys in CLI arguments, environment variables, files, or manual headers.

---

## Recommended Workflow

1. **Create Task (`create`)**:
   - Pass text prompt + model/resolution/duration/ratio + optional media inputs via shorthand flags, `--json`, or `--json-file`.
   - Any local file path in `/workspace` passed to `--first-frame`, `--last-frame`, `--ref-image`, `--ref-video`, `--ref-audio` (or inside `--json` `content`) is **automatically uploaded** to `/v1/files/upload` and replaced with `mm_file://{file_id}`.
   - Public `https://` URLs and existing `mm_file://{file_id}` URIs (valid 7 days) are sent directly without re-uploading.
2. **Wait & Download MP4 (`wait`)**:
   - Video generation typically takes 1–5 minutes; run `wait` in a background `start_task` when invoked from chat so the main conversation stays responsive.
   - Pass `--out /workspace/out/minimax-<task_id>.mp4` so the CLI polls until `succeeded` and downloads the final MP4 directly from MiniMax's CDN.
3. **Deliver Video**:
   - Verify the downloaded file and send it via `send_message(path: "/workspace/out/minimax-<task_id>.mp4")`.

---

## Model Specifications & Constraints

| Model | Supported `resolution` | `duration` (int, sec) | Notes |
| :--- | :--- | :--- | :--- |
| `MiniMax-H3` | `768P`, `2K` | `4`–`15` | Highest quality; does **not** support `480P`. |
| `MiniMax-H3-Highspeed` | `480P`, `768P` | `4`–`15` | Balanced quality & speed (shorthand default); does **not** support `2K`. |
| `MiniMax-H3-Lite` | `480P`, `768P` | `4`–`15` | Lightweight; no `2K`; multimodal reference mode does **not** support `ratio: "adaptive"`. |
| `MiniMax-H3-Max` | `480P`, `768P` | `5`–`15` | Fastest (no `4`s, no `2K`); only model supporting `extra.prompt_expansion_mode` (`disabled` / `balanced` / `quality`). |

### Recommended Defaults
- **General / Fast**: `--model MiniMax-H3-Highspeed --resolution 768P --duration 5 --ratio 16:9` (audio enabled by default)
- **High Quality / 2K**: `--model MiniMax-H3 --resolution 2K --duration 5 --ratio 16:9`

### Key Parameter Rules
- `content` **must** contain at least one non-empty text prompt (max 7000 chars).
- **Mutual exclusion**: First/last frame roles (`--first-frame`, `--last-frame`) **cannot** be mixed with multimodal reference roles (`--ref-image`, `--ref-video`, `--ref-audio`).
- **`ratio` rules** (allowed: `adaptive`, `21:9`, `16:9`, `4:3`, `1:1`, `3:4`, `9:16`):
  - **Text-to-video** (text only): `--ratio` is **required** and **cannot** be `adaptive`.
  - **Image-to-video** (`first_frame` / `last_frame`): optional (defaults to `adaptive` following input image).
  - **Multimodal reference**: optional (defaults to `adaptive`), except `MiniMax-H3-Lite` which requires an explicit non-`adaptive` ratio.
- **Media limits**:
  - `image_url`: JPG/PNG/WEBP/HEIC/HEIF, ≤ 30 MB, 256–5760 px, aspect ratio 0.4–2.5; max 1 `first_frame`, max 1 `last_frame`, max 9 `reference_image`.
  - `video_url` (`reference_video`): MP4/MOV (H.264/H.265), ≤ 50 MB, max 3 clips, 2–15 s each, total ≤ 15 s.
  - `audio_url` (`reference_audio`): WAV/MP3, ≤ 15 MB, max 3 clips, 2–15 s each, total ≤ 15 s.
- `--no-audio` sets `generate_audio: false` (default is audio enabled).
- `--watermark` sets `aigc_watermark: true` (default is `false`).
- In shorthand mode (without `--json`/`--json-file`), omitted `--model`, `--resolution`, `--duration` default to `MiniMax-H3-Highspeed`, `768P`, `5`. With `--json` or `--json-file`, all required fields are strictly validated without implicit defaults.

---

## CLI Command Reference

Script path:

```bash
CLI=/agent/current/global/skills/minimax-video/scripts/minimax_video.cjs
```

All commands print structured JSON to `stdout` on success (`{"ok": true, ...}`), and structured JSON to `stderr` with non-zero exit code on failure (`{"ok": false, "code": "...", "error": "..."}`).

### 1. Text-to-Video (`create`)

Using shorthand flags:

```bash
node /agent/current/global/skills/minimax-video/scripts/minimax_video.cjs create \
  --model MiniMax-H3 \
  --prompt "一艘小纸船缓缓漂过清晨起雾的平静池塘，水波轻漾，温暖逆光。" \
  --resolution 768P \
  --duration 5 \
  --ratio 16:9
```

Using `--json` (for full control over all V2 fields):

```bash
node /agent/current/global/skills/minimax-video/scripts/minimax_video.cjs create \
  --json '{"model":"MiniMax-H3","content":[{"type":"text","text":"一艘小纸船缓缓漂过清晨起雾的平静池塘，水波轻漾，温暖逆光。"}],"resolution":"2K","duration":5,"ratio":"16:9","generate_audio":true,"aigc_watermark":false}'
```

Output:

```json
{
  "ok": true,
  "task_id": "100000000000001",
  "model": "MiniMax-H3",
  "raw": { "task_id": "100000000000001" }
}
```

### 2. First / Last Frame Image-to-Video (`create`)

Pass local image paths directly—the script automatically uploads them via `/v1/files/upload` and converts them to `mm_file://{file_id}` before calling `/v2/video_generation`:

```bash
node /agent/current/global/skills/minimax-video/scripts/minimax_video.cjs create \
  --model MiniMax-H3 \
  --prompt "镜头缓慢推进，热气从拉面碗中升腾，背景食客自然晃动。" \
  --first-frame /workspace/inbox/ramen_start.png \
  --last-frame /workspace/inbox/ramen_end.png \
  --resolution 768P \
  --duration 5 \
  --ratio adaptive
```

You can also pass `https://...` URLs or previously uploaded `mm_file://...` URIs to `--first-frame` / `--last-frame`. When local files are auto-uploaded, the JSON output includes `uploaded_files` with their `file_id` and `mm_file_uri`.

### 3. Multimodal Reference Generation (`create`)

Repeat `--ref-image` (up to 9), `--ref-video` (up to 3), and `--ref-audio` (up to 3) as needed; local files are auto-uploaded:

```bash
node /agent/current/global/skills/minimax-video/scripts/minimax_video.cjs create \
  --model MiniMax-H3-Max \
  --prompt "参考图1中的角色在海边慢跑，参考视频的运镜节奏，伴随温暖海浪声。" \
  --ref-image /workspace/inbox/character.png \
  --ref-video /workspace/inbox/camera_motion.mp4 \
  --ref-audio /workspace/inbox/bgm.mp3 \
  --resolution 768P \
  --duration 6 \
  --ratio 16:9 \
  --prompt-expansion-mode quality \
  --no-audio \
  --watermark
```

For complex payloads, save JSON to a file and pass `--json-file /workspace/request.json` (or `--json-file -` for stdin).

### 4. Standalone Local Media Upload (`upload`)

Use `upload` if you want to pre-upload a local file once and reuse its `mm_file://{file_id}` (valid 7 days) across multiple generation tasks:

```bash
node /agent/current/global/skills/minimax-video/scripts/minimax_video.cjs upload /workspace/inbox/frame.png
```

Optional overrides: `--content-type <mime>` and `--filename <name>`.

Output:

```json
{
  "ok": true,
  "file_id": "1000000000000011234",
  "mm_file_uri": "mm_file://1000000000000011234",
  "file": {
    "file_id": "1000000000000011234",
    "bytes": 85420,
    "filename": "frame.png",
    "purpose": "video_generation_input"
  },
  "source_path": "/workspace/inbox/frame.png"
}
```

### 5. Query Task Status (`query`)

```bash
node /agent/current/global/skills/minimax-video/scripts/minimax_video.cjs query 100000000000001
```

Output:

```json
{
  "ok": true,
  "task_id": "100000000000001",
  "status": "succeeded",
  "video_url": "https://video-product.cdn.minimax.io/.../output.mp4",
  "task": { "..." : "..." },
  "raw": { "..." : "..." }
}
```

Status values: `queued` | `running` | `succeeded` | `failed` | `cancelled`. Only tasks created within the last 7 days can be queried.

### 6. Poll Until Completion & Download MP4 (`wait`)

```bash
node /agent/current/global/skills/minimax-video/scripts/minimax_video.cjs wait 100000000000001 \
  --interval 10 \
  --timeout 600 \
  --out /workspace/out/minimax-100000000000001.mp4
```

- Polls `query` every `--interval` seconds (default `10`) up to `--timeout` seconds (default `600`).
- When `status === "succeeded"` and `--out` is provided, downloads the MP4 from `video_url` via `curl -fsSL` (respecting sandbox proxy env vars) and writes atomically to the destination path.
- Output includes `output_path`, `bytes`, `polls`, `elapsed_ms`, `video_url`, and `task`.
- Exits non-zero with `TASK_FAILED`, `TASK_CANCELLED`, `WAIT_TIMEOUT`, or `DOWNLOAD_FAILED` if the task does not succeed.
- After download succeeds, send the video to chat with `send_message(path: "/workspace/out/minimax-100000000000001.mp4")`.

### 7. Cancel Queued Task / Delete Terminal Record (`cancel`)

```bash
node /agent/current/global/skills/minimax-video/scripts/minimax_video.cjs cancel 100000000000001
```

Cancels `queued` tasks (`action: "cancelled"`) or deletes `succeeded`/`failed` records (`action: "deleted"`). Running tasks cannot be cancelled.

---

## Credential Grant (`minimax`) & Troubleshooting

This skill relies on the global outbound credential grant **`minimax`** configured via `secret_grants`:
- **Grant name**: `minimax`
- **Scope**: `global`
- **Target host**: `api.minimax.cn` (`https://api.minimax.cn/`)
- **Injection rule**: `header` `Authorization` with prefix `"Bearer "`
- **Gateway endpoint**: `${LXBOT_SECRET_GATEWAY:-http://127.0.0.1:1081}/g/minimax/...`

### Quick Diagnostics

Check visible grants from the sandbox gateway:

```bash
curl -sS "${LXBOT_SECRET_GATEWAY:-http://127.0.0.1:1081}/_grants"
```

Or inspect pending/active grants with the `secret_grants(action: "list")` tool.

### Common Errors & Resolutions

- **`GRANT_NOT_AUTHORIZED` (HTTP 403 `secret_grant_not_authorized`)**:
  - The global `minimax` grant is not yet active, was revoked, or is still awaiting Owner confirmation.
  - Run `secret_grants(action: "list")`:
    - If a `minimax` confirmation candidate is pending, ask the Owner to confirm it.
    - If no grant exists, the Owner can create one via `secret_grants(action: "propose", name: "minimax", scope: "global", host: "api.minimax.cn", inject: { kind: "header", name: "Authorization", prefix: "Bearer " })` and approve the confirmation card.
- **`UPSTREAM_API_ERROR` with HTTP `401`/`403` or MiniMax `upstreamCode: 1004`**:
  - The stored MiniMax API key is invalid, expired, or lacks permissions.
  - **Never** ask the Owner to paste the key in plain chat.
  - Have the Owner rotate it via `secret_grants(action: "rotate", name: "minimax")`, then send `/secret <MINIMAX_API_KEY>` in private chat.
- **`INVALID_MODEL` / `INVALID_RESOLUTION` / `INVALID_DURATION` / `INVALID_RATIO` / `CONFLICTING_ROLES` / `INVALID_EXTRA` / `INVALID_CONTENT`**:
  - Caught locally before any upload or API request; check the Model Specifications & Constraints table above.
- **`FILE_NOT_FOUND` / `FILE_TOO_LARGE` / `EMPTY_FILE`**:
  - Verify the local media path exists and is within the upload size limit (≤ 50 MiB).
- **`WAIT_TIMEOUT` / `DOWNLOAD_FAILED`**:
  - On `WAIT_TIMEOUT`, the generation task may still be running—re-run `wait <task_id> --out ...` or `query <task_id>`.
  - On `DOWNLOAD_FAILED`, run `query <task_id>` to retrieve `video_url` and retry downloading with `curl -fsSL "<video_url>" -o /workspace/out/video.mp4`.
