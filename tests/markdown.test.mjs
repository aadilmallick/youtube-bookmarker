import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import path from "node:path";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

const require = createRequire(import.meta.url);
const md = require(path.resolve(process.env.TEST_BUILD_DIR || "/tmp/yb-test-build", "markdown.cjs"));
const { MarkdownRenderer, sanitizeMarkdownUrl } = md;

describe("sanitizeMarkdownUrl", () => {
  test("allows http, https, mailto, and safe raster data images", () => {
    assert.equal(sanitizeMarkdownUrl("https://example.com/a", "a", "href"), "https://example.com/a");
    assert.equal(sanitizeMarkdownUrl("http://example.com", "a", "href"), "http://example.com");
    assert.equal(sanitizeMarkdownUrl("mailto:test@example.com", "a", "href"), "mailto:test@example.com");
    assert.equal(
      sanitizeMarkdownUrl("data:image/png;base64,iVBORw0KGgo=", "img", "src"),
      "data:image/png;base64,iVBORw0KGgo="
    );
    assert.equal(sanitizeMarkdownUrl("mailto:test@example.com", "img", "src"), null);
    assert.equal(
      sanitizeMarkdownUrl("data:image/png;base64,iVBORw0KGgo=", "a", "href"),
      null
    );
  });

  test("rejects relative, protocol-relative, anchor, javascript:, vbscript:, and unsafe data: URLs", () => {
    assert.equal(sanitizeMarkdownUrl("//evil.com/phish", "a", "href"), null);
    assert.equal(sanitizeMarkdownUrl("/docs/intro", "a", "href"), null);
    assert.equal(sanitizeMarkdownUrl("./rel", "a", "href"), null);
    assert.equal(sanitizeMarkdownUrl("../up", "a", "href"), null);
    assert.equal(sanitizeMarkdownUrl("options.html", "a", "href"), null);
    assert.equal(sanitizeMarkdownUrl("#section-1", "a", "href"), null);
    assert.equal(sanitizeMarkdownUrl("javascript:alert(1)", "a", "href"), null);
    assert.equal(sanitizeMarkdownUrl("JaVaScRiPt:alert(1)", "a", "href"), null);
    assert.equal(sanitizeMarkdownUrl("vbscript:msgbox(1)", "a", "href"), null);
    assert.equal(sanitizeMarkdownUrl("data:text/html,<script>alert(1)</script>", "a", "href"), null);
    assert.equal(sanitizeMarkdownUrl("data:image/svg+xml;base64,PHN2Zz4=", "img", "src"), null);
    assert.equal(sanitizeMarkdownUrl("data:image/svg+xml;base64,PHN2Zz4=", "a", "href"), null);
  });
});

describe("MarkdownRenderer", () => {
  test("renders dark-mode GFM elements cleanly without heading IDs", () => {
    const sample = [
      "# edit-dialog-title",
      "",
      "Some **bold**, *italic*, ~~strike~~, and `inline()`.",
      "",
      "- Item A",
      "- [x] Done task",
      "- [ ] Open task",
      "",
      "| Key | Val |",
      "| --- | --- |",
      "| foo | bar |",
      "",
      "```ts",
      "const x = 42;",
      "```",
      "",
      "[Docs](https://example.com/docs)",
    ].join("\n");

    const html = renderToStaticMarkup(
      React.createElement(MarkdownRenderer, { content: sample, compact: true })
    );

    assert.match(html, /class="markdown-body gh-dark is-compact"/);
    assert.match(html, /<h1>edit-dialog-title<\/h1>/);
    assert.doesNotMatch(html, /id="edit-dialog-title"/);
    assert.match(html, /<strong>bold<\/strong>/);
    assert.match(html, /<em>italic<\/em>/);
    assert.match(html, /<del>strike<\/del>/);
    assert.match(html, /<code>inline\(\)<\/code>/);
    assert.match(html, /<input type="checkbox" disabled="" readonly="" tabindex="-1" checked=""\/>/);
    assert.match(html, /<table>/);
    assert.match(html, /<th>Key<\/th>/);
    assert.match(html, /<td>bar<\/td>/);
    assert.match(html, /<pre><code class="[^"]*\blanguage-ts\b[^"]*">const x = 42;<\/code><\/pre>/);
    assert.match(html, /<a href="https:\/\/example\.com\/docs" target="_blank" rel="noopener noreferrer">Docs<\/a>/);
  });

  test("neutralizes raw HTML tags, javascript: links, and relative extension links", () => {
    const payload = [
      '<script>alert("xss")</script>',
      '<img src="x" onerror="alert(1)" />',
      "[click me](javascript:alert(1))",
      "[docs](/docs/intro)",
    ].join("\n\n");

    const html = renderToStaticMarkup(
      React.createElement(MarkdownRenderer, { content: payload })
    );

    assert.doesNotMatch(html, /<script\b/i);
    assert.doesNotMatch(html, /<img\b/i);
    assert.doesNotMatch(html, /href="javascript:/i);
    assert.doesNotMatch(html, /href="\/docs\/intro"/i);
    assert.match(html, /&lt;script&gt;/i);
    assert.match(html, /&lt;img /i);
    assert.match(html, /<span>click me<\/span>/);
    assert.match(html, /<span>docs<\/span>/);
  });
});
