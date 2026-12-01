import { MediaKind, MediaResult } from "./mediaClient.js";

export function formatMediaResults(kind: MediaKind, results: MediaResult[]): string {
  return results.map((result, index) => {
    const lines = [`Result ${index + 1}`];
    if (result.title) lines.push(`Title: ${result.title}`);
    if (result.url) lines.push(`${kind === "image" ? "Image URL" : "Watch URL"}: ${result.url}`);
    if (result.publishedAt) lines.push(`Published: ${result.publishedAt}`);
    if (result.width != null && result.height != null) lines.push(`Size: ${result.width} x ${result.height}`);
    if (kind === "image") {
      if (result.hostPageUrl) lines.push(`Source Page: ${result.hostPageUrl}`);
      if (result.alt) lines.push(`Alt: ${result.alt}`);
    } else {
      if (result.siteName) lines.push(`Site: ${result.siteName}`);
      if (result.summary) lines.push(`Summary: ${result.summary}`);
      if (result.description) lines.push(`Description: ${result.description}`);
      if (result.durationSeconds != null) lines.push(`Duration: ${result.durationSeconds} seconds`);
      if (result.embeddingUrl) lines.push(`Embed URL: ${result.embeddingUrl}`);
    }
    return lines.join("\n");
  }).join("\n\n---\n\n");
}

export function emptyMediaResults(kind: MediaKind): string {
  return `No ${kind} results found. Please try a different query.`;
}
