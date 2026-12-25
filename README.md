# Ateve MCP Server

Use Ateve from an MCP client to search the web, images, and videos, fetch page content, and run structured evaluations.

## Connect to the hosted server

Use `https://mcp.ateve.ai/mcp` with a client that supports Streamable HTTP. The hosted endpoint supports keyless trial access (subject to usage limits). For higher limits and full tool access, get a free API key at [app.ateve.ai/mcp-keys](https://app.ateve.ai/mcp-keys) and set `Authorization: Bearer YOUR_ATEVE_API_KEY` in your client. See the [MCP documentation](https://docs.ateve.ai/get-started/mcp) for client-specific setup and OAuth support.

## Run from source

Build the server with Node.js 22 or later.

```sh
npm ci
npm run build
```

### Stdio

Configure your MCP client to run `node /absolute/path/to/ateve-mcp/dist/index.js` with `ATEVE_API_KEY` set in the process environment. Use the client's private settings or credential store to supply the key.

### Streamable HTTP

Run `npm run http` and point your MCP client to `http://127.0.0.1:3081/mcp`. The client sends its API key in the `Authorization` header. Set `ATEVE_MCP_HTTP_PORT` to use a different port.

The container image runs the same HTTP server.

```sh
docker build -t ateve-mcp .
docker run --rm -p 127.0.0.1:3081:3081 ateve-mcp
```

Both modes use `https://api.ateve.ai` by default. `.env.example` shows the local configuration options. To load a local `.env` file yourself, run `node --env-file=.env dist/index.js`, with `--http` appended if needed.

## Tools

| Tool | Use |
| --- | --- |
| `ateve_web_search` | Find web pages with source URLs, snippets, and optional highlights. |
| `ateve_image_search` | Find images and their source pages. |
| `ateve_video_search` | Find videos and their watch pages. |
| `ateve_fetch` | Read a page title and Markdown content from a known URL. |
| `ateve_jev` | Evaluate structured choice, score, or yes/no questions. |

### Breaking changes in 0.4.0

Tool names were aligned under the `ateve_` prefix. If your client allowlists, prompts, or scripts reference the 0.3.x tool names, update them as follows:

- `ateve_images_search` -> `ateve_image_search`
- `ateve_videos_search` -> `ateve_video_search`
- `fetch` -> `ateve_fetch`
- `jev` -> `ateve_jev`

Run `npm test` for the regression suite. It uses local fixtures and mock responses and requires no Ateve credentials.

## License

Apache-2.0. See [LICENSE](LICENSE).
