"use strict";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");

const SKILL_MD_PATH = path.join(__dirname, "SKILL.md");
const CLI_SCRIPT_PATH = path.join(__dirname, "scripts", "minimax_video.cjs");

function parseFrontmatter(markdown) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(markdown);
  assert.ok(match, "SKILL.md must start with YAML frontmatter delimited by ---");
  const fields = {};
  for (const line of match[1].split(/\r?\n/)) {
    const idx = line.indexOf(":");
    if (idx === -1) continue;
    const key = line.slice(0, idx).trim();
    const val = line.slice(idx + 1).trim();
    fields[key] = val;
  }
  return { fields, body: markdown.slice(match[0].length) };
}

function verifySkillMarkdown() {
  assert.ok(fs.existsSync(SKILL_MD_PATH), `SKILL.md must exist at ${SKILL_MD_PATH}`);
  assert.ok(fs.existsSync(CLI_SCRIPT_PATH), `CLI script must exist at ${CLI_SCRIPT_PATH}`);

  const raw = fs.readFileSync(SKILL_MD_PATH, "utf8");
  const { fields, body } = parseFrontmatter(raw);

  assert.equal(fields.name, "minimax-video", "frontmatter 'name' must be 'minimax-video'");
  assert.ok(
    typeof fields.description === "string" &&
      fields.description.length > 0 &&
      fields.description.length <= 1024,
    "frontmatter 'description' must be 1-1024 characters"
  );
  assert.ok(
    fields.description.includes("LXBOT_SECRET_GATEWAY") && fields.description.includes("minimax"),
    "frontmatter 'description' must mention LXBOT_SECRET_GATEWAY and minimax grant"
  );

  const requiredSnippets = [
    "/agent/current/global/skills/minimax-video/scripts/minimax_video.cjs",
    "LXBOT_SECRET_GATEWAY",
    "/g/minimax",
    "secret_grants",
    "rotate",
    "upload",
    "create",
    "query",
    "wait",
    "cancel",
    "MiniMax-H3",
    "MiniMax-H3-Highspeed",
    "MiniMax-H3-Lite",
    "MiniMax-H3-Max",
    "mm_file://"
  ];
  for (const snippet of requiredSnippets) {
    assert.ok(body.includes(snippet), `SKILL.md body must document '${snippet}'`);
  }

  for (const legacySnippet of ["/v1/upload/init", "/v1/upload/chunk", "secure_input"]) {
    assert.equal(
      body.includes(legacySnippet),
      false,
      `SKILL.md should not reference retired legacy private-service snippet '${legacySnippet}'`
    );
  }
}

function parseMultipartFormData(rawBuffer, contentTypeHeader) {
  const m = /boundary=([^\s;]+)/i.exec(String(contentTypeHeader || ""));
  assert.ok(m, `Expected multipart boundary in Content-Type: ${contentTypeHeader}`);
  const boundary = m[1].replace(/^"|"$/g, "");
  const delimiter = Buffer.from(`--${boundary}`);
  const headerSep = Buffer.from("\r\n\r\n");

  const parts = [];
  let pos = rawBuffer.indexOf(delimiter);
  while (pos !== -1) {
    pos += delimiter.length;
    if (rawBuffer.subarray(pos, pos + 2).equals(Buffer.from("--"))) {
      break;
    }
    if (rawBuffer.subarray(pos, pos + 2).equals(Buffer.from("\r\n"))) {
      pos += 2;
    }
    const nextPos = rawBuffer.indexOf(delimiter, pos);
    if (nextPos === -1) break;

    const partBuf = rawBuffer.subarray(pos, nextPos - 2);
    const sepIdx = partBuf.indexOf(headerSep);
    assert.ok(sepIdx !== -1, "Multipart part must contain CRLFCRLF separator");

    const headerText = partBuf.subarray(0, sepIdx).toString("utf8");
    const bodyBuf = partBuf.subarray(sepIdx + 4);
    const headers = {};
    for (const line of headerText.split("\r\n")) {
      const idx = line.indexOf(":");
      if (idx !== -1) {
        headers[line.slice(0, idx).trim().toLowerCase()] = line.slice(idx + 1).trim();
      }
    }
    const disp = headers["content-disposition"] || "";
    const nameMatch = /name="([^"]+)"/.exec(disp);
    const filenameMatch = /filename="([^"]*)"/.exec(disp);
    parts.push({
      name: nameMatch ? nameMatch[1] : "",
      filename: filenameMatch ? filenameMatch[1] : null,
      contentType: headers["content-type"] || null,
      data: bodyBuf
    });
    pos = nextPos;
  }
  return parts;
}

function runCliProcess(args, envOverrides = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI_SCRIPT_PATH, ...args], {
      env: { ...process.env, ...envOverrides },
      stdio: ["ignore", "pipe", "pipe"]
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", reject);
    child.on("close", (code) => {
      let stdoutJson = null;
      let stderrJson = null;
      if (stdout.trim()) {
        try {
          stdoutJson = JSON.parse(stdout);
        } catch {
          // leave null
        }
      }
      if (stderr.trim()) {
        try {
          stderrJson = JSON.parse(stderr);
        } catch {
          // leave null
        }
      }
      resolve({ code, stdout, stderr, stdoutJson, stderrJson });
    });
  });
}

async function startMockCdnServer(mp4Buffer) {
  const server = http.createServer((req, res) => {
    if (req.method === "GET" && req.url === "/cdn/video-redirect.mp4") {
      res.writeHead(302, { Location: "/cdn/output.mp4" });
      res.end();
      return;
    }
    if (req.method === "GET" && req.url === "/cdn/output.mp4") {
      res.writeHead(200, {
        "Content-Type": "video/mp4",
        "Content-Length": mp4Buffer.length
      });
      res.end(mp4Buffer);
      return;
    }
    res.writeHead(404, { "Content-Type": "text/plain" });
    res.end("not found");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  return {
    server,
    baseUrl: `http://127.0.0.1:${addr.port}`
  };
}

async function startMockSecretGateway({ cdnVideoUrl }) {
  const captured = [];
  let uploadCounter = 0;
  let nextOverrides = [];
  let querySequence = null;

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const rawBuffer = Buffer.concat(chunks);
      const contentType = String(req.headers["content-type"] || "");
      let parsedBody = null;
      let multipartParts = null;

      if (contentType.toLowerCase().startsWith("multipart/form-data")) {
        multipartParts = parseMultipartFormData(rawBuffer, contentType);
      } else if (rawBuffer.length > 0) {
        try {
          parsedBody = JSON.parse(rawBuffer.toString("utf8"));
        } catch {
          parsedBody = rawBuffer.toString("utf8");
        }
      }

      const entry = {
        method: req.method,
        url: req.url,
        headers: { ...req.headers },
        body: parsedBody,
        multipartParts,
        rawLength: rawBuffer.length
      };
      captured.push(entry);

      // Core security & routing invariants for ALL requests hitting LXBOT_SECRET_GATEWAY:
      if (!req.url.startsWith("/g/minimax/")) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: `unexpected_gateway_path:${req.url}` }));
        return;
      }
      if (req.headers.authorization !== undefined) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "client_must_not_send_authorization_header" }));
        return;
      }

      if (nextOverrides.length > 0) {
        const ov = nextOverrides.shift();
        if (ov.redirectTo) {
          res.writeHead(302, { Location: ov.redirectTo });
          res.end();
          return;
        }
        const bodyStr = typeof ov.rawBody === "string" ? ov.rawBody : JSON.stringify(ov.body);
        res.writeHead(ov.status, {
          "Content-Type": "application/json; charset=utf-8",
          "Content-Length": Buffer.byteLength(bodyStr)
        });
        res.end(bodyStr);
        return;
      }

      const upstreamPath = req.url.slice("/g/minimax".length);

      if (req.method === "POST" && upstreamPath === "/v1/files/upload") {
        uploadCounter += 1;
        const filePart = (multipartParts || []).find((p) => p.name === "file");
        const purposePart = (multipartParts || []).find((p) => p.name === "purpose");
        // Unquoted >2^53 int64 file_id to verify lossless extraction
        const fileIdStr = `100000000000001123${uploadCounter}`;
        const rawJson =
          `{"file":{"file_id":${fileIdStr},"bytes":${filePart ? filePart.data.length : 0},` +
          `"created_at":1785125529,"filename":${JSON.stringify(filePart ? filePart.filename : "")},` +
          `"purpose":${JSON.stringify(purposePart ? purposePart.data.toString("utf8") : "")}},` +
          `"base_resp":{"status_code":0,"status_msg":"success"}}`;
        res.writeHead(200, {
          "Content-Type": "application/json; charset=utf-8",
          "Content-Length": Buffer.byteLength(rawJson)
        });
        res.end(rawJson);
        return;
      }

      if (req.method === "POST" && upstreamPath === "/v2/video_generation") {
        const bodyStr = JSON.stringify({ task_id: "100000000000001" });
        res.writeHead(200, {
          "Content-Type": "application/json; charset=utf-8",
          "Content-Length": Buffer.byteLength(bodyStr)
        });
        res.end(bodyStr);
        return;
      }

      if (req.method === "GET" && upstreamPath.startsWith("/v2/query/video_generation/")) {
        const taskId = decodeURIComponent(upstreamPath.slice("/v2/query/video_generation/".length));
        if (Array.isArray(querySequence) && querySequence.length > 0) {
          const nextItem = querySequence.length > 1 ? querySequence.shift() : querySequence[0];
          const bodyStr = JSON.stringify(typeof nextItem === "function" ? nextItem(taskId) : nextItem);
          res.writeHead(200, {
            "Content-Type": "application/json; charset=utf-8",
            "Content-Length": Buffer.byteLength(bodyStr)
          });
          res.end(bodyStr);
          return;
        }
        const bodyStr = JSON.stringify({
          task: {
            id: taskId,
            model: "MiniMax-H3",
            status: "succeeded",
            created_at: 1785125529,
            updated_at: 1785125946,
            content: { url: cdnVideoUrl },
            resolution: "2K",
            duration: 5,
            ratio: "16:9"
          }
        });
        res.writeHead(200, {
          "Content-Type": "application/json; charset=utf-8",
          "Content-Length": Buffer.byteLength(bodyStr)
        });
        res.end(bodyStr);
        return;
      }

      if (req.method === "DELETE" && upstreamPath.startsWith("/v2/video_generation/")) {
        const taskId = decodeURIComponent(upstreamPath.slice("/v2/video_generation/".length));
        const bodyStr = JSON.stringify({
          task_id: taskId,
          action: "cancelled",
          status: "cancelled"
        });
        res.writeHead(200, {
          "Content-Type": "application/json; charset=utf-8",
          "Content-Length": Buffer.byteLength(bodyStr)
        });
        res.end(bodyStr);
        return;
      }

      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ type: "error", error: { message: `mock route not found: ${req.method} ${upstreamPath}` } }));
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  return {
    server,
    gatewayUrl: `http://127.0.0.1:${addr.port}`,
    captured,
    pushOverride: (ov) => nextOverrides.push(ov),
    setQuerySequence: (seq) => {
      querySequence = seq;
    },
    clearQuerySequence: () => {
      querySequence = null;
    }
  };
}

async function main() {
  verifySkillMarkdown();

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "minimax-video-skill-verify-"));
  const mockMp4 = Buffer.concat([
    Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32]),
    crypto.randomBytes(64 * 1024 + 321)
  ]);
  const mockMp4Sha = crypto.createHash("sha256").update(mockMp4).digest("hex");

  const cdn = await startMockCdnServer(mockMp4);
  const cdnVideoUrl = `${cdn.baseUrl}/cdn/video-redirect.mp4`;
  const gw = await startMockSecretGateway({ cdnVideoUrl });
  const env = { LXBOT_SECRET_GATEWAY: gw.gatewayUrl };

  try {
    // 1. Direct multipart upload (128 KiB+ binary file with Unicode basename, lossless int64 file_id)
    const sampleImg = crypto.randomBytes(128 * 1024 + 513);
    const sampleImgSha = crypto.createHash("sha256").update(sampleImg).digest("hex");
    const sampleImgPath = path.join(tmpDir, "frame_首帧.png");
    fs.writeFileSync(sampleImgPath, sampleImg);

    const upRes = await runCliProcess(["upload", sampleImgPath], env);
    assert.equal(upRes.code, 0, `upload failed: ${upRes.stderr}`);
    assert.equal(upRes.stdoutJson.ok, true);
    assert.equal(upRes.stdoutJson.file_id, "1000000000000011231");
    assert.equal(upRes.stdoutJson.mm_file_uri, "mm_file://1000000000000011231");
    assert.equal(upRes.stdoutJson.file.purpose, "video_generation_input");

    const upReq = gw.captured[gw.captured.length - 1];
    assert.equal(upReq.method, "POST");
    assert.equal(upReq.url, "/g/minimax/v1/files/upload");
    assert.equal(upReq.headers.authorization, undefined);
    const purposePart = upReq.multipartParts.find((p) => p.name === "purpose");
    const filePart = upReq.multipartParts.find((p) => p.name === "file");
    assert.equal(purposePart.data.toString("utf8"), "video_generation_input");
    assert.equal(filePart.filename, "frame_首帧.png");
    assert.equal(filePart.contentType, "image/png");
    assert.equal(crypto.createHash("sha256").update(filePart.data).digest("hex"), sampleImgSha);

    // 2. Text-to-video create via shorthand flags
    const t2vRes = await runCliProcess(
      [
        "create",
        "--model", "MiniMax-H3",
        "--prompt", "一艘小纸船缓缓漂过平静的池塘。",
        "--resolution", "2K",
        "--duration", "6",
        "--ratio", "16:9",
        "--no-audio",
        "--watermark"
      ],
      env
    );
    assert.equal(t2vRes.code, 0, `t2v create failed: ${t2vRes.stderr}`);
    assert.equal(t2vRes.stdoutJson.ok, true);
    assert.equal(t2vRes.stdoutJson.task_id, "100000000000001");
    assert.equal(t2vRes.stdoutJson.model, "MiniMax-H3");

    const t2vReq = gw.captured[gw.captured.length - 1];
    assert.equal(t2vReq.method, "POST");
    assert.equal(t2vReq.url, "/g/minimax/v2/video_generation");
    assert.equal(t2vReq.headers.authorization, undefined);
    assert.deepEqual(t2vReq.body, {
      model: "MiniMax-H3",
      content: [{ type: "text", text: "一艘小纸船缓缓漂过平静的池塘。" }],
      resolution: "2K",
      duration: 6,
      ratio: "16:9",
      generate_audio: false,
      aigc_watermark: true
    });

    // 3. First/last frame create with local file auto-upload
    const lastFramePath = path.join(tmpDir, "last_frame.jpg");
    fs.writeFileSync(lastFramePath, crypto.randomBytes(4096));
    const beforeAutoCount = gw.captured.length;

    const i2vRes = await runCliProcess(
      [
        "create",
        "--model", "MiniMax-H3",
        "--prompt", "镜头缓慢推进，热气从拉面碗中升腾。",
        "--first-frame", sampleImgPath,
        "--last-frame", lastFramePath,
        "--resolution", "768P",
        "--duration", "5",
        "--ratio", "adaptive"
      ],
      env
    );
    assert.equal(i2vRes.code, 0, `i2v create failed: ${i2vRes.stderr}`);
    assert.equal(i2vRes.stdoutJson.ok, true);
    assert.equal(i2vRes.stdoutJson.uploaded_files.length, 2);
    assert.equal(i2vRes.stdoutJson.uploaded_files[0].mm_file_uri, "mm_file://1000000000000011232");
    assert.equal(i2vRes.stdoutJson.uploaded_files[1].mm_file_uri, "mm_file://1000000000000011233");

    // 2 uploads + 1 video_generation call
    assert.equal(gw.captured.length - beforeAutoCount, 3);
    assert.equal(gw.captured[beforeAutoCount].url, "/g/minimax/v1/files/upload");
    assert.equal(gw.captured[beforeAutoCount + 1].url, "/g/minimax/v1/files/upload");
    const i2vReq = gw.captured[beforeAutoCount + 2];
    assert.equal(i2vReq.url, "/g/minimax/v2/video_generation");
    assert.deepEqual(i2vReq.body.content, [
      { type: "text", text: "镜头缓慢推进，热气从拉面碗中升腾。" },
      { type: "image_url", image_url: { url: "mm_file://1000000000000011232" }, role: "first_frame" },
      { type: "image_url", image_url: { url: "mm_file://1000000000000011233" }, role: "last_frame" }
    ]);

    // 4. Multimodal reference via --json and --json-file (including local video auto-upload & MiniMax-H3-Max extra)
    const refVideoPath = path.join(tmpDir, "motion.mp4");
    fs.writeFileSync(refVideoPath, crypto.randomBytes(8192));
    const jsonFilePath = path.join(tmpDir, "req.json");
    fs.writeFileSync(
      jsonFilePath,
      JSON.stringify({
        model: "MiniMax-H3-Max",
        content: [
          { type: "text", text: "参考角色和运镜在海边奔跑" },
          { type: "image_url", image_url: { url: "mm_file://1000000000000011231" }, role: "reference_image" },
          { type: "video_url", video_url: { url: refVideoPath }, role: "reference_video" },
          { type: "audio_url", audio_url: { url: "https://example.com/bgm.mp3" }, role: "reference_audio" }
        ],
        resolution: "768P",
        duration: 5,
        ratio: "adaptive",
        extra: { prompt_expansion_mode: "quality" }
      }),
      "utf8"
    );

    const refRes = await runCliProcess(["create", "--json-file", jsonFilePath], env);
    assert.equal(refRes.code, 0, `json-file create failed: ${refRes.stderr}`);
    assert.equal(refRes.stdoutJson.ok, true);
    assert.equal(refRes.stdoutJson.uploaded_files.length, 1);
    const refReq = gw.captured[gw.captured.length - 1];
    assert.equal(refReq.url, "/g/minimax/v2/video_generation");
    assert.equal(refReq.body.content[2].video_url.url, "mm_file://1000000000000011234");
    assert.deepEqual(refReq.body.extra, { prompt_expansion_mode: "quality" });

    // 4b. --json inline test
    const inlineJsonRes = await runCliProcess(
      [
        "create",
        "--json",
        JSON.stringify({
          model: "MiniMax-H3-Highspeed",
          content: [{ type: "text", text: "清晨的咖啡杯冒着热气" }],
          resolution: "768P",
          duration: 5,
          ratio: "9:16"
        })
      ],
      env
    );
    assert.equal(inlineJsonRes.code, 0, `inline json create failed: ${inlineJsonRes.stderr}`);
    assert.equal(inlineJsonRes.stdoutJson.task_id, "100000000000001");

    // 5. Validation errors must fail locally with non-zero exit code & ZERO gateway calls
    const countBeforeValidation = gw.captured.length;
    const validationCases = [
      {
        label: "invalid model",
        args: ["create", "--model", "MiniMax-Unknown", "--prompt", "hi", "--ratio", "16:9"],
        code: "INVALID_MODEL"
      },
      {
        label: "2K on Highspeed",
        args: ["create", "--model", "MiniMax-H3-Highspeed", "--prompt", "hi", "--resolution", "2K", "--ratio", "16:9"],
        code: "INVALID_RESOLUTION"
      },
      {
        label: "480P on MiniMax-H3",
        args: ["create", "--model", "MiniMax-H3", "--prompt", "hi", "--resolution", "480P", "--ratio", "16:9"],
        code: "INVALID_RESOLUTION"
      },
      {
        label: "4s on MiniMax-H3-Max",
        args: ["create", "--model", "MiniMax-H3-Max", "--prompt", "hi", "--duration", "4", "--ratio", "16:9"],
        code: "INVALID_DURATION"
      },
      {
        label: "adaptive ratio on text-to-video",
        args: ["create", "--model", "MiniMax-H3", "--prompt", "hi", "--ratio", "adaptive"],
        code: "INVALID_RATIO"
      },
      {
        label: "missing ratio on text-to-video",
        args: ["create", "--model", "MiniMax-H3", "--prompt", "hi"],
        code: "INVALID_RATIO"
      },
      {
        label: "adaptive ratio in ref mode on MiniMax-H3-Lite",
        args: [
          "create",
          "--model", "MiniMax-H3-Lite",
          "--prompt", "hi",
          "--ref-image", "mm_file://999",
          "--ratio", "adaptive"
        ],
        code: "INVALID_RATIO"
      },
      {
        label: "conflicting first_frame and ref_image roles",
        args: [
          "create",
          "--model", "MiniMax-H3",
          "--prompt", "mix",
          "--first-frame", "mm_file://111",
          "--ref-image", "mm_file://222"
        ],
        code: "CONFLICTING_ROLES"
      },
      {
        label: "missing text prompt",
        args: ["create", "--model", "MiniMax-H3", "--first-frame", sampleImgPath],
        code: "INVALID_CONTENT"
      },
      {
        label: "extra on MiniMax-H3",
        args: [
          "create",
          "--model", "MiniMax-H3",
          "--prompt", "hi",
          "--ratio", "16:9",
          "--prompt-expansion-mode", "quality"
        ],
        code: "INVALID_EXTRA"
      },
      {
        label: "missing local file",
        args: [
          "create",
          "--model", "MiniMax-H3",
          "--prompt", "hi",
          "--first-frame", path.join(tmpDir, "does-not-exist.png")
        ],
        code: "FILE_NOT_FOUND"
      },
      {
        label: "path traversal task_id in query",
        args: ["query", "../secret"],
        code: "INVALID_TASK_ID"
      },
      {
        label: "path traversal task_id in cancel",
        args: ["cancel", "abc/def"],
        code: "INVALID_TASK_ID"
      }
    ];

    for (const tc of validationCases) {
      const res = await runCliProcess(tc.args, env);
      assert.notEqual(res.code, 0, `Expected failure for ${tc.label}`);
      assert.ok(res.stderrJson, `Expected structured JSON error on stderr for ${tc.label}, got: ${res.stderr}`);
      assert.equal(res.stderrJson.ok, false);
      assert.equal(res.stderrJson.code, tc.code, `Mismatch for ${tc.label}: got ${res.stderr}`);
    }
    assert.equal(gw.captured.length, countBeforeValidation, "Local validation failures must not call gateway");

    // 6. query (standard wrapped & flat response formats)
    const queryRes = await runCliProcess(["query", "100000000000001"], env);
    assert.equal(queryRes.code, 0, `query failed: ${queryRes.stderr}`);
    assert.equal(queryRes.stdoutJson.ok, true);
    assert.equal(queryRes.stdoutJson.task_id, "100000000000001");
    assert.equal(queryRes.stdoutJson.status, "succeeded");
    assert.equal(queryRes.stdoutJson.video_url, cdnVideoUrl);
    assert.equal(gw.captured[gw.captured.length - 1].method, "GET");
    assert.equal(gw.captured[gw.captured.length - 1].url, "/g/minimax/v2/query/video_generation/100000000000001");

    // Flat format query
    gw.pushOverride({ status: 200, body: { id: "flat-001", status: "running", model: "MiniMax-H3" } });
    const flatQueryRes = await runCliProcess(["query", "flat-001"], env);
    assert.equal(flatQueryRes.code, 0);
    assert.equal(flatQueryRes.stdoutJson.status, "running");
    assert.equal(flatQueryRes.stdoutJson.video_url, null);

    // 7. wait: queued -> running -> succeeded + download via --out (following 302 redirect on CDN)
    gw.setQuerySequence([
      (id) => ({ task: { id, status: "queued" } }),
      (id) => ({ task: { id, status: "running" } }),
      (id) => ({ task: { id, status: "succeeded", content: { url: cdnVideoUrl } } })
    ]);
    const outVideoPath = path.join(tmpDir, "out", "final.mp4");
    const waitRes = await runCliProcess(
      ["wait", "100000000000001", "--interval", "0.02", "--timeout", "10", "--out", outVideoPath],
      env
    );
    gw.clearQuerySequence();
    assert.equal(waitRes.code, 0, `wait failed: ${waitRes.stderr}`);
    assert.equal(waitRes.stdoutJson.ok, true);
    assert.equal(waitRes.stdoutJson.status, "succeeded");
    assert.equal(waitRes.stdoutJson.polls, 3);
    assert.equal(waitRes.stdoutJson.output_path, outVideoPath);
    assert.equal(waitRes.stdoutJson.bytes, mockMp4.length);
    assert.ok(fs.existsSync(outVideoPath), "Downloaded MP4 file must exist");
    const downloadedSha = crypto.createHash("sha256").update(fs.readFileSync(outVideoPath)).digest("hex");
    assert.equal(downloadedSha, mockMp4Sha, "Downloaded MP4 bytes must match mock CDN output exactly");

    // 7b. wait failure, cancelled, and timeout cases
    gw.setQuerySequence([(id) => ({ task: { id, status: "failed", fail_reason: "content policy" } })]);
    const waitFailRes = await runCliProcess(["wait", "task-fail-1", "--interval", "0.02", "--timeout", "5"], env);
    gw.clearQuerySequence();
    assert.notEqual(waitFailRes.code, 0);
    assert.equal(waitFailRes.stderrJson.code, "TASK_FAILED");
    assert.equal(waitFailRes.stderrJson.status, "failed");

    gw.setQuerySequence([(id) => ({ task: { id, status: "cancelled" } })]);
    const waitCancelRes = await runCliProcess(["wait", "task-cancel-1", "--interval", "0.02", "--timeout", "5"], env);
    gw.clearQuerySequence();
    assert.notEqual(waitCancelRes.code, 0);
    assert.equal(waitCancelRes.stderrJson.code, "TASK_CANCELLED");

    gw.setQuerySequence([(id) => ({ task: { id, status: "running" } })]);
    const waitTimeoutRes = await runCliProcess(["wait", "task-slow-1", "--interval", "0.03", "--timeout", "0.09"], env);
    gw.clearQuerySequence();
    assert.notEqual(waitTimeoutRes.code, 0);
    assert.equal(waitTimeoutRes.stderrJson.code, "WAIT_TIMEOUT");

    // 8. cancel
    const cancelRes = await runCliProcess(["cancel", "100000000000001"], env);
    assert.equal(cancelRes.code, 0, `cancel failed: ${cancelRes.stderr}`);
    assert.equal(cancelRes.stdoutJson.ok, true);
    assert.equal(cancelRes.stdoutJson.action, "cancelled");
    assert.equal(cancelRes.stdoutJson.status, "cancelled");
    const cancelReq = gw.captured[gw.captured.length - 1];
    assert.equal(cancelReq.method, "DELETE");
    assert.equal(cancelReq.url, "/g/minimax/v2/video_generation/100000000000001");

    // 9. Gateway & upstream error handling
    gw.pushOverride({ status: 403, body: { error: "secret_grant_not_authorized" } });
    const grantErrRes = await runCliProcess(["query", "100000000000001"], env);
    assert.notEqual(grantErrRes.code, 0);
    assert.equal(grantErrRes.stderrJson.code, "GRANT_NOT_AUTHORIZED");
    assert.equal(grantErrRes.stderrJson.gatewayError, "secret_grant_not_authorized");

    gw.pushOverride({
      status: 401,
      body: { type: "error", error: { type: "authorized_error", message: "invalid api key" }, request_id: "req-401" }
    });
    const authErrRes = await runCliProcess(["query", "100000000000001"], env);
    assert.notEqual(authErrRes.code, 0);
    assert.equal(authErrRes.stderrJson.code, "UPSTREAM_API_ERROR");
    assert.equal(authErrRes.stderrJson.upstreamStatus, 401);
    assert.equal(authErrRes.stderrJson.request_id, "req-401");
    assert.ok(String(authErrRes.stderrJson.hint || "").includes("rotate"));

    gw.pushOverride({ status: 200, body: { file: null, base_resp: { status_code: 2013, status_msg: "bad format" } } });
    const baseRespErrRes = await runCliProcess(["upload", sampleImgPath], env);
    assert.notEqual(baseRespErrRes.code, 0);
    assert.equal(baseRespErrRes.stderrJson.code, "UPSTREAM_API_ERROR");
    assert.equal(baseRespErrRes.stderrJson.upstreamCode, 2013);

    gw.pushOverride({ redirectTo: "https://evil.example.com/steal" });
    const redirErrRes = await runCliProcess(["query", "100000000000001"], env);
    assert.notEqual(redirErrRes.code, 0);
    assert.equal(redirErrRes.stderrJson.code, "UPSTREAM_REDIRECT_BLOCKED");

    // 10. Loopback gateway works even when HTTP_PROXY is broken and NO_PROXY is empty
    const proxyImmuneRes = await runCliProcess(["query", "100000000000001"], {
      ...env,
      HTTP_PROXY: "http://127.0.0.1:1",
      HTTPS_PROXY: "http://127.0.0.1:1",
      NO_PROXY: ""
    });
    assert.equal(proxyImmuneRes.code, 0, `Loopback request should bypass broken proxy: ${proxyImmuneRes.stderr}`);

    // Final invariant check across EVERY captured gateway request
    assert.ok(gw.captured.length >= 15, `Expected at least 15 gateway requests, saw ${gw.captured.length}`);
    for (const req of gw.captured) {
      assert.ok(req.url.startsWith("/g/minimax/"), `Gateway request must start with /g/minimax/: ${req.url}`);
      assert.equal(req.headers.authorization, undefined, "Gateway request must NOT carry Authorization header");
    }

    console.log(
      `[skills/minimax-video/verify] All verification tests passed (${gw.captured.length} gateway calls verified).`
    );
  } finally {
    await new Promise((resolve) => gw.server.close(resolve));
    await new Promise((resolve) => cdn.server.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error("[skills/minimax-video/verify] FAILED:", err);
  process.exit(1);
});
