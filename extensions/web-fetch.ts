import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "fs";
import { join } from "path";

const CRAWL_ROOT = "/home/devansh/.pi/web-fetch-crawl";

/**
 * Web Fetch Extension
 *
 * Fetches a URL and returns either raw HTML or extracted text content.
 * Only works on HTML/text pages — never downloads files or calls APIs.
 *
 * Usage:
 *   web_fetch(url: "...", extract: "html" | "text")              — fetch a single URL
 *   web_fetch(mode: "crawl", url: "...", crawlDepth: 2)          — crawl a site
 */

// --- HTML-to-text helpers ---

function stripHtml(html: string): string {
  return html
    .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, " ")
    .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, " ")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(
      /<\/?(p|div|h[1-6]|tr|li|section|article|header|footer|nav|main)[^>]*>/gi,
      "\n",
    )
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&apos;/g, "'")
    .replace(/&ldquo;/g, '"')
    .replace(/&rdquo;/g, '"')
    .replace(/&lsquo;/g, "'")
    .replace(/&rsquo;/g, "'")
    .replace(/&mdash;/g, "—")
    .replace(/&ndash;/g, "-")
    .replace(/\n+/g, "\n")
    .replace(/ {3,}/g, "  ")
    .replace(/\n +\n/g, "\n\n")
    .trim();
}

function extractTextFromHtml(html: string): string {
  const charsetMatch = html.match(
    /<meta[^>]*charset=["']?([^"'>\s]+)["']?[^>]*>/i,
  );
  let text = html;
  if (charsetMatch) {
    try {
      const encoding =
        charsetMatch[1].toLowerCase() === "utf-8"
          ? "utf-8"
          : charsetMatch[1];
      const decoder = new TextDecoder(encoding, { fatal: false });
      const encoder = new TextEncoder();
      text = decoder.decode(encoder.encode(html));
    } catch {
      // fall through
    }
  }
  return stripHtml(text);
}

// --- Fetch logic ---

interface FetchResult {
  url: string;
  statusCode: number;
  contentType: string;
  contentLength: number;
  content: string;
}

async function fetchUrl(
  url: string,
  extract: "html" | "text",
): Promise<FetchResult> {
  const response = await fetch(url);
  const rawContentType = response.headers.get("content-type") || "";
  const contentLength = response.headers.get("content-length");
  
  // If content-type is missing/empty, default to text/html
  const contentType = rawContentType || "text/html";

  const allowedTypes = [
    "text/html",
    "application/xhtml+xml",
    "text/plain",
    "text/xml",
    "application/xml",
    "text/x-markdown",
    "text/markdown",
    "application/json",
  ];
  const mainType = contentType.split(";")[0].trim().toLowerCase();
  if (!allowedTypes.includes(mainType)) {
    throw new Error(
      `Unsupported content type: ${contentType}. This tool only fetches HTML/text pages.`,
    );
  }

  const body = await response.text();

  if (response.status >= 400) {
    let summary = body;
    if (extract === "text") {
      summary = stripHtml(body).slice(0, 500);
    }
    throw new Error(
      `HTTP ${response.status} ${response.statusText} for ${url}\n\nPage content:\n${summary}`,
    );
  }

  let finalUrl = response.url;
  if (
    response.status === 301 ||
    response.status === 302 ||
    response.status === 307
  ) {
    const redirectUrl = response.headers.get("location");
    if (redirectUrl) {
      let followCount = 0;
      let currentUrl = redirectUrl;
      while (followCount < 5 && currentUrl.startsWith("https://")) {
        followCount++;
        const redirectResp = await fetch(currentUrl);
        if (redirectResp.status >= 400) {
          throw new Error(
            `HTTP ${redirectResp.status} ${redirectResp.statusText} for ${currentUrl}\n\nPage content:\n${stripHtml(await redirectResp.text()).slice(0, 500)}`,
          );
        }
        finalUrl = redirectResp.url;
        if (
          redirectResp.status === 301 ||
          redirectResp.status === 302 ||
          redirectResp.status === 307
        ) {
          const nextLocation = redirectResp.headers.get("location");
          if (!nextLocation) break;
          currentUrl = nextLocation;
        } else {
          const body2 = await redirectResp.text();
          return {
            url: finalUrl,
            statusCode: redirectResp.status,
            contentType: redirectResp.headers.get("content-type") || "",
            contentLength: parseInt(contentLength || "0", 10),
            content:
              extract === "html" ? body2 : extractTextFromHtml(body2),
          };
        }
      }
    }
  }

  const content =
    extract === "html" ? body : extractTextFromHtml(body);

  return {
    url: finalUrl,
    statusCode: response.status,
    contentType: contentType,
    contentLength: body.length,
    content,
  };
}

// --- Crawl helpers ---

interface CrawlManifest {
  sessionId: string;
  sessionDir: string; // absolute path to the crawl results folder
  startUrl: string;
  depth: number;
  scope: "domain" | "path";
  pathPrefix: string | null;
  maxPages: number;
  rateLimitMs: number;
  pagesCrawled: number;
  files: Record<string, string>; // filename → URL
}

function sanitizeDomain(domain: string): string {
  return domain.replace(/\./g, "_");
}

function sanitizePath(url: string): string {
  try {
    const u = new URL(url);
    let path = u.pathname.replace(/\//g, "__");
    // remove trailing __
    path = path.replace(/__+$/, "");
    // sanitize query params
    if (u.search) {
      const qs = u.search
        .replace(/^\?/, "")
        .replace(/[&=]/g, "_")
        .replace(/\./g, "_");
      path = path + "_" + qs;
    }
    // clean up multiple __
    path = path.replace(/_+/, "_");
    return path || "index";
  } catch {
    return "unknown";
  }
}

function createSessionDir(startUrl: string): {
  sessionId: string;
  sessionDir: string;
} {
  const domain = new URL(startUrl).hostname.replace(/\./g, "-");
  const timestamp = new Date()
    .toISOString()
    .replace(/[:.]/g, "-")
    .slice(0, 19);
  const sessionId = `${timestamp}-${domain}`;
  const sessionDir = join(CRAWL_ROOT, sessionId);
  mkdirSync(sessionDir, { recursive: true });
  return { sessionId, sessionDir };
}

function saveHtml(
  sessionDir: string,
  url: string,
  html: string,
): string {
  const filename = `${sanitizeDomain(new URL(url).hostname)}__${sanitizePath(url)}.html`;
  const filepath = join(sessionDir, filename);
  writeFileSync(filepath, html, "utf-8");
  return filename;
}

function saveText(
  sessionDir: string,
  url: string,
  html: string,
): string {
  const filename = `${sanitizeDomain(new URL(url).hostname)}__${sanitizePath(url)}.txt`;
  const filepath = join(sessionDir, filename);
  const text = extractTextFromHtml(html);
  writeFileSync(filepath, text, "utf-8");
  return filename;
}

function findCachedUrl(url: string): { sessionDir: string; filename: string } | null {
  if (!existsSync(CRAWL_ROOT)) return null;
  const sessions = readdirSync(CRAWL_ROOT).filter((f) =>
    existsSync(join(CRAWL_ROOT, f, "manifest.json")),
  );
  const targetUrl = new URL(url).href;
  for (const session of sessions) {
    const manifestPath = join(CRAWL_ROOT, session, "manifest.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf-8")) as CrawlManifest;
    for (const [filename, origUrl] of Object.entries(manifest.files)) {
      if (new URL(origUrl).href === targetUrl) {
        return { sessionDir: join(CRAWL_ROOT, session), filename };
      }
    }
  }
  return null;
}

function extractContentLinks(html: string, baseUrl: string): string[] {
  const links: string[] = [];
  
  // Match <a> tags inside article, main, section, nav, or elements with content/article/post/sidebar classes
  const tagRegex =
    /<(article|main|section|nav|aside)[^>]*>([\s\S]*?)<\/\1>/gi;
  const classRegex =
    /<[^>]*class=["'][^"']*?(content|article|post|sidebar|nav|menu|navigation)[^"']*?["'][^>]*>([\s\S]*?)<\/[^>]*>/gi;

  function extractFrom(html: string): void {
    // Handle both quoted and unquoted href attributes (e.g. href=./Start or href="./Start")
    const aRegex = /<a\s[^>]*href=(?:"([^"]*)"|'([^']*)'|([^\s>]+))["']?[\s>]/gi;
    let match;
    let count = 0;
    while ((match = aRegex.exec(html)) !== null) {
      count++;
      const href = match[1] || match[2] || match[3];
      if (!href) continue;
      try {
        const absolute = new URL(href, baseUrl).href;
        links.push(absolute);
      } catch {
        // skip invalid URLs
      }
    }
  }

  let m;
  while ((m = tagRegex.exec(html)) !== null) {
    extractFrom(m[2]);
  }

  m = null;
  while ((m = classRegex.exec(html)) !== null) {
    extractFrom(m[2]);
  }

  // Fallback: if no links found via structured matching, do a blanket search for <a href=...> in the entire HTML
  if (links.length === 0) {
    const blanketRegex = /<a\s[^>]*href=(?:"([^"]*)"|'([^']*)'|([^\s>]+))["']?[\s>]/gi;
    let blanketMatch;
    while ((blanketMatch = blanketRegex.exec(html)) !== null) {
      const href = blanketMatch[1] || blanketMatch[2] || blanketMatch[3];
      if (!href) continue;
      try {
        const absolute = new URL(href, baseUrl).href;
        links.push(absolute);
      } catch {
        // skip invalid URLs
      }
    }
  }

  return [...new Set(links)];
}

function isInScope(url: string, startUrl: string, scope: string, pathPrefix: string | null): boolean {
  const start = new URL(startUrl);
  const target = new URL(url);

  if (scope === "domain") {
    return target.hostname === start.hostname;
  }

  // scope === "path"
  const prefix = pathPrefix || start.pathname;
  return target.pathname.startsWith(prefix);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function listSessions(): string[] {
  if (!existsSync(CRAWL_ROOT)) return [];
  return readdirSync(CRAWL_ROOT).filter((f) =>
    existsSync(join(CRAWL_ROOT, f, "manifest.json")),
  );
}

// --- Extension ---

export default function (pi: ExtensionAPI) {
  pi.registerTool({
    name: "web_fetch",
    label: "Web Fetch",
    description:
      "Fetch a URL from the web and return its content (HTTPS only). " +
      "Supports single-page fetch, multi-page crawl, and session cleanup.",
    parameters: Type.Object({
      mode: Type.Optional(
        Type.Enum(
          {
            fetch: "fetch",
            crawl: "crawl",
          } as const,
          { description: "Operation mode: 'fetch' (default) or 'crawl'" },
        ),
      ),
      url: Type.Optional(
        Type.String({
          description:
            "The full URL to fetch (must start with https://). Required for fetch/crawl modes.",
        }),
      ),
      extract: Type.Optional(
        Type.Enum(
          {
            html: "html",
            text: "text",
          } as const,
          { description: "Extraction mode: 'html' for raw HTML, 'text' for readable text (strips tags, scripts, styles)" },
        ),
      ),
      crawlDepth: Type.Optional(
        Type.Number({
          description:
            "How deep to follow links from the starting page. Default: 1",
          minimum: 1,
        }),
      ),
      scope: Type.Optional(
        Type.Enum(
          {
            domain: "domain",
            path: "path",
          } as const,
          { description: "Crawl scope: 'domain' (same hostname) or 'path' (same URL path prefix)" },
        ),
      ),
      pathPrefix: Type.Optional(
        Type.String({
          description:
            "When scope=path, the URL path prefix to stay under (e.g. /docs/). Auto-detected from start URL if omitted.",
        }),
      ),
      rateLimitMs: Type.Optional(
        Type.Number({
          description:
            "Delay in ms between requests. Default: 500",
          minimum: 0,
        }),
      ),
      maxPages: Type.Optional(
        Type.Number({
          description:
            "Hard cap on total pages crawled. Default: 100",
          minimum: 1,
        }),
      ),
    }),
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      // --- Crawl mode ---
      if (params.mode === "crawl") {
        const url = params.url;
        if (!url) {
          return {
            content: [
              {
                type: "text",
                text: "Error: 'url' is required for crawl mode.",
              },
            ],
            details: { isError: true },
          };
        }

        if (!url.startsWith("https://")) {
          return {
            content: [
              {
                type: "text",
                text: `Error: URL must start with https://. Got: ${url}`,
              },
            ],
            details: { isError: true },
          };
        }

        const depth = params.crawlDepth ?? 1;
        const scope = params.scope ?? "domain";
        const pathPrefix = params.pathPrefix ?? null;
        const rateLimit = params.rateLimitMs ?? 500;
        const maxPages = params.maxPages ?? 100;

        const { sessionId, sessionDir } = createSessionDir(url);
        const manifest: CrawlManifest = {
          sessionId,
          sessionDir: sessionDir,
          startUrl: url,
          depth,
          scope,
          pathPrefix,
          maxPages,
          rateLimit,
          pagesCrawled: 0,
          files: {},
        };

        const visited = new Set<string>();
        const queue: { url: string; currentDepth: number }[] = [
          { url, currentDepth: 1 },
        ];

        let pagesCrawled = 0;
        let iteration = 0;

        while (queue.length > 0 && pagesCrawled < maxPages) {
          iteration++;
          if (signal?.aborted) {
            break;
          }

          const { url: currentUrl, currentDepth } = queue.shift()!;
          const normalized = new URL(currentUrl).href;

          if (visited.has(normalized)) {
            continue;
          }
          visited.add(normalized);

          const inScope = isInScope(currentUrl, url, scope, pathPrefix);
          if (!inScope) {
            continue;
          }

          try {
            const result = await fetchUrl(currentUrl, "html");
            const htmlFilename = saveHtml(sessionDir, currentUrl, result.content);
            const txtFilename = saveText(sessionDir, currentUrl, result.content);
            // Only publish TXT to manifest — HTML stays hidden for link scanning
            manifest.files[txtFilename] = result.url;
            manifest.pagesCrawled = ++pagesCrawled;

            if (currentDepth < depth) {
              const links = extractContentLinks(result.content, currentUrl);
              for (const link of links) {
                const linkNormalized = new URL(link).href;
                const alreadyVisited = visited.has(linkNormalized);
                const wouldExceed = pagesCrawled >= maxPages;
                if (!alreadyVisited && !wouldExceed) {
                  queue.push({ url: link, currentDepth: currentDepth + 1 });
                }
              }
            }

            if (rateLimit > 0 && queue.length > 0) {
              await sleep(rateLimit);
            }
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            console.warn(`Crawl failed for ${currentUrl}: ${msg}`);
          }
        }

        // Write manifest
        const manifestPath = join(sessionDir, "manifest.json");
        writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), "utf-8");

        // Build file listing for the agent
        const fileLines = Object.entries(manifest.files)
          .sort((a, b) => a[0].localeCompare(b[0]))
          .map(([file, origUrl]) => `  ${file.padEnd(45)} → ${origUrl}`)
          .join("\n");

        return {
          content: [
            {
              type: "text",
              text: [
                `Crawl complete! Session: ${sessionId}`,
                "",
                `=== CRAWL DIRECTORY ===`,
                `ALL .txt files are in: ${sessionDir}`,
                `=== END DIRECTORY ===`,
                "",
                `Saved ${manifest.pagesCrawled} page(s).`,
                `The manifest.json maps saved .txt filenames to their original URLs.`,
                `Use the "read" tool to open any .txt file from the crawl directory.`,
                `HTML files are also saved (hidden from manifest) for link scanning.`,
                `NOTE: Crawl data is saved at ${sessionDir}. You'll need to delete it manually when done.`,
                "",
                `Files available (readable .txt):`,
                fileLines,
                "",

              ].join("\n"),
            },
          ],
        };
      }

      // --- Default: single fetch mode ---
      const url = params.url;
      if (!url) {
        return {
          content: [
            {
              type: "text",
              text: "Error: 'url' is required. Specify a URL to fetch.",
            },
          ],
          details: { isError: true },
        };
      }

      if (!url.startsWith("https://")) {
        return {
          content: [
            {
              type: "text",
              text: `Error: URL must start with https://. Got: ${url}`,
            },
          ],
          details: { isError: true },
        };
      }

      if (signal?.aborted) {
        return {
          content: [{ type: "text", text: "Fetch was cancelled." }],
          details: { isError: true },
        };
      }

      // Ask for permission before fetching in single mode
      const confirmed = await ctx.ui.confirm(
        "Web Fetch",
        `Fetch URL:\n${url}\n\nProceed?`
      );
      if (!confirmed) {
        return {
          content: [{ type: "text", text: `Fetch cancelled by user for: ${url}` }],
          details: { isError: true },
        };
      }

      // Check if URL is already cached in any crawl session
      const cached = findCachedUrl(url);
      if (cached) {
        const cachedPath = join(cached.sessionDir, cached.filename);
        const cachedContent = readFileSync(cachedPath, "utf-8");
        const contentType = cached.filename.endsWith(".txt") ? "text/plain" : "text/html";
        return {
          content: [
            {
              type: "text",
              text: [
                `[cached] URL: ${url}`,
                `Status: 200`,
                `Content-Type: ${contentType}`,
                `Size: ${cachedContent.length.toLocaleString()} characters`,
                `Source: crawl session ${cached.sessionDir.split("/").pop()}`,
                `---`,
                cachedContent,
              ].join("\n"),
            },
          ],
        };
      }

      try {
        const result = await fetchUrl(url, params.extract ?? "html");

        const truncated =
          result.content.length > 10000
            ? result.content.slice(0, 10000) +
              `\n\n... (truncated, ${result.content.length} total chars)`
            : result.content;

        return {
          content: [
            {
              type: "text",
              text: [
                `URL: ${result.url}`,
                `Status: ${result.statusCode}`,
                `Content-Type: ${result.contentType}`,
                `Size: ${result.contentLength.toLocaleString()} characters`,
                `---`,
                truncated,
              ].join("\n"),
            },
          ],
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          content: [
            {
              type: "text",
              text: `Error fetching ${url}:\n\n${message}`,
            },
          ],
          details: { isError: true },
        };
      }
    },
  });
}
