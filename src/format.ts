/**
 * 扁平输出：对齐 Exa web_search_exa（决策 21，DESIGN.md §3.4）。
 * 每条结果一个文本块，结果间以 `---` 分隔；缺失字段省略对应行。
 */

import { AteveSearchResult } from "./types.js";

export function formatResults(results: AteveSearchResult[]): string {
  return results
    .map((r) => {
      const lines: string[] = [];
      if (r.title) lines.push(`Title: ${r.title}`);
      lines.push(`URL: ${r.url}`);
      if (r.publishedDate) lines.push(`Published: ${r.publishedDate}`);
      if (r.author) lines.push(`Author: ${r.author}`);
      if (r.snippet) lines.push(`Snippet: ${r.snippet}`);
      if (r.highlights?.length) lines.push(`Highlights:\n${r.highlights.map(text => `- ${text}`).join("\n")}`);
      return lines.join("\n");
    })
    .join("\n\n---\n\n");
}

export const EMPTY_RESULTS_TEXT =
  "No search results found. Please try a different query.";
