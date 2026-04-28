import fs from "fs/promises";
import path from "path";
import {
  SELECTORS,
  waitForDomStable,
  smartClick,
  humanDelay,
  forceMouseClick,
} from "../browser-agent/browser-helpers.js";
import {
  insertSearch,
  updateSearchResults,
  insertPost,
  isDuplicatePost,
} from "./db.js";

function rand(min, max) {
  return Math.floor(Math.random() * (max - min + 1)) + min;
}
function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

// ── Extract 8-12 search queries from background.json ──

export function extractSearchTopics(bg) {
  const topics = new Set();

  // Career / professional
  const headline = bg.career?.headline || "";
  if (headline) topics.add(headline.split(/[,|–—]/).map(s => s.trim()).filter(s => s.length > 3)[0]);

  const industry = bg.career?.roles?.[0]?.industry;
  if (industry) topics.add(industry);

  const jobSkills = bg.career?.roles?.[0]?.skills_used || [];
  if (jobSkills.length > 0) topics.add(jobSkills.slice(0, 2).join(" "));

  const projects = bg.career?.projects || [];
  for (const p of projects.slice(0, 2)) {
    if (p.stack_or_tools?.length) topics.add(p.stack_or_tools.slice(0, 2).join(" "));
  }

  // Technical skills
  const techSkills = bg.education?.skills?.technical || [];
  for (const s of techSkills.slice(0, 3)) {
    if (s.skill) topics.add(s.skill);
  }

  // Hobbies
  const hobbies = bg.hobbies_and_interests?.hobbies || [];
  for (const h of hobbies) {
    if (h.name) topics.add(h.name);
  }

  // Interests
  const interests = bg.hobbies_and_interests?.interests || [];
  for (const i of interests) {
    if (i.topic) topics.add(i.topic);
  }

  // Media taste — creators/influencers
  const creators = bg.hobbies_and_interests?.media_taste?.creators_or_influencers || [];
  for (const c of creators.slice(0, 2)) {
    topics.add(c);
  }

  // Goals
  const allGoals = [
    ...(bg.goals?.short_term_0_6_months || []),
    ...(bg.goals?.mid_term_6_24_months || []),
    ...(bg.goals?.long_term_2_plus_years || []),
  ];
  for (const g of allGoals.slice(0, 2)) {
    if (g.goal) {
      // Extract key phrase from goal
      const words = g.goal.split(/\s+/).slice(0, 4).join(" ");
      topics.add(words);
    }
  }

  // Sports
  const sports = bg.hobbies_and_interests?.sports_and_fitness_interests || [];
  for (const s of sports.slice(0, 2)) {
    const name = typeof s === "string" ? s : s.sport || s.name;
    if (name) topics.add(name);
  }

  // Values / philosophy
  const values = bg.personality?.values || [];
  if (values.length > 0) topics.add(values.slice(0, 2).join(" "));

  // Culture
  const cultural = bg.culture_and_beliefs?.cultural_background;
  if (cultural) topics.add(cultural);

  // Clean up: remove undefined/null/empty, trim, deduplicate, limit to 12
  const cleaned = [...topics]
    .filter(Boolean)
    .map(t => t.trim())
    .filter(t => t.length >= 3 && t.length <= 60);

  // Shuffle and take 8-12
  const shuffled = cleaned.sort(() => Math.random() - 0.5);
  return shuffled.slice(0, Math.min(12, Math.max(8, shuffled.length)));
}

// ── Scrape visible posts from current page ──

export async function scrapeVisiblePosts(page) {
  return page.evaluate(() => {
    const articles = document.querySelectorAll('article[data-testid="tweet"]');
    const posts = [];

    for (const article of articles) {
      const rect = article.getBoundingClientRect();
      // Include posts in extended viewport
      if (rect.top < -200 || rect.top > window.innerHeight + 500) continue;

      // Check if promoted
      const promotedEl = article.querySelector('[data-testid*="promoted"]');
      const isPromoted = !!promotedEl || article.innerText.includes("Promoted");
      if (isPromoted) continue;

      // Post text
      const textEl = article.querySelector('[data-testid="tweetText"]');
      const postText = textEl ? textEl.innerText.trim() : "";

      // Author info
      const userLinks = article.querySelectorAll('a[role="link"]');
      let authorHandle = "";
      let authorName = "";
      for (const link of userLinks) {
        const href = link.getAttribute("href") || "";
        if (href.match(/^\/[a-zA-Z0-9_]+$/) && !authorHandle) {
          authorHandle = href.replace("/", "");
          const spans = link.querySelectorAll("span");
          for (const span of spans) {
            const t = span.textContent?.trim();
            if (t && !t.startsWith("@") && t.length > 1) {
              authorName = t;
              break;
            }
          }
          break;
        }
      }

      // Metrics from aria-labels
      let likes = 0, retweets = 0, replies = 0, views = 0;

      const likeBtn = article.querySelector('[data-testid="like"], [data-testid="unlike"]');
      if (likeBtn) {
        const label = likeBtn.getAttribute("aria-label") || "";
        const m = label.match(/([\d,.]+[KkMm]?)\s*[Ll]ike/);
        if (m) likes = parseMetric(m[1]);
      }

      const retweetBtn = article.querySelector('[data-testid="retweet"], [data-testid="unretweet"]');
      if (retweetBtn) {
        const label = retweetBtn.getAttribute("aria-label") || "";
        const m = label.match(/([\d,.]+[KkMm]?)\s*[Rr]epost/);
        if (m) retweets = parseMetric(m[1]);
      }

      const replyBtn = article.querySelector('[data-testid="reply"]');
      if (replyBtn) {
        const label = replyBtn.getAttribute("aria-label") || "";
        const m = label.match(/([\d,.]+[KkMm]?)\s*[Rr]epl/);
        if (m) replies = parseMetric(m[1]);
      }

      // Views — look for analytics link or aria-label with "views"
      const viewLinks = article.querySelectorAll('a[aria-label*="view"], a[aria-label*="View"]');
      for (const vl of viewLinks) {
        const label = vl.getAttribute("aria-label") || "";
        const m = label.match(/([\d,.]+[KkMm]?)\s*[Vv]iew/);
        if (m) { views = parseMetric(m[1]); break; }
      }

      // Media detection
      const hasImage = !!article.querySelector('[data-testid="tweetPhoto"]');
      const hasVideo = !!article.querySelector('[data-testid="videoPlayer"]') ||
                       !!article.querySelector('video');
      const hasLink = !!article.querySelector('[data-testid="card.wrapper"]');

      // Post URL — from time element's parent anchor
      let postUrl = "";
      const timeEl = article.querySelector("time");
      if (timeEl) {
        const timeLink = timeEl.closest("a");
        if (timeLink) postUrl = timeLink.getAttribute("href") || "";
      }

      // Engagement rate: (likes + 2*retweets + 3*replies) / max(views, likes*20, 100)
      const denominator = Math.max(views, likes * 20, 100);
      const engagementRate = (likes + 2 * retweets + 3 * replies) / denominator;

      posts.push({
        post_text: postText.substring(0, 1000),
        author_handle: authorHandle,
        author_name: authorName,
        post_url: postUrl ? `https://x.com${postUrl}` : "",
        likes, retweets, replies, views,
        has_image: hasImage,
        has_video: hasVideo,
        has_link: hasLink,
        is_promoted: false,
        engagement_rate: Math.round(engagementRate * 10000) / 10000,
      });
    }

    return posts;

    function parseMetric(str) {
      if (!str) return 0;
      str = str.replace(/,/g, "").trim();
      const lower = str.toLowerCase();
      if (lower.endsWith("k")) return Math.round(parseFloat(lower) * 1000);
      if (lower.endsWith("m")) return Math.round(parseFloat(lower) * 1000000);
      return parseInt(str, 10) || 0;
    }
  });
}

// ── Search X.com and collect posts from a specific query + tab ──

export async function searchAndCollect(page, query, tab, db, sessionId) {
  console.log(`  [Research] Searching "${query}" (${tab} tab)...`);

  // Navigate to explore
  await page.goto("https://x.com/explore", { waitUntil: "domcontentloaded", timeout: 30000 });
  await waitForDomStable(page);

  // Focus search input
  let focused = await smartClick(page, "searchInput", { fallbackToMouse: true });
  if (!focused) {
    focused = await forceMouseClick(page, 'input[aria-label="Search"]');
  }
  if (!focused) {
    console.log(`  [Research] Could not find search input, skipping "${query}"`);
    return 0;
  }

  await humanDelay("micro");

  // Clear existing text and type query
  await page.keyboard.down("Meta");
  await page.keyboard.press("a");
  await page.keyboard.up("Meta");
  await humanDelay("micro");
  await page.keyboard.type(query, { delay: rand(30, 70) });
  await humanDelay("micro");
  await page.keyboard.press("Enter");
  await waitForDomStable(page);

  // Switch tab if needed
  if (tab === "latest") {
    const switched = await page.evaluate(() => {
      const tabs = document.querySelectorAll('a[role="tab"], div[role="tab"]');
      for (const t of tabs) {
        if (t.textContent?.trim() === "Latest") { t.click(); return true; }
      }
      return false;
    });
    if (switched) {
      await waitForDomStable(page);
      console.log(`  [Research] Switched to Latest tab`);
    }
  }

  // Create search record
  const searchId = insertSearch(db, sessionId, query, tab);

  // Scroll and collect posts
  let totalCollected = 0;
  const scrollRounds = rand(3, 4);

  for (let i = 0; i < scrollRounds; i++) {
    await humanDelay("read");

    const scrapedPosts = await scrapeVisiblePosts(page);

    for (const post of scrapedPosts) {
      if (!post.post_text || post.post_text.length < 10) continue;
      if (isDuplicatePost(db, sessionId, post.post_text)) continue;

      insertPost(db, searchId, sessionId, post);
      totalCollected++;
    }

    // Scroll down
    const scrollAmt = rand(400, 800);
    await page.evaluate((amt) => window.scrollBy(0, amt), scrollAmt);
    await humanDelay("browse");
  }

  updateSearchResults(db, searchId, totalCollected);
  console.log(`  [Research] Collected ${totalCollected} posts from "${query}" (${tab})`);

  return totalCollected;
}

// ── Screenshot a post article by its index ──

export async function screenshotPost(page, postId, postUrl, savePath) {
  try {
    // Navigate to the post directly for a clean screenshot
    await page.goto(postUrl, { waitUntil: "domcontentloaded", timeout: 20000 });
    await waitForDomStable(page);

    // Find the main tweet article
    const article = await page.$('article[data-testid="tweet"]');
    if (article) {
      await article.screenshot({ path: savePath });
    } else {
      // Fallback: screenshot viewport
      await page.screenshot({ path: savePath });
    }

    return true;
  } catch (err) {
    console.log(`  [Research] Screenshot failed for post ${postId}: ${err.message}`);
    return false;
  }
}

// ── Check for automation warning ──

async function checkAutomationWarning(page) {
  const warning = await page.evaluate(() => {
    const body = document.body?.innerText || "";
    return body.includes("automated behavior") ||
           body.includes("suspicious activity") ||
           body.includes("Caution: This account is temporarily limited");
  });
  return warning;
}

// ── Run full research pipeline ──

export async function runResearch(page, bg, db, sessionId, agentDir) {
  const topics = extractSearchTopics(bg);
  console.log(`\n[Research] Will search ${topics.length} topics: ${topics.join(", ")}\n`);

  let totalPosts = 0;
  let searchCount = 0;
  let retryCount = 0;

  for (const topic of topics) {
    // Rate limiting: long pause every 5 searches
    if (searchCount > 0 && searchCount % 5 === 0) {
      console.log(`  [Research] Rate limit pause (${searchCount} searches done)...`);
      await humanDelay("longPause");
      await humanDelay("longPause");
    }

    // Check for automation warning
    if (await checkAutomationWarning(page)) {
      if (retryCount >= 3) {
        console.log(`  [Research] Too many automation warnings, stopping research`);
        break;
      }
      console.log(`  [Research] Automation warning detected! Sleeping 5 minutes...`);
      retryCount++;
      await sleep(5 * 60 * 1000);
      await page.goto("https://x.com/home", { waitUntil: "domcontentloaded", timeout: 30000 });
      await waitForDomStable(page);
    }

    // Search "Top" tab
    const topCount = await searchAndCollect(page, topic, "top", db, sessionId);
    totalPosts += topCount;
    searchCount++;
    await humanDelay("browse");

    // Search "Latest" tab
    const latestCount = await searchAndCollect(page, topic, "latest", db, sessionId);
    totalPosts += latestCount;
    searchCount++;
    await humanDelay("browse");
  }

  // Screenshot top posts with images
  console.log(`\n[Research] Screenshotting top image posts...`);
  const imagesDir = path.join(agentDir, "strategy-images");
  await fs.mkdir(imagesDir, { recursive: true });

  const { getPostsWithImages } = await import("./db.js");
  const imagePosts = getPostsWithImages(db, sessionId, 20);
  let screenshotCount = 0;

  for (const post of imagePosts) {
    if (!post.post_url) continue;
    const filename = `post_${post.id}_${Date.now()}.png`;
    const savePath = path.join(imagesDir, filename);

    const success = await screenshotPost(page, post.id, post.post_url, savePath);
    if (success) {
      screenshotCount++;
      // Store screenshot path in DB for later analysis
      const { insertImageAnalysis } = await import("./db.js");
      insertImageAnalysis(db, post.id, savePath, null, null, null);
    }

    await humanDelay("between");

    // Don't screenshot too many — diminishing returns
    if (screenshotCount >= 15) break;
  }

  // Navigate back home
  await page.goto("https://x.com/home", { waitUntil: "domcontentloaded", timeout: 30000 });
  await waitForDomStable(page);

  console.log(`\n[Research] Done! ${totalPosts} posts collected, ${screenshotCount} screenshots taken.`);
  return { totalPosts, screenshotCount, topicsSearched: topics.length };
}
