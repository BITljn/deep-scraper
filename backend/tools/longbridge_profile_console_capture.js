/*
 * Longbridge profile post capture helper.
 *
 * Usage:
 * 1. Open https://longbridge.com/zh-CN/profiles/3090/original in a logged-in browser.
 * 2. Open DevTools Console.
 * 3. Paste this whole file and press Enter.
 * 4. For resume capture, run:
 *      await LongbridgeProfileCapture.loadPreviousFile()
 *      await LongbridgeProfileCapture.start()
 *
 * Quick small test:
 *      await LongbridgeProfileCapture.start({ maxScrolls: 5, idleRounds: 2 })
 *
 * Normal capture:
 *      await LongbridgeProfileCapture.start()
 *
 * The script only reads the visible page DOM. It does not call private APIs and
 * does not download image binaries.
 */
(function bootstrapLongbridgeProfileCapture() {
  "use strict";

  const SCHEMA_VERSION = "longbridge-profile-posts/v1";
  const DEFAULT_CONFIG = {
    profileId: guessProfileId(),
    maxScrolls: 200,
    idleRounds: 8,
    scrollDelayMs: 1200,
    clickExpand: true,
    checkpointEveryNewPosts: 20,
    checkpointEveryMs: 3 * 60 * 1000,
    minPostTextLength: 20,
    maxRawHtmlLength: 120000,
    maxRawTextLength: 60000,
  };

  const state = {
    previousData: null,
    seenFingerprints: new Set(),
    posts: [],
    run: null,
    checkpoint: null,
  };

  function guessProfileId() {
    const match = window.location.pathname.match(/\/profiles\/([^/]+)/);
    return match ? match[1] : "3090";
  }

  function isoNow() {
    return new Date().toISOString();
  }

  function runIdFromDate(date) {
    const pad = (value) => String(value).padStart(2, "0");
    return [
      date.getFullYear(),
      pad(date.getMonth() + 1),
      pad(date.getDate()),
      "-",
      pad(date.getHours()),
      pad(date.getMinutes()),
      pad(date.getSeconds()),
    ].join("");
  }

  function sleep(ms) {
    return new Promise((resolve) => window.setTimeout(resolve, ms));
  }

  function textOf(node) {
    return (node?.innerText || node?.textContent || "").replace(/\u00a0/g, " ").replace(/[ \t]+\n/g, "\n").trim();
  }

  function compactText(value) {
    return String(value || "").replace(/\s+/g, " ").trim();
  }

  function truncate(value, maxLength) {
    const text = String(value || "");
    if (text.length <= maxLength) {
      return text;
    }
    return `${text.slice(0, maxLength)}\n...[truncated ${text.length - maxLength} chars]`;
  }

  async function sha256(text) {
    const bytes = new TextEncoder().encode(text);
    const digest = await crypto.subtle.digest("SHA-256", bytes);
    return Array.from(new Uint8Array(digest))
      .map((byte) => byte.toString(16).padStart(2, "0"))
      .join("");
  }

  function absoluteUrl(value) {
    if (!value) {
      return null;
    }
    try {
      return new URL(value, window.location.href).toString();
    } catch {
      return value;
    }
  }

  function uniqueBy(items, keyFn) {
    const seen = new Set();
    const out = [];
    for (const item of items) {
      const key = keyFn(item);
      if (!key || seen.has(key)) {
        continue;
      }
      seen.add(key);
      out.push(item);
    }
    return out;
  }

  function visibleElements(selector, root = document) {
    return Array.from(root.querySelectorAll(selector)).filter((el) => {
      const rect = el.getBoundingClientRect();
      const style = window.getComputedStyle(el);
      return rect.width > 0 && rect.height > 0 && style.visibility !== "hidden" && style.display !== "none";
    });
  }

  function isLikelyPostElement(el, config) {
    const text = compactText(textOf(el));
    if (text.length < config.minPostTextLength) {
      return false;
    }
    if (el === document.body || el === document.documentElement) {
      return false;
    }
    const hasPostLink = Boolean(el.querySelector('a[href*="/news/"], a[href*="/topics/"], a[href*="/posts/"], a[href*="/status/"], a[href*="/feed/"]'));
    const hasSymbolLink = Boolean(el.querySelector('a[href*="/quote/"], a[href*="/stock/"]'));
    const hasMedia = Boolean(el.querySelector("img, picture, video"));
    const hasTime = /\b\d{1,2}:\d{2}\b|昨天|前天|\d{4}[-/年]\d{1,2}[-/月]\d{1,2}|分钟前|小时前|天前/.test(text);
    const looksLikeProfileHeader = /关注者|获赞与收藏|收益排行|徽章/.test(text) && !hasTime && !hasPostLink;
    if (looksLikeProfileHeader) {
      return false;
    }
    return hasPostLink || hasTime || (hasSymbolLink && hasMedia);
  }

  function scoreCandidate(el) {
    let score = 0;
    const text = compactText(textOf(el));
    const links = el.querySelectorAll("a").length;
    const images = el.querySelectorAll("img").length;
    if (text.length > 80) score += 2;
    if (text.length > 240) score += 2;
    if (links > 0) score += 1;
    if (images > 0) score += 1;
    if (/\$?[A-Z]{1,6}(\.[A-Z]{2,4})?\b|买入|卖出|加仓|减仓|清仓|建仓/.test(text)) score += 2;
    return score;
  }

  function findPostElements(config) {
    const selectors = [
      "article",
      '[data-testid*="post" i]',
      '[data-testid*="feed" i]',
      '[class*="post" i]',
      '[class*="feed" i]',
      '[class*="timeline" i] > *',
      "main section",
      "main > div > div",
    ];
    const raw = [];
    for (const selector of selectors) {
      for (const el of visibleElements(selector)) {
        if (isLikelyPostElement(el, config)) {
          raw.push(el);
        }
      }
    }

    const candidates = uniqueBy(raw, (el) => el);
    const leafishCandidates = candidates.filter((el) => {
      const childCandidates = candidates.filter((other) => other !== el && el.contains(other));
      return childCandidates.length < 2;
    });
    const compact = [];
    for (const el of leafishCandidates.sort((a, b) => scoreCandidate(b) - scoreCandidate(a))) {
      if (compact.some((kept) => kept.contains(el))) {
        continue;
      }
      compact.push(el);
    }
    return compact.sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top);
  }

  function findPostUrl(root) {
    const anchors = Array.from(root.querySelectorAll("a[href]"));
    const preferred = anchors.find((a) => /\/(posts|news|topics|status|feed)\//i.test(a.getAttribute("href") || ""));
    return absoluteUrl((preferred || anchors[0])?.getAttribute("href"));
  }

  function findPostId(url, root) {
    const fromUrl = url && url.match(/\/(?:posts|news|topics|status|feed)\/([^/?#]+)/i);
    if (fromUrl) {
      return fromUrl[1];
    }
    const dataIdEl = root.querySelector("[data-post-id], [data-id]");
    return dataIdEl?.getAttribute("data-post-id") || dataIdEl?.getAttribute("data-id") || null;
  }

  function extractAuthor(root) {
    const profileLink = Array.from(root.querySelectorAll('a[href*="/profiles/"]')).find((a) => compactText(textOf(a)).length > 0);
    return {
      name: compactText(textOf(profileLink)) || null,
      profileUrl: absoluteUrl(profileLink?.getAttribute("href")),
    };
  }

  function extractPublishedText(rootText) {
    const patterns = [
      /\d{4}[-/年]\d{1,2}[-/月]\d{1,2}[日\s]*(?:\d{1,2}:\d{2})?/,
      /\d{1,2}[-/月]\d{1,2}[日\s]*(?:\d{1,2}:\d{2})?/,
      /(?:刚刚|\d+\s*分钟前|\d+\s*小时前|\d+\s*天前|昨天\s*\d{0,2}:?\d{0,2}|前天\s*\d{0,2}:?\d{0,2})/,
    ];
    for (const pattern of patterns) {
      const match = rootText.match(pattern);
      if (match) {
        return compactText(match[0]);
      }
    }
    return null;
  }

  function extractImages(root) {
    return uniqueBy(
      Array.from(root.querySelectorAll("img")).map((img) => ({
        url: absoluteUrl(img.currentSrc || img.src || img.getAttribute("data-src")),
        alt: img.getAttribute("alt") || "",
        width: Number(img.naturalWidth || img.width) || null,
        height: Number(img.naturalHeight || img.height) || null,
      })),
      (image) => image.url,
    );
  }

  function extractLinks(root) {
    return uniqueBy(
      Array.from(root.querySelectorAll("a[href]")).map((a) => ({
        text: compactText(textOf(a)),
        url: absoluteUrl(a.getAttribute("href")),
      })),
      (link) => `${link.text}|${link.url}`,
    );
  }

  function extractSymbols(root, links, fullText) {
    const symbolLinks = links
      .filter((link) => /\/(quote|stock|stocks|market)\//i.test(link.url || "") || /\$?[A-Z]{1,6}(\.[A-Z]{2,4})?\b/.test(link.text || ""))
      .map((link) => {
        const raw = (link.text.match(/\$?[A-Z]{1,6}(?:\.[A-Z]{2,4})?\b/) || [link.text])[0] || "";
        return {
          raw,
          symbol: normalizeSymbol(raw),
          name: link.text && link.text !== raw ? link.text : null,
          url: link.url,
        };
      });

    const textSymbols = Array.from(fullText.matchAll(/\$?([A-Z]{1,6}(?:\.[A-Z]{2,4})?)\b/g)).map((match) => ({
      raw: match[0],
      symbol: normalizeSymbol(match[1]),
      name: null,
      url: null,
    }));

    return uniqueBy([...symbolLinks, ...textSymbols].filter((item) => item.symbol), (item) => item.symbol);
  }

  function normalizeSymbol(raw) {
    const symbol = String(raw || "").replace(/^\$/, "").trim().toUpperCase();
    if (!symbol || /^(HTTP|HTTPS|LONG|CN|VIP|APP)$/.test(symbol)) {
      return null;
    }
    return symbol;
  }

  function extractEngagement(fullText) {
    const find = (label) => {
      const match = fullText.match(new RegExp(`${label}\\s*([0-9万,.]+)?`));
      return match ? compactText(match[0]) : null;
    };
    return {
      commentsText: find("评论"),
      likesText: find("赞|点赞|喜欢"),
      sharesText: find("转发|分享"),
    };
  }

  function extractTextBlocks(root) {
    const blocks = Array.from(root.querySelectorAll("p, div, span"))
      .map((el) => compactText(textOf(el)))
      .filter((text) => text.length >= 2 && text.length <= 4000);
    return uniqueBy(blocks, (text) => text).slice(0, 80);
  }

  async function buildPost(root, capturedOrder, config) {
    const fullText = truncate(textOf(root), config.maxRawTextLength);
    const url = findPostUrl(root);
    const postId = findPostId(url, root);
    const author = extractAuthor(root);
    const links = extractLinks(root);
    const images = extractImages(root);
    const publishedText = extractPublishedText(fullText);
    const textBlocks = extractTextBlocks(root);
    const symbols = extractSymbols(root, links, fullText);
    const outerHTML = truncate(root.outerHTML || "", config.maxRawHtmlLength);
    const fingerprintSource = postId
      ? `postId:${postId}`
      : url
        ? `url:${url}`
        : [
            "dom",
            publishedText || "",
            author.name || "",
            compactText(fullText).slice(0, 320),
            compactText(fullText).slice(-160),
            images.map((image) => image.url).join("|"),
          ].join("|");
    const hash = await sha256(fingerprintSource);
    const fingerprint = `sha256:${hash}`;
    return {
      localId: fingerprint,
      fingerprint,
      postId,
      url,
      capturedOrder,
      firstCapturedAt: isoNow(),
      lastSeenAt: isoNow(),
      publishedText,
      publishedAt: null,
      author,
      content: {
        text: fullText,
        html: outerHTML,
        textBlocks,
      },
      symbols,
      images,
      links,
      engagement: extractEngagement(fullText),
      raw: {
        text: fullText,
        outerHTML,
      },
    };
  }

  async function clickExpandButtons() {
    const texts = ["展开", "展开全文", "更多", "全文", "Show more", "Read more"];
    const buttons = visibleElements("button, a, span, div").filter((el) => {
      const text = compactText(textOf(el));
      if (!text || text.length > 12) {
        return false;
      }
      return texts.some((candidate) => text.includes(candidate));
    });

    let clicked = 0;
    for (const el of buttons.slice(0, 20)) {
      try {
        el.click();
        clicked += 1;
        await sleep(120);
      } catch {
        // Ignore elements that become detached or cannot be clicked.
      }
    }
    return clicked;
  }

  async function collectVisiblePosts(config) {
    const elements = findPostElements(config);
    const posts = [];
    let order = state.posts.length + 1;
    for (const el of elements) {
      try {
        posts.push(await buildPost(el, order, config));
        order += 1;
      } catch (error) {
        console.warn("[LongbridgeCapture] failed to parse candidate", error, el);
      }
    }
    return posts;
  }

  function mergePost(post) {
    const existing = state.posts.find((item) => item.fingerprint === post.fingerprint);
    if (existing) {
      existing.lastSeenAt = isoNow();
      state.run.duplicatePosts += 1;
      return false;
    }
    post.capturedOrder = state.posts.length + 1;
    state.posts.push(post);
    state.seenFingerprints.add(post.fingerprint);
    state.run.newPosts += 1;
    return true;
  }

  function buildOutput(config, stoppedReason) {
    const now = isoNow();
    if (state.run) {
      state.run.endedAt = now;
      state.run.stoppedReason = stoppedReason || state.run.stoppedReason || null;
    }
    const previousRuns = state.previousData?.capture?.runs || [];
    const runs = state.run ? [...previousRuns.filter((run) => run.runId !== state.run.runId), state.run] : previousRuns;
    const images = state.posts.reduce((count, post) => count + (post.images?.length || 0), 0);
    const links = state.posts.reduce((count, post) => count + (post.links?.length || 0), 0);

    return {
      schemaVersion: SCHEMA_VERSION,
      source: {
        profileId: config.profileId,
        url: window.location.href,
        captureMode: "browser-console",
        userAgent: navigator.userAgent,
        language: navigator.language || "zh-CN",
      },
      capture: {
        startedAt: state.previousData?.capture?.startedAt || state.run?.startedAt || now,
        endedAt: now,
        runs,
      },
      checkpoint: {
        lastRunId: state.run?.runId || state.previousData?.checkpoint?.lastRunId || null,
        lastVisibleFingerprint: state.checkpoint?.lastVisibleFingerprint || null,
        lastKnownPostCount: state.posts.length,
        scrollY: Math.round(window.scrollY),
        documentHeight: Math.max(document.body.scrollHeight, document.documentElement.scrollHeight),
        idleRounds: state.checkpoint?.idleRounds || 0,
        capturedAt: now,
      },
      stats: {
        posts: state.posts.length,
        images,
        links,
      },
      posts: state.posts,
    };
  }

  function downloadJson(data, config, partial) {
    const ts = runIdFromDate(new Date());
    const resume = state.previousData ? "-resume" : "";
    const checkpoint = partial ? "-checkpoint" : "";
    const filename = `longbridge-profile-${config.profileId}-posts${resume}${checkpoint}-${ts}.json`;
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    console.info(`[LongbridgeCapture] downloaded ${filename}`);
  }

  async function loadPreviousFile() {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = "application/json,.json";
    input.style.position = "fixed";
    input.style.left = "-9999px";
    document.body.appendChild(input);
    const file = await new Promise((resolve, reject) => {
      input.addEventListener("change", () => resolve(input.files?.[0] || null), { once: true });
      input.addEventListener("cancel", () => reject(new Error("No file selected")), { once: true });
      input.click();
    }).finally(() => input.remove());
    if (!file) {
      throw new Error("No file selected");
    }
    const text = await file.text();
    return loadPreviousJson(text);
  }

  function loadPreviousJson(textOrObject) {
    const data = typeof textOrObject === "string" ? JSON.parse(textOrObject) : textOrObject;
    if (!data || data.schemaVersion !== SCHEMA_VERSION || !Array.isArray(data.posts)) {
      throw new Error(`Unsupported capture file. Expected schemaVersion=${SCHEMA_VERSION}`);
    }
    state.previousData = data;
    state.posts = data.posts.map((post, index) => ({
      ...post,
      capturedOrder: post.capturedOrder || index + 1,
      fingerprint: post.fingerprint || post.localId,
      localId: post.localId || post.fingerprint,
    }));
    state.seenFingerprints = new Set(state.posts.map((post) => post.fingerprint).filter(Boolean));
    state.checkpoint = data.checkpoint || null;
    console.info(`[LongbridgeCapture] loaded previous file: posts=${state.posts.length}`);
    return {
      posts: state.posts.length,
      checkpoint: state.checkpoint,
    };
  }

  async function start(options = {}) {
    const config = { ...DEFAULT_CONFIG, ...options };
    const startedAt = new Date();
    let idle = 0;
    let lastNewPosts = state.posts.length;
    let lastCheckpointAt = Date.now();
    let lastCheckpointNewPosts = 0;
    let stoppedReason = "max-scrolls";

    state.run = {
      runId: runIdFromDate(startedAt),
      startedAt: startedAt.toISOString(),
      endedAt: null,
      scrolls: 0,
      newPosts: 0,
      duplicatePosts: 0,
      stoppedReason: null,
    };

    console.info("[LongbridgeCapture] start", {
      url: window.location.href,
      profileId: config.profileId,
      existingPosts: state.posts.length,
      config,
    });

    for (let i = 0; i < config.maxScrolls; i += 1) {
      if (config.clickExpand) {
        const clicked = await clickExpandButtons();
        if (clicked > 0) {
          await sleep(350);
        }
      }

      const visiblePosts = await collectVisiblePosts(config);
      for (const post of visiblePosts) {
        mergePost(post);
      }

      const currentNewPosts = state.posts.length;
      if (currentNewPosts === lastNewPosts) {
        idle += 1;
      } else {
        idle = 0;
        lastNewPosts = currentNewPosts;
      }

      state.checkpoint = {
        lastVisibleFingerprint: visiblePosts[visiblePosts.length - 1]?.fingerprint || state.checkpoint?.lastVisibleFingerprint || null,
        idleRounds: idle,
      };
      state.run.scrolls += 1;

      console.info(
        `[LongbridgeCapture] scroll=${state.run.scrolls}/${config.maxScrolls} posts=${state.posts.length} new=${state.run.newPosts} duplicates=${state.run.duplicatePosts} idle=${idle}/${config.idleRounds}`,
      );

      const shouldCheckpoint =
        state.run.newPosts > 0 &&
        ((config.checkpointEveryNewPosts > 0 &&
          state.run.newPosts !== lastCheckpointNewPosts &&
          state.run.newPosts % config.checkpointEveryNewPosts === 0) ||
          (config.checkpointEveryMs > 0 && Date.now() - lastCheckpointAt >= config.checkpointEveryMs));
      if (shouldCheckpoint) {
        downloadJson(buildOutput(config, "checkpoint"), config, true);
        lastCheckpointAt = Date.now();
        lastCheckpointNewPosts = state.run.newPosts;
      }

      if (idle >= config.idleRounds) {
        stoppedReason = "idle";
        break;
      }

      window.scrollBy({ top: Math.max(window.innerHeight * 0.82, 640), behavior: "smooth" });
      await sleep(config.scrollDelayMs);
    }

    const output = buildOutput(config, stoppedReason);
    downloadJson(output, config, false);
    console.info("[LongbridgeCapture] finished", output.stats, output.checkpoint);
    return output;
  }

  window.LongbridgeProfileCapture = {
    config: DEFAULT_CONFIG,
    start,
    loadPreviousFile,
    loadPreviousJson,
    downloadCurrent: (options = {}) => {
      const config = { ...DEFAULT_CONFIG, ...options };
      const output = buildOutput(config, "manual");
      downloadJson(output, config, false);
      return output;
    },
    inspectState: () => ({
      previousLoaded: Boolean(state.previousData),
      posts: state.posts.length,
      checkpoint: state.checkpoint,
      run: state.run,
    }),
  };

  console.info(
    [
      "[LongbridgeCapture] ready.",
      "Run: await LongbridgeProfileCapture.start()",
      "Resume: await LongbridgeProfileCapture.loadPreviousFile(); await LongbridgeProfileCapture.start()",
      "Quick test: await LongbridgeProfileCapture.start({ maxScrolls: 5, idleRounds: 2 })",
    ].join("\n"),
  );
})();
