---
name: firecrawl
description: Search the web and scrape clean markdown content using Firecrawl.
---

# Firecrawl Web Search & Markdown Scrape

Use the `firecrawl` internal service via the `services` tool for fast lightweight web search (`POST /search`) and on-demand full-page Markdown reading (`POST /scrape`). The service authenticates through the global `firecrawl` secret grant (`LXBOT_SECRET_GATEWAY`, `/g/firecrawl/...`) without holding plaintext credentials.

The service calls Firecrawl `POST /v2/search` (web results only) and `POST /v2/scrape`. Keep using the **unversioned internal paths** below. Both return `ok`, `count` and a `results` array (`data` is an alias). Read `results` once, not the upstream `data.web` structure. Each item contains `title`, `url`, `description` and, when requested and available, `markdown`.

## Recommended Workflow

1. **Step 1 — Fast Lightweight Search (`POST /search`)**:
   By default, `/search` runs in lightweight mode (`scrape: false`), returning only compact `title`, `url`, and `description` snippets (a few hundred characters total) with low latency.
2. **Step 2 — Deep Read Target Page (`POST /scrape`)**:
   Pick the most relevant URL(s) from the search results and call `POST /scrape` to fetch clean main-content Markdown (default cap `6000` chars, customizable up to `20000`).
   *(Alternatively, pass `"scrape": true` directly in `POST /search` when you need full Markdown for all search results in one call.)*

---

## 1. Health & Configuration Check (`GET /health`)

```json
{
  "action": "request",
  "name": "firecrawl",
  "request": {
    "method": "GET",
    "path": "/health"
  }
}
```

Response (`200 OK`):

```json
{
  "ok": true,
  "status": "healthy",
  "service": "firecrawl",
  "configured": true,
  "grant": "firecrawl",
  "defaults": {
    "search_path": "/v2/search",
    "scrape_path": "/v2/scrape",
    "limit": 5,
    "scrape": false,
    "max_markdown_chars": 6000
  }
}
```

---

## 2. Web Search (`POST /search`)

### A. Default Lightweight Search (`scrape: false`)

```json
{
  "action": "request",
  "name": "firecrawl",
  "request": {
    "method": "POST",
    "path": "/search",
    "body": "{\"query\":\"Firecrawl API documentation\",\"limit\":5}"
  }
}
```

### B. Search with Full Markdown (`scrape: true`)

```json
{
  "action": "request",
  "name": "firecrawl",
  "request": {
    "method": "POST",
    "path": "/search",
    "body": "{\"query\":\"Firecrawl API documentation\",\"limit\":3,\"scrape\":true,\"max_markdown_chars\":6000}"
  }
}
```

### `/search` Request Parameters

| Field | Type | Required | Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `query` | `string` | Yes | - | Search query string (non-empty, max 500 characters in v2). |
| `limit` | `number` | No | `5` | Number of results to return (`1` to `20`). |
| `scrape` | `boolean` | No | `false` | Default `false` returns only `title`, `url`, and `description`. Set `true` to scrape main-content Markdown for each result. |
| `max_markdown_chars` | `number` | No | `6000` | Max Markdown characters per item when `scrape: true` (capped at `20000`). Adds `markdownTruncated: true` when truncated. |
| `tbs` | `string` | No | - | Time filter (e.g., `"qdr:h"`, `"qdr:d"`, `"qdr:w"`, `"qdr:m"`, `"qdr:y"`). |
| `location` | `string` | No | - | Optional location name (e.g., `"Germany"`, `"San Francisco,California,United States"`). |
| `lang` | `string` | No | - | Legacy language hint, forwarded for compatibility but not a documented v2 filter. Use keywords in the desired language. |
| `country` | `string` | No | - | Optional ISO country code (e.g., `"US"`, `"CN"`); lowercase is accepted. |

---

## 3. Single-Page Deep Read (`POST /scrape`)

Fetch clean main-content Markdown from a specific webpage URL via Firecrawl `/v2/scrape`:

```json
{
  "action": "request",
  "name": "firecrawl",
  "request": {
    "method": "POST",
    "path": "/scrape",
    "body": "{\"url\":\"https://docs.firecrawl.dev/introduction\",\"max_markdown_chars\":6000}"
  }
}
```

### `/scrape` Request Parameters

| Field | Type | Required | Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `url` | `string` | Yes | - | Target HTTP/HTTPS webpage URL to scrape. |
| `max_markdown_chars` | `number` | No | `6000` | Maximum Markdown characters to return (`1` to `20000`). |
| `onlyMainContent` | `boolean` | No | `true` | Extract main article/body content and strip navigation/footer noise. |
| `waitFor` | `number` | No | - | Optional wait time in milliseconds for dynamic page rendering. |

---

## Error Codes

- `400 INVALID_QUERY` / `INVALID_URL` / `INVALID_JSON`: Missing or invalid `query` / `url` (including queries over 500 characters), or malformed JSON request body.
- `412 GATEWAY_NOT_CONFIGURED`: Outbound secret gateway is not available for the `firecrawl` grant. Inspect grants with `secret_grants(action: "list")` or rotate with `secret_grants(action: "rotate", name: "firecrawl")`.
- `502 UPSTREAM_API_ERROR` / `UPSTREAM_REQUEST_FAILED`: Upstream Firecrawl API returned an error or could not be reached.
- `502 UPSTREAM_INVALID_DATA` / `UPSTREAM_INVALID_JSON`: Unexpected Firecrawl response. A valid search with no matches returns `200` and `results: []`.
