import "dotenv/config";
import fs from "fs/promises";
import path from "path";
import readline from "readline";
import { fileURLToPath } from "url";
import puppeteer from "puppeteer";
import OpenAI from "openai";
import Database from "better-sqlite3";
import {
  waitForDomStable,
  humanDelay,
  forceMouseClick,
  getAccessibilitySnapshot,
  TT_SELECTORS,
  ttResolveElement,
  ttSmartClick,
  ttSmartFill,
  scrollToNextVideo,
  scrollToPrevVideo,
  extractCurrentVideoData,
  dismissLoginModal,
  checkForCaptcha,
} from "./tiktok-helpers.js";
import { parseStrategyMd } from "../strategy-engine/strategy-writer.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const AGENTS_DIR = path.resolve(__dirname, "../../agents");

const openai = new OpenAI();

// ── Helpers ──

function createRL() {
  return readline.createInterface({ input: process.stdin, output: process.stdout });
}
function ask(rl, q) {
  return new Promise((r) => rl.question(q, r));
}
function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}
function rand(min, max) {
  return Math.floor(Math.random() * (max - min + 1)) + min;
}

// ── Click the like button reliably ──
// data-e2e="like-icon" is the icon/span — we need to click the parent button via physical mouse.

async function clickLikeButton(page) {
  // Find the like button center via DOM
  const btnBox = await page.evaluate(() => {
    const icon = document.querySelector('[data-e2e="like-icon"]');
    if (!icon) return null;
    const btn = icon.closest("button") || icon.parentElement?.closest("button") || icon;
    const rect = btn.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) return null;
    return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
  });

  if (btnBox) {
    await page.mouse.move(btnBox.x + rand(-2, 2), btnBox.y + rand(-2, 2), { steps: rand(5, 10) });
    await sleep(rand(50, 150));
    await page.mouse.click(btnBox.x + rand(-1, 1), btnBox.y + rand(-1, 1));
    await sleep(300);
    return true;
  }

  // Fallback: double-tap the video
  const videoCenter = await page.evaluate(() => {
    const video = document.querySelector("video");
    if (!video) return null;
    const rect = video.getBoundingClientRect();
    return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
  });
  if (videoCenter) {
    await page.mouse.click(videoCenter.x, videoCenter.y, { clickCount: 2 });
    await sleep(300);
    return true;
  }

  return false;
}

// ── Cookie parser (TikTok) ──

function parseTikTokCookies(curlString) {
  let cookieStr = "";
  const bMatch = curlString.match(/-b\s+'([^']+)'/);
  if (bMatch) cookieStr = bMatch[1];
  if (!cookieStr) {
    const hMatch = curlString.match(/-H\s+'[Cc]ookie:\s*([^']+)'/);
    if (hMatch) cookieStr = hMatch[1];
  }
  if (!cookieStr) throw new Error("No cookies found in tiktok-cookie.txt");

  const cookies = cookieStr.split(";").map((pair) => {
    const [name, ...rest] = pair.trim().split("=");
    return {
      name: name.trim(),
      value: rest.join("=").trim(),
      domain: ".tiktok.com",
      path: "/",
      httpOnly: false,
      secure: true,
    };
  });

  // Validate essential cookie
  const hasSession = cookies.some(
    (c) => c.name === "sessionid" || c.name === "sid_tt" || c.name === "sessionid_ss"
  );
  if (!hasSession) {
    console.log("  [Cookies] Warning: No sessionid/sid_tt found — login may fail.");
  }

  return cookies;
}

// ── Agent listing ──

async function listReadyAgents() {
  const entries = await fs.readdir(AGENTS_DIR, { withFileTypes: true });
  const agents = [];

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const uuid = entry.name;
    const agentDir = path.join(AGENTS_DIR, uuid);

    const bgPath = path.join(agentDir, "background.json");
    const cookiePath = path.join(agentDir, "tiktok-cookie.txt");
    try {
      await fs.access(bgPath);
      await fs.access(cookiePath);
    } catch {
      continue;
    }

    const raw = await fs.readFile(bgPath, "utf-8");
    const data = JSON.parse(raw);
    const name = data.identity?.preferred_name || data.identity?.legal_name || "Unknown";

    agents.push({ uuid, name, bgPath, cookiePath, agentDir });
  }
  return agents;
}

async function selectAgent(agents) {
  const rl = createRL();
  console.log("\nAgents ready for TikTok engagement:\n");
  agents.forEach((a, i) => {
    console.log(`  [${i + 1}] ${a.name}  (${a.uuid})`);
  });
  console.log();
  const answer = await ask(rl, "Select an agent (number): ");
  rl.close();
  const index = parseInt(answer, 10) - 1;
  if (isNaN(index) || index < 0 || index >= agents.length) throw new Error("Invalid selection.");
  return agents[index];
}

// ── Database tracking ──

function initDB(dbPath) {
  const db = new Database(dbPath);
  db.pragma("journal_mode = WAL");

  db.exec(`
    CREATE TABLE IF NOT EXISTS state (
      key   TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS actions (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      action     TEXT NOT NULL,
      detail     TEXT,
      target     TEXT,
      step       INTEGER,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS liked_videos (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      video_url  TEXT,
      caption    TEXT,
      author     TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS commented_videos (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      video_url    TEXT,
      caption      TEXT,
      author       TEXT,
      comment_text TEXT NOT NULL,
      created_at   TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS followed_accounts (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      username   TEXT NOT NULL,
      reason     TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `);

  return db;
}

function loadState(db) {
  const rows = db.prepare("SELECT key, value FROM state").all();
  const state = {};
  for (const row of rows) {
    state[row.key] = isNaN(Number(row.value)) ? row.value : Number(row.value);
  }

  const defaults = {
    total_likes: 0,
    total_comments: 0,
    total_follows: 0,
    total_scrolls: 0,
    total_searches: 0,
    total_explore_visits: 0,
    next_comment_at: rand(15, 25),
    next_follow_at: rand(20, 40),
    next_search_at: rand(8, 15),
    next_explore_at: rand(10, 20),
  };
  for (const [key, val] of Object.entries(defaults)) {
    if (state[key] === undefined) {
      state[key] = val;
      db.prepare("INSERT OR REPLACE INTO state (key, value) VALUES (?, ?)").run(key, String(val));
    }
  }

  return state;
}

function saveState(db, key, value) {
  db.prepare("INSERT OR REPLACE INTO state (key, value) VALUES (?, ?)").run(key, String(value));
}

function logAction(db, action, detail, target, step) {
  db.prepare(
    "INSERT INTO actions (action, detail, target, step) VALUES (?, ?, ?, ?)"
  ).run(action, detail || null, target || null, step || null);
}

// ── Deduplication ──

function isVideoAlreadyLiked(db, videoUrl, captionSnippet) {
  if (videoUrl && videoUrl.includes("/video/")) {
    const row = db.prepare("SELECT id FROM liked_videos WHERE video_url = ? LIMIT 1").get(videoUrl);
    if (row) return true;
  }
  if (captionSnippet && captionSnippet.length >= 20) {
    const snippet = captionSnippet.substring(0, 80);
    const row = db.prepare("SELECT id FROM liked_videos WHERE caption LIKE ? LIMIT 1").get(`%${snippet}%`);
    if (row) return true;
  }
  return false;
}

function isAccountAlreadyFollowed(db, username) {
  if (!username) return false;
  const clean = username.replace("@", "").toLowerCase();
  const row = db.prepare("SELECT id FROM followed_accounts WHERE LOWER(username) = ? LIMIT 1").get(clean);
  return !!row;
}

function isCommentTooSimilar(db, newComment) {
  const recent = db
    .prepare("SELECT comment_text FROM commented_videos ORDER BY id DESC LIMIT 50")
    .all();
  if (recent.length === 0) return false;
  const newWords = new Set(
    newComment.toLowerCase().replace(/[^\w\s]/g, "").split(/\s+/).filter((w) => w.length > 3)
  );
  for (const old of recent) {
    const oldWords = new Set(
      old.comment_text.toLowerCase().replace(/[^\w\s]/g, "").split(/\s+/).filter((w) => w.length > 3)
    );
    if (oldWords.size === 0 || newWords.size === 0) continue;
    let overlap = 0;
    for (const w of newWords) {
      if (oldWords.has(w)) overlap++;
    }
    const similarity = overlap / Math.max(newWords.size, oldWords.size);
    if (similarity > 0.5) return true;
  }
  return false;
}

// ── Generate TikTok engagement rules from background ──

async function generateTikTokEngagementRules(bg) {
  const context = {
    name: bg.identity?.preferred_name || bg.identity?.legal_name || "",
    nationality: bg.identity?.nationality || "",
    location: bg.identity?.location?.city
      ? `${bg.identity.location.city}, ${bg.identity.location.country || ""}`
      : bg.identity?.location?.country || "",
    languages: bg.identity?.languages?.map((l) => `${l.language} (${l.proficiency})`) || [],
    self_description: bg.personality?.self_description || "",
    values: bg.personality?.values || [],
    motivations: bg.personality?.motivations || [],
    strengths: bg.personality?.traits?.strengths || bg.personality?.strengths || [],
    education_field: bg.education?.institutions?.map((i) => i.field_of_study).filter(Boolean) || [],
    technical_skills: bg.education?.skills?.technical?.map((s) => `${s.skill} (${s.level})`) || [],
    creative_skills: bg.education?.skills?.creative?.map((s) => `${s.skill} (${s.level})`) || [],
    career_headline: bg.career?.headline || "",
    industry: bg.career?.roles?.[0]?.industry || "",
    hobbies: bg.hobbies_and_interests?.hobbies?.map((h) => {
      let s = h.name;
      if (h.skill_level) s += ` (${h.skill_level})`;
      if (h.notes) s += ` — ${h.notes}`;
      return s;
    }) || [],
    interests: bg.hobbies_and_interests?.interests?.map((i) => {
      let s = `${i.topic} (${i.intensity || "moderate"})`;
      if (i.notes) s += ` — ${i.notes}`;
      return s;
    }) || [],
    music: bg.hobbies_and_interests?.media_taste?.music || [],
    movies: bg.hobbies_and_interests?.media_taste?.movies || [],
    favorite_creators: bg.hobbies_and_interests?.media_taste?.creators_or_influencers || [],
    sports: bg.hobbies_and_interests?.sports_and_fitness_interests || [],
    communities: bg.social?.social_circle?.community_membership?.map((c) => c.community) || [],
    cultural_background: bg.culture_and_beliefs?.cultural_background || "",
    travel_style: bg.travel_and_places?.preferred_trip_style || [],
    goals: [
      ...(bg.goals?.short_term_0_6_months?.map((g) => g.goal) || []),
      ...(bg.goals?.mid_term_6_24_months?.map((g) => g.goal) || []),
      ...(bg.goals?.long_term_2_plus_years?.map((g) => g.goal) || []),
    ],
    joy_sources: bg.daily_life?.joy_sources || [],
    weekend_activities: bg.daily_life?.typical_weekend?.activities || [],
  };

  const response = await openai.chat.completions.create({
    model: "gpt-4o",
    messages: [
      {
        role: "system",
        content: `You are designing the engagement behavior for a TikTok bot. Given a person's FULL background, generate highly specific engagement rules for TikTok.

TikTok is VIDEO-FIRST. Think about:
- What types of VIDEOS they'd watch (cooking, dance, comedy, tech, fashion, sports, etc.)
- What sounds/music they'd enjoy
- What creators/niches they'd follow
- What hashtags/trends they'd engage with
- How they'd comment (TikTok comments are SHORT, emoji-heavy, casual, gen-z influenced)

IMPORTANT: Mine EVERY detail. Don't be generic. A person who does photography, reads sci-fi, and practices yoga = different FYP lanes for each.

Return JSON only:
{
  "like_content": [
    "specific video type 1",
    "specific video type 2",
    ...at least 15-20 distinct video types
  ],
  "skip_content": [
    "content type to skip 1",
    ...at least 5-8 types
  ],
  "comment_style": "how they comment on TikTok — tone, slang, emoji use, typical length (5-30 words)",
  "follow_criteria": "what types of creators they'd follow — specific niches",
  "personality_summary": "2-3 sentence persona for the bot — specific to TikTok behavior",
  "search_terms": ["term1", "term2", ...at least 10 search terms for TikTok discover],
  "explore_interests": ["interest1", "interest2", ...categories they'd explore]
}

like_content MUST be VIDEO-SPECIFIC. Not "technology" but "coding tutorial speedruns, VSCode tip videos, tech startup founder vlogs, mechanical keyboard ASMR". Cover ALL dimensions: career, hobbies, music taste, sports, culture, food, travel, creative interests.

comment_style MUST be TikTok-native: short, casual, emoji-okay, uses TikTok slang ("no because...", "the way I...", "real", "slay", "this is everything").`,
      },
      {
        role: "user",
        content: JSON.stringify(context, null, 2),
      },
    ],
    temperature: 0.7,
    response_format: { type: "json_object" },
    max_tokens: 1200,
  });

  const rules = JSON.parse(response.choices[0].message.content);

  // Normalize arrays to strings for system prompt use
  if (Array.isArray(rules.like_content)) {
    rules.like_content = rules.like_content.join(", ");
  }
  if (Array.isArray(rules.skip_content)) {
    rules.skip_content = rules.skip_content.join(", ");
  }

  return rules;
}

// ── Compose a TikTok comment ──

async function composeViralComment(engagementRules, db, videoData, commentsScreenshotBase64) {
  const recentComments = db
    .prepare("SELECT comment_text FROM commented_videos ORDER BY id DESC LIMIT 20")
    .all();
  const recentCommentsStr = recentComments.length > 0
    ? recentComments.map((c, i) => `  ${i + 1}. "${c.comment_text}"`).join("\n")
    : "  (none yet)";

  const messages = [
    {
      role: "system",
      content: `You are writing a comment on a TikTok video. You are: ${engagementRules.personality_summary}

YOUR GOAL: Write a comment that gets likes. TikTok comments that go viral are:
- VERY short (5-30 words max)
- Casual, authentic, unfiltered
- Emoji-friendly (but not emoji-spam)
- Use TikTok language naturally: "no because...", "the way I...", "not me...", "real", "slay", "this is everything", "tell me why...", "pov:", "live laugh...", "the chokehold this has on me"
- React to something SPECIFIC in the video — don't be vague
- Funny > serious. Relatable > impressive.

NEVER:
- "Great content!" / "Love this!" / "So inspiring!" (cringe)
- Long paragraphs or proper grammar
- Hashtags in comments
- Asking people to follow you
- Corporate/formal/AI-sounding language
- Repeat something you've already commented

YOUR RECENT COMMENTS (don't repeat):
${recentCommentsStr}

VIDEO INFO:
- Caption: "${videoData.caption || "(no caption)"}"
- Author: @${videoData.author || "unknown"}
- Likes: ${videoData.likes || "?"} | Comments: ${videoData.comments || "?"}
- Music: ${videoData.music || "unknown"}

Return JSON only:
{
  "comment": "your TikTok comment",
  "strategy": "why this comment would get likes"
}`,
    },
  ];

  // Add the comments screenshot if available
  if (commentsScreenshotBase64) {
    messages.push({
      role: "user",
      content: [
        {
          type: "image_url",
          image_url: { url: `data:image/png;base64,${commentsScreenshotBase64}` },
        },
        {
          type: "text",
          text: "Above is a screenshot of the existing comments on this video. Study their vibe and match it. Write a comment that fits naturally among them.",
        },
      ],
    });
  } else {
    messages.push({
      role: "user",
      content: "Write a comment for this video based on the info above.",
    });
  }

  const response = await openai.chat.completions.create({
    model: "gpt-4o",
    messages,
    temperature: 0.9,
    response_format: { type: "json_object" },
    max_tokens: 300,
  });

  try {
    const result = JSON.parse(response.choices[0].message.content);
    if (result.comment) {
      console.log(`  [Compose] Comment: "${result.comment}" | Strategy: ${result.strategy}`);
    }
    return result.comment || null;
  } catch {
    return null;
  }
}

// ── Take snapshot — screenshot + current video data ──

async function takeSnapshot(page) {
  const screenshotBuf = await page.screenshot({ encoding: "binary" });
  const screenshotBase64 = screenshotBuf.toString("base64");

  let videoData;
  try {
    videoData = await extractCurrentVideoData(page);
  } catch {
    videoData = {
      url: "",
      caption: "",
      author: "",
      likes: "",
      comments: "",
      shares: "",
      isLiked: false,
      isFollowed: false,
      music: "",
      videoDuration: 0,
      videoCurrentTime: 0,
    };
  }

  const domData = {
    url: await page.evaluate(() => window.location.href),
    scroll_y: await page.evaluate(() => window.scrollY),
    viewport_height: await page.evaluate(() => window.innerHeight),
    videoData,
  };

  return { screenshotBase64, domData };
}

// ── Vision AI: analyze screenshot and decide next action ──

async function decideAction(screenshotBase64, domData, tracking, engagementRules, db) {
  const videoInfo = domData.videoData;
  const alreadyLiked = videoInfo.isLiked || isVideoAlreadyLiked(db, videoInfo.url, videoInfo.caption);
  const alreadyFollowed = videoInfo.author ? isAccountAlreadyFollowed(db, videoInfo.author) : false;

  const commentReady = tracking.total_likes >= (tracking.next_comment_at || 0);
  const followReady = tracking.total_likes >= (tracking.next_follow_at || 0);
  const searchReady = tracking.total_likes >= (tracking.next_search_at || 0);
  const exploreReady = tracking.total_likes >= (tracking.next_explore_at || 0);

  const searchTerms = engagementRules.search_terms || [];
  const exploreInterests = engagementRules.explore_interests || [];

  const systemPrompt = `You are a TikTok engagement agent acting as: ${engagementRules.personality_summary}

You see a screenshot of the current TikTok video. TikTok shows ONE video at a time (full-screen scroll-snap feed).

CURRENT VIDEO INFO:
- Caption: "${videoInfo.caption || "(no caption)"}"
- Author: @${videoInfo.author || "unknown"}
- Likes: ${videoInfo.likes || "?"} | Comments: ${videoInfo.comments || "?"}
- Music: ${videoInfo.music || "unknown"}
- Already liked: ${alreadyLiked}
- Already followed: ${alreadyFollowed}
- Video duration: ${videoInfo.videoDuration}s | Watched: ${videoInfo.videoCurrentTime}s

YOUR STATS:
- Likes: ${tracking.total_likes} | Comments: ${tracking.total_comments} | Follows: ${tracking.total_follows} | Scrolls: ${tracking.total_scrolls} | Searches: ${tracking.total_searches}

THRESHOLDS:
- Comment READY: ${commentReady ? "YES — comment on the next good video" : `No — due at like #${tracking.next_comment_at}`}
- Follow READY: ${followReady ? "YES — follow a creator you genuinely enjoy" : `No — due at like #${tracking.next_follow_at}`}
- Search READY: ${searchReady ? "YES — you could search for content" : `No — due at like #${tracking.next_search_at}`}
- Explore READY: ${exploreReady ? "YES — you could browse Explore" : `No — due at like #${tracking.next_explore_at}`}

CRITICAL: WATCH TIME
TikTok users scroll FAST. Most videos get 1-3 seconds before a swipe. Decide watch_time_seconds:
- Uninteresting → 1-2 seconds then scroll (most common)
- Mildly interesting → 3-5 seconds then scroll or like
- Very interesting → 5-10 seconds + like
- Comment-worthy → 8-15 seconds + like + comment
- Follow-worthy → 10-20 seconds + check creator

HUMAN BEHAVIOR RULES:
- ~60-70% of actions should be scroll_next (most videos get scrolled past)
- Likes are quick — tap and move on. ~25-35% of actions.
- Comments are RARE — 1 per 15-25 likes. Short, casual, TikTok-native.
- Follows are RARER — 1 per 20-40 likes. Only for creators you genuinely enjoy.
- NEVER like a video that's already liked (already liked = true).
- NEVER follow an account that's already followed.
- Mix up: most scrolls, occasional likes, rare comments, very rare follows.
- If nothing matches your interests, SCROLL. Don't like mediocre content.

LIKE CONTENT: ${engagementRules.like_content}
SKIP CONTENT: ${engagementRules.skip_content}
FOLLOW CRITERIA: ${engagementRules.follow_criteria || "creators who consistently post content you love"}
COMMENT STYLE: ${engagementRules.comment_style || "short, casual, TikTok-native"}

SEARCH TERMS (pick one if searching):
${(Array.isArray(searchTerms) ? searchTerms : []).map((t) => `  - ${t}`).join("\n") || "  (none)"}

EXPLORE INTERESTS:
${(Array.isArray(exploreInterests) ? exploreInterests : []).map((t) => `  - ${t}`).join("\n") || "  (none)"}

${engagementRules.strategy_context ? `STRATEGY INTELLIGENCE:
- Top topics: ${engagementRules.strategy_context.ranked_topics?.slice(0, 8).map(t => typeof t === 'string' ? t : t.topic || t.name).join(", ") || "N/A"}
- Tone: ${engagementRules.strategy_context.tone_profile?.summary || JSON.stringify(engagementRules.strategy_context.tone_profile || {}).substring(0, 200)}
` : ""}Return ONLY JSON:
{
  "page_description": "brief description of what you see on screen",
  "action": "like" | "comment" | "follow" | "scroll_next" | "scroll_back" | "search" | "explore" | "view_profile" | "navigate_fyp" | "skip",
  "watch_time_seconds": <how many seconds to watch before acting (1-20)>,
  "search_query": "query if action is search, else null",
  "reason": "why this action"
}`;

  const response = await openai.chat.completions.create({
    model: "gpt-4o",
    messages: [
      { role: "system", content: systemPrompt },
      {
        role: "user",
        content: [
          {
            type: "image_url",
            image_url: { url: `data:image/png;base64,${screenshotBase64}` },
          },
          {
            type: "text",
            text: `Current URL: ${domData.url}\nScroll Y: ${domData.scroll_y}\n\nWhat should I do with this video?`,
          },
        ],
      },
    ],
    temperature: 0.7,
    response_format: { type: "json_object" },
    max_tokens: 500,
  });

  return JSON.parse(response.choices[0].message.content);
}

// ── Execute browser action ──

async function executeAction(page, action, tracking, db, step, engagementRules, agent) {
  switch (action.action) {
    case "like": {
      const videoData = await extractCurrentVideoData(page);
      if (isVideoAlreadyLiked(db, videoData.url, videoData.caption)) {
        console.log(`  [Like] Already liked this video, skipping.`);
        return true;
      }

      const liked = await clickLikeButton(page);
      if (!liked) {
        console.log(`  [Like] All click strategies failed.`);
        return false;
      }

      // Save to DB
      db.prepare(
        "INSERT INTO liked_videos (video_url, caption, author) VALUES (?, ?, ?)"
      ).run(videoData.url || null, (videoData.caption || "").substring(0, 500), videoData.author || null);

      tracking.total_likes++;
      saveState(db, "total_likes", tracking.total_likes);
      logAction(db, "like", action.reason, videoData.url || videoData.caption?.substring(0, 100), step);
      console.log(`  [Like #${tracking.total_likes}] @${videoData.author} — ${action.reason}`);
      await humanDelay("between");
      return true;
    }

    case "comment": {
      const videoData = await extractCurrentVideoData(page);

      // Step 1: Click comment button to open panel
      console.log(`  [Comment] Opening comment panel...`);
      const panelOpened = await ttSmartClick(page, "commentButton", { fallbackToMouse: true });
      if (!panelOpened) {
        console.log(`  [Comment] Could not open comment panel. Skipping.`);
        return false;
      }
      await waitForDomStable(page);
      await humanDelay("think");

      // Step 2: Take screenshot of existing comments
      const commentsBuf = await page.screenshot({ encoding: "binary" });
      const commentsBase64 = commentsBuf.toString("base64");

      // Step 3: AI composes comment
      const commentText = await composeViralComment(engagementRules, db, videoData, commentsBase64);
      if (!commentText) {
        console.log(`  [Comment] AI couldn't compose a good comment. Closing panel.`);
        await page.keyboard.press("Escape");
        await humanDelay("micro");
        return true;
      }

      // Check for duplicate
      if (isCommentTooSimilar(db, commentText)) {
        console.log(`  [Comment] Too similar to previous comment. Skipping.`);
        await page.keyboard.press("Escape");
        await humanDelay("micro");
        return true;
      }

      // Step 4: Find and focus comment input
      const commentInput = await ttResolveElement(page, "commentInput", { timeout: 5000 });
      if (commentInput) {
        await commentInput.click();
        await humanDelay("micro");
        // Type character by character for naturalness
        await page.keyboard.type(commentText, { delay: rand(30, 80) });
      } else {
        // Fallback: try smartFill
        const filled = await ttSmartFill(page, "commentInput", commentText);
        if (!filled) {
          console.log(`  [Comment] Could not find comment input. Closing panel.`);
          await page.keyboard.press("Escape");
          await humanDelay("micro");
          return false;
        }
      }

      await humanDelay("read");

      // Step 5: Submit comment
      let submitted = await ttSmartClick(page, "commentSubmit", { fallbackToMouse: true });
      if (!submitted) {
        // Try Enter key
        console.log(`  [Comment] Submit button not found, trying Enter...`);
        await page.keyboard.press("Enter");
      }
      await waitForDomStable(page);

      // Step 6: Close comment panel
      await humanDelay("between");
      await page.keyboard.press("Escape");
      await humanDelay("micro");

      // Save to DB
      db.prepare(
        "INSERT INTO commented_videos (video_url, caption, author, comment_text) VALUES (?, ?, ?, ?)"
      ).run(
        videoData.url || null,
        (videoData.caption || "").substring(0, 500),
        videoData.author || null,
        commentText
      );

      tracking.total_comments++;
      tracking.next_comment_at = tracking.total_likes + rand(15, 25);
      saveState(db, "total_comments", tracking.total_comments);
      saveState(db, "next_comment_at", tracking.next_comment_at);
      logAction(db, "comment", commentText, videoData.url || videoData.author, step);
      console.log(`  [Comment #${tracking.total_comments}] "${commentText.substring(0, 60)}"`);
      return true;
    }

    case "follow": {
      const videoData = await extractCurrentVideoData(page);
      if (!videoData.author) {
        console.log(`  [Follow] No author detected. Skipping.`);
        return false;
      }
      if (isAccountAlreadyFollowed(db, videoData.author)) {
        console.log(`  [Follow] Already following @${videoData.author}. Skipping.`);
        return true;
      }

      const followed = await ttSmartClick(page, "followButton", { fallbackToMouse: true });
      if (!followed) {
        console.log(`  [Follow] Follow button not found or click failed.`);
        return false;
      }

      // Save to DB
      db.prepare(
        "INSERT INTO followed_accounts (username, reason) VALUES (?, ?)"
      ).run(videoData.author, action.reason || null);

      tracking.total_follows++;
      tracking.next_follow_at = tracking.total_likes + rand(20, 40);
      saveState(db, "total_follows", tracking.total_follows);
      saveState(db, "next_follow_at", tracking.next_follow_at);
      logAction(db, "follow", action.reason, `@${videoData.author}`, step);
      console.log(`  [Follow #${tracking.total_follows}] @${videoData.author} — ${action.reason}`);
      await humanDelay("between");
      return true;
    }

    case "scroll_next": {
      await scrollToNextVideo(page, path.join(agent.agentDir, "screenshots"));
      tracking.total_scrolls++;
      saveState(db, "total_scrolls", tracking.total_scrolls);
      logAction(db, "scroll_next", action.reason, null, step);
      console.log(`  [Scroll #${tracking.total_scrolls}] Next video — ${action.reason}`);
      await humanDelay("micro");
      return true;
    }

    case "scroll_back": {
      await scrollToPrevVideo(page);
      logAction(db, "scroll_back", action.reason, null, step);
      console.log(`  [Scroll] Previous video — ${action.reason}`);
      await humanDelay("micro");
      return true;
    }

    case "search": {
      const query = action.search_query;
      if (!query) {
        // Pick a random search term
        const terms = engagementRules.search_terms || [];
        if (terms.length === 0) return false;
        action.search_query = terms[rand(0, terms.length - 1)];
      }
      const searchQuery = action.search_query;

      console.log(`  [Search] Searching TikTok for: "${searchQuery}"`);

      // Update tracking BEFORE navigation
      tracking.total_searches++;
      tracking.next_search_at = tracking.total_likes + rand(8, 15);
      saveState(db, "total_searches", tracking.total_searches);
      saveState(db, "next_search_at", tracking.next_search_at);
      logAction(db, "search", searchQuery, null, step);

      try {
        const searchUrl = `https://www.tiktok.com/search?q=${encodeURIComponent(searchQuery)}`;
        await page.goto(searchUrl, { waitUntil: "domcontentloaded", timeout: 30000 });
        await waitForDomStable(page);
        await dismissLoginModal(page, path.join(agent.agentDir, "screenshots"));

        // Scroll search results a bit to load thumbnails
        console.log(`  [Search] Browsing results for "${searchQuery}"...`);
        await humanDelay("think");
        await page.evaluate((amt) => window.scrollBy(0, amt), rand(200, 400));
        await humanDelay("between");

        // Click on a video from the search results to enter full-screen player
        console.log(`  [Search] Clicking a video from results...`);
        const videoClicked = await page.evaluate(() => {
          // TikTok search results: video cards with links to /video/
          const videoLinks = document.querySelectorAll(
            '[data-e2e="search_top-item-list"] a[href*="/video/"], ' +
            '[data-e2e="search-card-desc"] a[href*="/video/"], ' +
            'div[data-e2e="search_top-item"] a[href*="/video/"], ' +
            'a[href*="/video/"]'
          );
          // Pick a random one from the first 6 visible
          const visible = [];
          for (const link of videoLinks) {
            const rect = link.getBoundingClientRect();
            if (rect.top >= -50 && rect.top < window.innerHeight && rect.width > 0) {
              visible.push(link);
            }
            if (visible.length >= 6) break;
          }
          if (visible.length === 0) return false;
          const pick = visible[Math.floor(Math.random() * visible.length)];
          pick.click();
          return true;
        });

        if (videoClicked) {
          await waitForDomStable(page);
          await dismissLoginModal(page, path.join(agent.agentDir, "screenshots"));
          console.log(`  [Search] Entered video player, swiping through videos...`);

          // Swipe through at least 20 videos in the search context
          const swipeCount = rand(20, 30);
          for (let i = 0; i < swipeCount; i++) {
            // Briefly watch the video (1-3s, fast TikTok pace)
            const watchSec = rand(1, 3);
            await sleep(watchSec * 1000);

            // Occasionally like a relevant video (~25% chance)
            if (Math.random() < 0.25) {
              const videoData = await extractCurrentVideoData(page);
              if (!isVideoAlreadyLiked(db, videoData.url, videoData.caption)) {
                await clickLikeButton(page);
                db.prepare(
                  "INSERT INTO liked_videos (video_url, caption, author) VALUES (?, ?, ?)"
                ).run(videoData.url || null, (videoData.caption || "").substring(0, 500), videoData.author || null);
                tracking.total_likes++;
                saveState(db, "total_likes", tracking.total_likes);
                logAction(db, "search_like", videoData.caption?.substring(0, 100), searchQuery, step);
                console.log(`  [Search] Liked @${videoData.author}'s video (${i + 1}/${swipeCount})`);
              }
            }

            // Scroll to next video
            await scrollToNextVideo(page, path.join(agent.agentDir, "screenshots"));
            console.log(`  [Search] Swiped to next video (${i + 1}/${swipeCount})`);
          }
        } else {
          console.log(`  [Search] No clickable videos found in results.`);
        }

        // Return to FYP
        await page.goto("https://www.tiktok.com/foryou", { waitUntil: "domcontentloaded", timeout: 30000 });
        await waitForDomStable(page);
        await dismissLoginModal(page, path.join(agent.agentDir, "screenshots"));
      } catch (err) {
        console.log(`  [Search] Failed: ${err.message}, returning to FYP`);
        await page.goto("https://www.tiktok.com/foryou", { waitUntil: "domcontentloaded", timeout: 30000 });
        await waitForDomStable(page);
      }
      console.log(`  [Search #${tracking.total_searches}] Done searching "${searchQuery}"`);
      return true;
    }

    case "explore": {
      console.log(`  [Explore] Browsing Explore page...`);

      tracking.total_explore_visits++;
      tracking.next_explore_at = tracking.total_likes + rand(10, 20);
      saveState(db, "total_explore_visits", tracking.total_explore_visits);
      saveState(db, "next_explore_at", tracking.next_explore_at);
      logAction(db, "explore", action.reason, null, step);

      try {
        await page.goto("https://www.tiktok.com/explore", { waitUntil: "domcontentloaded", timeout: 30000 });
        await waitForDomStable(page);
        await dismissLoginModal(page, path.join(agent.agentDir, "screenshots"));

        // Scroll a bit to see trending thumbnails
        await humanDelay("think");
        await page.evaluate((amt) => window.scrollBy(0, amt), rand(200, 400));
        await humanDelay("between");

        // Click on a trending video to enter full-screen player
        console.log(`  [Explore] Clicking a trending video...`);
        const videoClicked = await page.evaluate(() => {
          const videoLinks = document.querySelectorAll('a[href*="/video/"]');
          const visible = [];
          for (const link of videoLinks) {
            const rect = link.getBoundingClientRect();
            if (rect.top >= -50 && rect.top < window.innerHeight && rect.width > 0) {
              visible.push(link);
            }
            if (visible.length >= 8) break;
          }
          if (visible.length === 0) return false;
          const pick = visible[Math.floor(Math.random() * visible.length)];
          pick.click();
          return true;
        });

        if (videoClicked) {
          await waitForDomStable(page);
          await dismissLoginModal(page, path.join(agent.agentDir, "screenshots"));
          console.log(`  [Explore] Entered video player, swiping through trending...`);

          const swipeCount = rand(4, 8);
          for (let i = 0; i < swipeCount; i++) {
            await humanDelay("micro");
            const watchSec = rand(1, 4);
            await sleep(watchSec * 1000);

            // Occasionally like (~30% chance)
            if (Math.random() < 0.3) {
              const videoData = await extractCurrentVideoData(page);
              if (!isVideoAlreadyLiked(db, videoData.url, videoData.caption)) {
                await clickLikeButton(page);
                db.prepare(
                  "INSERT INTO liked_videos (video_url, caption, author) VALUES (?, ?, ?)"
                ).run(videoData.url || null, (videoData.caption || "").substring(0, 500), videoData.author || null);
                tracking.total_likes++;
                saveState(db, "total_likes", tracking.total_likes);
                logAction(db, "explore_like", videoData.caption?.substring(0, 100), "explore", step);
                console.log(`  [Explore] Liked @${videoData.author}'s video (${i + 1}/${swipeCount})`);
              }
            }

            await scrollToNextVideo(page, path.join(agent.agentDir, "screenshots"));
            console.log(`  [Explore] Swiped to next video (${i + 1}/${swipeCount})`);
          }
        } else {
          console.log(`  [Explore] No clickable videos found.`);
        }

        // Return to FYP
        await page.goto("https://www.tiktok.com/foryou", { waitUntil: "domcontentloaded", timeout: 30000 });
        await waitForDomStable(page);
        await dismissLoginModal(page, path.join(agent.agentDir, "screenshots"));
      } catch (err) {
        console.log(`  [Explore] Failed: ${err.message}, returning to FYP`);
        await page.goto("https://www.tiktok.com/foryou", { waitUntil: "domcontentloaded", timeout: 30000 });
        await waitForDomStable(page);
      }
      console.log(`  [Explore #${tracking.total_explore_visits}] Done exploring`);
      return true;
    }

    case "view_profile": {
      const videoData = await extractCurrentVideoData(page);
      if (!videoData.author) {
        console.log(`  [Profile] No author detected. Skipping.`);
        return false;
      }

      console.log(`  [Profile] Visiting @${videoData.author}'s profile...`);
      logAction(db, "view_profile", action.reason, `@${videoData.author}`, step);

      try {
        await page.goto(`https://www.tiktok.com/@${videoData.author}`, {
          waitUntil: "domcontentloaded",
          timeout: 30000,
        });
        await waitForDomStable(page);
        await dismissLoginModal(page, path.join(agent.agentDir, "screenshots"));

        // Browse their videos
        await humanDelay("browse");
        const profileScrolls = rand(2, 4);
        for (let i = 0; i < profileScrolls; i++) {
          await page.evaluate((amt) => window.scrollBy(0, amt), rand(200, 500));
          await humanDelay("think");
        }

        // Return to FYP
        await page.goto("https://www.tiktok.com/foryou", { waitUntil: "domcontentloaded", timeout: 30000 });
        await waitForDomStable(page);
        await dismissLoginModal(page, path.join(agent.agentDir, "screenshots"));
      } catch (err) {
        console.log(`  [Profile] Failed: ${err.message}, returning to FYP`);
        await page.goto("https://www.tiktok.com/foryou", { waitUntil: "domcontentloaded", timeout: 30000 });
        await waitForDomStable(page);
      }
      console.log(`  [Profile] Done visiting @${videoData.author}`);
      return true;
    }

    case "navigate_fyp": {
      await page.goto("https://www.tiktok.com/foryou", { waitUntil: "domcontentloaded", timeout: 30000 });
      await waitForDomStable(page);
      await dismissLoginModal(page, path.join(agent.agentDir, "screenshots"));
      logAction(db, "navigate_fyp", action.reason, null, step);
      console.log("  [Navigate] Back to For You page");
      return true;
    }

    case "skip":
    default: {
      logAction(db, "skip", action.reason, null, step);
      console.log(`  [Skip] ${action.reason}`);
      await humanDelay("between");
      return true;
    }
  }
}

// ═══════════════════════════════════════════════
//  MAIN — TikTok vision-driven engagement loop
// ═══════════════════════════════════════════════

async function main() {
  console.log("╔══════════════════════════════════════════════╗");
  console.log("║   TikTok Agent — Engagement (Vision-Driven)  ║");
  console.log("╚══════════════════════════════════════════════╝");

  // 1. Select agent
  const agents = await listReadyAgents();
  if (agents.length === 0) {
    console.error("No agents ready (need background.json + tiktok-cookie.txt).");
    process.exit(1);
  }
  const agent = await selectAgent(agents);
  console.log(`\nSelected: ${agent.name}`);
  const screenshotsDir = path.join(agent.agentDir, "screenshots");

  // 2. Open database
  const dbPath = path.join(agent.agentDir, "tiktok-engagement.db");
  const db = initDB(dbPath);
  const tracking = loadState(db);
  console.log(`Progress: ${tracking.total_likes} likes, ${tracking.total_comments} comments, ${tracking.total_follows} follows, ${tracking.total_scrolls} scrolls`);
  console.log(`Next: comment@${tracking.next_comment_at} likes, follow@${tracking.next_follow_at} likes, search@${tracking.next_search_at} likes`);

  // 3. Load background
  const bgRaw = await fs.readFile(agent.bgPath, "utf-8");
  const bg = JSON.parse(bgRaw);

  // 4. Launch browser
  const curlContent = await fs.readFile(agent.cookiePath, "utf-8");
  const cookies = parseTikTokCookies(curlContent);

  console.log("\nLaunching Chrome...");
  const browser = await puppeteer.launch({
    headless: false,
    args: [
      "--no-sandbox",
      "--disable-setuid-sandbox",
      "--window-size=1080,900",
      "--disable-blink-features=AutomationControlled",
    ],
    defaultViewport: { width: 1080, height: 900 },
  });

  const page = await browser.newPage();

  // Anti-fingerprinting: hide webdriver flag
  await page.evaluateOnNewDocument(() => {
    Object.defineProperty(navigator, "webdriver", { get: () => false });
    // Override navigator.plugins to look non-empty
    Object.defineProperty(navigator, "plugins", {
      get: () => [1, 2, 3, 4, 5],
    });
    // Override navigator.languages
    Object.defineProperty(navigator, "languages", {
      get: () => ["en-US", "en"],
    });
  });

  await page.setCookie(...cookies);
  await page.goto("https://www.tiktok.com/foryou", { waitUntil: "domcontentloaded", timeout: 60000 });
  await waitForDomStable(page);

  // Dismiss any login modal that appears on load
  await dismissLoginModal(page, path.join(agent.agentDir, "screenshots"));

  // Verify login — check if redirected to login page
  const currentUrl = page.url();
  if (currentUrl.includes("/login") || currentUrl.includes("/signup")) {
    console.error("\nCookies expired or invalid. Update tiktok-cookie.txt.");
    await browser.close();
    process.exit(1);
  }
  console.log("Logged in to TikTok.\n");

  // 5. Check for engagement strategy (shared with X.com agent)
  const strategyPath = path.join(agent.agentDir, "engagement-strategy.md");
  let strategyData = null;
  try {
    const strategyContent = await fs.readFile(strategyPath, "utf-8");
    strategyData = parseStrategyMd(strategyContent);
    console.log("  [Strategy] Loaded engagement-strategy.md");
  } catch {
    console.log("  [Strategy] No engagement-strategy.md found. Continuing without strategy data.");
  }

  // 6. Generate TikTok engagement rules from background
  console.log("Generating TikTok engagement rules...");
  const engagementRules = await generateTikTokEngagementRules(bg);

  // 6.5 Merge strategy data into engagement rules
  if (strategyData) {
    const strategyTopics = [
      ...(strategyData.ranked_topics || []),
      ...(strategyData.like_topics || []),
    ];
    const uniqueStrategyTopics = [...new Set(strategyTopics.map((t) => t.toLowerCase()))].map(
      (lower) => strategyTopics.find((t) => t.toLowerCase() === lower)
    );

    if (uniqueStrategyTopics.length > 0) {
      const existingTopics = (engagementRules.like_content || "")
        .split(",")
        .map((t) => t.trim())
        .filter(Boolean);
      const combined = [...uniqueStrategyTopics];
      for (const t of existingTopics) {
        if (!combined.some((s) => s.toLowerCase().includes(t.toLowerCase().substring(0, 10)))) {
          combined.push(t);
        }
      }
      engagementRules.like_content = combined.join(", ");
      console.log(`  [Strategy] Enriched like_content: ${uniqueStrategyTopics.length} data-driven + ${existingTopics.length} persona topics`);
    }

    if (strategyData.skip_topics?.length) {
      const existingSkip = (engagementRules.skip_content || "")
        .split(",")
        .map((t) => t.trim())
        .filter(Boolean);
      const combined = [...new Set([...strategyData.skip_topics, ...existingSkip])];
      engagementRules.skip_content = combined.join(", ");
    }

    engagementRules.strategy_context = {
      tone_profile: strategyData.tone_profile,
      examples: strategyData.examples?.slice(0, 5),
      dos: strategyData.dos,
      donts: strategyData.donts,
      ranked_topics: strategyData.ranked_topics,
    };
  }

  console.log(`  [Rules] Persona: ${engagementRules.personality_summary}`);
  console.log(`  [Rules] Like: ${engagementRules.like_content}`);
  console.log(`  [Rules] Skip: ${engagementRules.skip_content}`);
  console.log(`  [Rules] Comment style: ${engagementRules.comment_style}`);
  console.log(`  [Rules] Follow criteria: ${engagementRules.follow_criteria}`);
  if (strategyData) console.log(`  [Rules] Strategy intelligence: ACTIVE`);
  console.log();

  console.log("Starting TikTok vision-driven engagement loop...\n");
  console.log("Press Ctrl+C to stop.\n");

  // 7. Snapshot → Decide → Watch → Act loop
  let step = 0;
  let consecutiveScrolls = 0;

  while (true) {
    try {
      step++;
      console.log(`\n── Step ${step} ──`);

      // A) Dismiss login modals (TikTok pushes these aggressively)
      await dismissLoginModal(page, path.join(agent.agentDir, "screenshots"));

      // B) Check if we're still on TikTok
      const url = page.url();
      if (!url.includes("tiktok.com") && !url.includes("about:")) {
        console.log(`  [External] Unexpected page: ${url}, navigating back to FYP...`);
        await page.goto("https://www.tiktok.com/foryou", { waitUntil: "domcontentloaded", timeout: 30000 });
        await waitForDomStable(page);
        continue;
      }

      // C) Take snapshot
      const { screenshotBase64, domData } = await takeSnapshot(page);
      console.log(
        `  [Snapshot] ${domData.url} | @${domData.videoData.author || "?"} | ` +
        `liked=${domData.videoData.isLiked} | scrolls_in_row=${consecutiveScrolls}`
      );

      // D) Ask AI what to do
      const action = await decideAction(screenshotBase64, domData, tracking, engagementRules, db);
      console.log(`  [Vision] "${action.page_description}"`);
      console.log(`  [Decision] ${action.action} | watch ${action.watch_time_seconds || 0}s → ${action.reason}`);

      // E) Watch the video for the decided time (simulates real viewing)
      // TikTok pace is fast — skip watch for scrolls, cap at 20s otherwise
      const watchTime = Math.min(action.watch_time_seconds || 1, 20);
      if (action.action !== "scroll_next" && action.action !== "skip" && watchTime > 1) {
        console.log(`  [Watch] Watching for ${watchTime}s...`);
        await sleep(watchTime * 1000);
      }

      // F) Check for CAPTCHA every 2 scrolls
      if (action.action === "scroll_next") {
        consecutiveScrolls++;
        if (consecutiveScrolls % 2 === 0) {
          await checkForCaptcha(page, screenshotsDir);
        }
        if (consecutiveScrolls >= 4) {
          console.log(`  [Feed] ${consecutiveScrolls} scrolls without engagement — searching for relevant content...`);
          const terms = engagementRules.search_terms || [];
          if (terms.length > 0) {
            const query = terms[rand(0, terms.length - 1)];
            await executeAction(
              page,
              { action: "search", search_query: query, reason: "consecutive scroll threshold" },
              tracking, db, step, engagementRules, agent
            );
            consecutiveScrolls = 0;
            continue;
          }
        }
      } else {
        consecutiveScrolls = 0;
      }

      // G) Execute the action
      await executeAction(page, action, tracking, db, step, engagementRules, agent);

      // H) Natural pauses — faster for scrolls (TikTok pace)
      if (action.action === "scroll_next" || action.action === "scroll_back") {
        // Scrolls are fast on TikTok — minimal pause
        await humanDelay("micro");
      } else {
        const pauseRoll = Math.random();
        if (pauseRoll < 0.05) {
          console.log(`  [Pause] Long break...`);
          await humanDelay("longPause");
        } else if (pauseRoll < 0.15) {
          console.log(`  [Pause] Reading pause...`);
          await humanDelay("browse");
        } else {
          await humanDelay("between");
        }
      }
    } catch (err) {
      console.log(`  [Error] ${err.message}`);
      await humanDelay("longPause");
      try {
        await page.goto("https://www.tiktok.com/foryou", { waitUntil: "domcontentloaded", timeout: 30000 });
        await waitForDomStable(page);
        await dismissLoginModal(page, path.join(agent.agentDir, "screenshots"));
      } catch {
        // ignore recovery failure
      }
    }
  }
}

process.on("SIGINT", async () => {
  console.log("\n\nShutting down gracefully...");
  process.exit(0);
});

main().catch((err) => {
  console.error("Fatal error:", err.message);
  process.exit(1);
});
