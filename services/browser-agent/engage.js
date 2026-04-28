import "dotenv/config";
import fs from "fs/promises";
import path from "path";
import readline from "readline";
import { fileURLToPath } from "url";
import puppeteer from "puppeteer";
import OpenAI from "openai";
import Database from "better-sqlite3";
import {
  SELECTORS,
  waitForDomStable,
  resolveElement,
  smartClick,
  smartFill,
  humanDelay,
  forceMouseClick,
  forceMouseClickInArticle,
  getAccessibilitySnapshot,
} from "./browser-helpers.js";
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

// forceMouseClick and forceMouseClickInArticle moved to browser-helpers.js

// ── Cookie parser ──

function parseCookiesFromCurl(curlString) {
  let cookieStr = "";
  const bMatch = curlString.match(/-b\s+'([^']+)'/);
  if (bMatch) cookieStr = bMatch[1];
  if (!cookieStr) {
    const hMatch = curlString.match(/-H\s+'[Cc]ookie:\s*([^']+)'/);
    if (hMatch) cookieStr = hMatch[1];
  }
  if (!cookieStr) throw new Error("No cookies found in cookie.txt");

  return cookieStr.split(";").map((pair) => {
    const [name, ...rest] = pair.trim().split("=");
    return {
      name: name.trim(),
      value: rest.join("=").trim(),
      domain: ".x.com",
      path: "/",
      httpOnly: false,
      secure: true,
    };
  });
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
    const cookiePath = path.join(agentDir, "cookie.txt");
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
  console.log("\nAgents ready for engagement:\n");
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

    CREATE TABLE IF NOT EXISTS tweets (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      text       TEXT NOT NULL,
      source     TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS liked_posts (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      post_text  TEXT NOT NULL,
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

  // Ensure defaults exist
  const defaults = {
    total_likes: 0,
    total_comments: 0,
    total_reposts: 0,
    total_tweets: 0,
    total_site_visits: 0,
    total_searches: 0,
    next_comment_at: rand(5, 8),
    next_site_visit_at: rand(3, 6),
    next_post_at: rand(6, 10),
    next_search_at: rand(4, 7),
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

function saveTweet(db, text, source) {
  db.prepare("INSERT INTO tweets (text, source) VALUES (?, ?)").run(text, source || "organic");
}

function getRecentTweets(db, limit = 20) {
  return db.prepare("SELECT text, source, created_at FROM tweets ORDER BY id DESC LIMIT ?").all(limit);
}

function isPostAlreadyLiked(db, postText) {
  if (!postText || postText.length < 20) return false;
  const snippet = postText.substring(0, 100);
  const row = db.prepare("SELECT id FROM liked_posts WHERE post_text LIKE ? LIMIT 1").get(`%${snippet}%`);
  return !!row;
}

function saveLikedPost(db, postText) {
  if (!postText) return;
  db.prepare("INSERT INTO liked_posts (post_text) VALUES (?)").run(postText.substring(0, 500));
}

function isTweetTooSimilar(db, newTweet) {
  const recent = getRecentTweets(db, 50);
  if (recent.length === 0) return false;
  const newWords = new Set(newTweet.toLowerCase().replace(/[^\w\s]/g, "").split(/\s+/).filter(w => w.length > 3));
  for (const old of recent) {
    const oldWords = new Set(old.text.toLowerCase().replace(/[^\w\s]/g, "").split(/\s+/).filter(w => w.length > 3));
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

// ── Generate engagement rules from background ──

async function generateEngagementRules(bg) {
  // Extract everything relevant from the background — the richer the context, the more specific the rules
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
    decision_style: bg.personality?.decision_making?.style || "",
    education_field: bg.education?.institutions?.map((i) => i.field_of_study).filter(Boolean) || [],
    certifications: bg.education?.certifications?.map((c) => c.name) || [],
    technical_skills: bg.education?.skills?.technical?.map((s) => `${s.skill} (${s.level})`) || [],
    creative_skills: bg.education?.skills?.creative?.map((s) => `${s.skill} (${s.level})`) || [],
    career_headline: bg.career?.headline || "",
    industry: bg.career?.roles?.[0]?.industry || "",
    job_skills: bg.career?.roles?.[0]?.skills_used || [],
    projects: bg.career?.projects?.map((p) => `${p.name}: ${p.summary} [${p.stack_or_tools?.join(", ")}]`) || [],
    work_values: bg.career?.work_preferences?.values || [],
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
    books: bg.hobbies_and_interests?.media_taste?.books || [],
    games: bg.hobbies_and_interests?.media_taste?.games || [],
    favorite_creators: bg.hobbies_and_interests?.media_taste?.creators_or_influencers || [],
    sports: bg.hobbies_and_interests?.sports_and_fitness_interests || [],
    communities: bg.social?.social_circle?.community_membership?.map((c) => c.community) || [],
    communication_style: bg.social?.communication_style?.conflict_style || "",
    cultural_background: bg.culture_and_beliefs?.cultural_background || "",
    politics: bg.culture_and_beliefs?.politics?.orientation || "",
    life_philosophy: bg.culture_and_beliefs?.life_philosophy || "",
    travel_places: bg.travel_and_places?.visited_countries || [],
    travel_style: bg.travel_and_places?.preferred_trip_style || [],
    goals: [
      ...(bg.goals?.short_term_0_6_months?.map((g) => g.goal) || []),
      ...(bg.goals?.mid_term_6_24_months?.map((g) => g.goal) || []),
      ...(bg.goals?.long_term_2_plus_years?.map((g) => g.goal) || []),
    ],
    diet: bg.health?.lifestyle?.diet?.pattern || "",
    diet_restrictions: bg.health?.lifestyle?.diet?.restrictions || [],
    joy_sources: bg.daily_life?.joy_sources || [],
    weekend_activities: bg.daily_life?.typical_weekend?.activities || [],
    work_tools: bg.digital_life?.apps_and_tools?.work_tools || [],
    finance_style: bg.finances?.money_style || "",
    investment_risk: bg.finances?.risk_tolerance || "",
  };

  const response = await openai.chat.completions.create({
    model: "gpt-4o",
    messages: [
      {
        role: "system",
        content: `You are designing the engagement behavior for a social media bot on X.com (Twitter). Given a person's FULL background, generate highly specific and diverse engagement rules.

IMPORTANT: Do NOT be generic. Mine every detail. A software engineer who does landscape photography, reads historical novels, practices yoga, follows sustainable living, loves sci-fi movies, listens to indie pop, and is Chinese-Canadian — each of these is a SEPARATE engagement lane. The bot should engage with ALL of them, not just "tech and sustainability".

Return JSON only:
{
  "like_topics": [
    "specific topic 1",
    "specific topic 2",
    ...at least 15-20 distinct topics
  ],
  "skip_topics": [
    "specific topic to avoid 1",
    ...at least 5-8 topics
  ],
  "comment_style": "how they comment — tone, vocabulary, emoji use, typical length",
  "repost_criteria": "specific types of posts they'd share, tied to their actual interests",
  "personality_summary": "2-3 sentence persona for the bot — specific, not generic",
  "browse_sites": ["url1", "url2", "url3", "url4", "url5"],
  "browse_reasoning": "why each site, tied to specific interests",
  "search_queries": ["query1", "query2", "query3", "query4", "query5", "query6", "query7", "query8", "query9", "query10"]
}

like_topics MUST be specific and diverse. Not "technology" but "Python performance optimization, React UI patterns, open source contributions". Not "photography" but "landscape photography techniques, golden hour shots, camera gear reviews, Lightroom presets". Cover ALL dimensions: career, hobbies, media taste, sports, culture, food, travel, goals, values, current events they'd care about.

skip_topics should be things this specific person would genuinely not engage with based on their personality and values.

browse_sites: 4-6 real URLs matching their diverse interests — NOT just career sites. A yoga practitioner might browse yogajournal.com, a photographer might browse 500px.com, a reader might browse goodreads.com. Mix professional and personal.`,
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

  // Normalize like_topics to string if array (for the system prompt)
  if (Array.isArray(rules.like_topics)) {
    rules.like_topics = rules.like_topics.join(", ");
  }
  if (Array.isArray(rules.skip_topics)) {
    rules.skip_topics = rules.skip_topics.join(", ");
  }

  return rules;
}

// ── Compose a viral tweet using strategy intelligence + visible feed context ──

async function composeViralTweet(engagementRules, db, visiblePosts) {
  const recentTweets = getRecentTweets(db, 20);
  const recentTweetsStr = recentTweets.length > 0
    ? recentTweets.map((t, i) => `  ${i + 1}. "${t.text.substring(0, 150)}"`).join("\n")
    : "  (none yet)";

  // Extract strategy context if available
  const strat = engagementRules.strategy_context || {};
  const examplesStr = (strat.examples || [])
    .map((e, i) => `  ${i + 1}. "${(e.text || "").substring(0, 250)}" [${e.likes || 0} likes, ${e.retweets || 0} RTs]`)
    .join("\n") || "  (no examples)";

  const toneStr = strat.tone_profile?.summary || strat.tone_profile?.voice || "";
  const dosStr = (strat.dos || []).slice(0, 5).join(", ") || "";
  const dontsStr = (strat.donts || []).slice(0, 5).join(", ") || "";
  const topicsStr = (strat.ranked_topics || [])
    .slice(0, 8)
    .map(t => typeof t === "string" ? t : t.topic || t.name)
    .join(", ") || engagementRules.like_topics || "";

  // Build feed context — what's currently visible that could inspire a reaction
  const feedContext = (visiblePosts || [])
    .filter(p => p.text && p.text.length > 30)
    .slice(0, 5)
    .map((p, i) => `  ${i + 1}. "${p.text.substring(0, 150)}"`)
    .join("\n") || "  (nothing notable on screen)";

  const response = await openai.chat.completions.create({
    model: "gpt-4o",
    messages: [
      {
        role: "system",
        content: `You are ${engagementRules.personality_summary}

Your ONE job: write a single tweet that has VIRAL POTENTIAL. Not a safe, boring tweet. A tweet people will like, RT, and reply to.

WHAT GOES VIRAL ON X:
- Hot takes that make people go "damn she's right" or "wait, no way"
- Relatable observations that make people tag their friends
- Contrarian opinions on topics in your niche ("unpopular opinion: ...")
- Vulnerable personal moments that feel authentic ("ngl i almost cried editing these photos today")
- Funny one-liners or self-deprecating humor
- Mini-stories in 1-2 sentences that hook and surprise
- Strong opinions stated with confidence, not hedge words
- Questions that bait engagement ("what's the first photo you ever took that made you feel like a real photographer?")
- Spicy takes on industry trends

WHAT DOES NOT GO VIRAL (NEVER DO THESE):
- Generic motivational statements ("keep creating!", "follow your passion")
- Announcements nobody cares about ("just finished editing")
- AI-sounding prose with perfect grammar
- Anything that starts with "Just", "So", "I think", "As someone who"
- Safe, agreeable, committee-approved content
- Content that sounds like a LinkedIn post or press release
- Descriptions of what you're doing ("working on photos today")
- Hashtag-stuffed posts

YOUR NICHE TOPICS: ${topicsStr}
YOUR TONE: ${toneStr}
DO: ${dosStr}
DON'T: ${dontsStr}

VIRAL POSTS IN YOUR NICHE (study these — match their energy, not their words):
${examplesStr}

WHAT'S ON YOUR FEED RIGHT NOW (react to these if something sparks a thought):
${feedContext}

YOUR RECENT TWEETS (NEVER repeat similar content or topics):
${recentTweetsStr}

PICK ONE FORMAT randomly:
1. Hot take / spicy opinion
2. Relatable "that moment when..." observation
3. Question that baits replies
4. Mini personal story (1-2 sentences, emotionally honest)
5. Contrarian opinion on a trending topic in your niche
6. Self-deprecating joke about your work
7. Bold statement + no explanation
8. Reaction to something on your feed

RULES:
- MAX 280 characters
- Write in your natural voice (young, creative, slightly chaotic, confident)
- lowercase is fine, fragments are fine, personality > grammar
- If you can't think of anything genuinely good, return null — a mediocre tweet is worse than no tweet
- NEVER repeat a topic or sentiment from your recent tweets

Return JSON only:
{
  "tweet": "the tweet text, or null if nothing good comes to mind",
  "format": "which format you picked (1-8)",
  "hook": "what makes this tweet engaging in 5 words"
}`,
      },
    ],
    temperature: 0.95,
    response_format: { type: "json_object" },
    max_tokens: 400,
  });

  try {
    const result = JSON.parse(response.choices[0].message.content);
    if (result.tweet) {
      console.log(`  [Compose] Format: ${result.format} | Hook: ${result.hook}`);
    }
    return result.tweet || null;
  } catch {
    return null;
  }
}

// ── Take snapshot → returns base64 screenshot + DOM post data ──

async function takeSnapshot(page) {
  const screenshotBuf = await page.screenshot({ encoding: "binary" });
  const screenshotBase64 = screenshotBuf.toString("base64");

  // Also extract DOM data for clickable elements
  const domData = await page.evaluate(() => {
    const articles = document.querySelectorAll('article[data-testid="tweet"]');
    const posts = [];
    let idx = 0;

    for (const article of articles) {
      const rect = article.getBoundingClientRect();
      if (rect.top < -100 || rect.top > window.innerHeight + 100) {
        idx++;
        continue;
      }

      const textEl = article.querySelector('[data-testid="tweetText"]');
      const text = textEl ? textEl.innerText.trim() : "";

      const likeBtn = article.querySelector('[data-testid="like"]');
      const unlikeBtn = article.querySelector('[data-testid="unlike"]');
      const retweetBtn = article.querySelector('[data-testid="retweet"]');
      const replyBtn = article.querySelector('[data-testid="reply"]');

      posts.push({
        index: idx,
        text: text.substring(0, 400),
        already_liked: !!unlikeBtn,
        can_like: !!likeBtn,
        can_repost: !!retweetBtn,
        can_reply: !!replyBtn,
        y_position: Math.round(rect.top),
      });

      idx++;
    }

    return {
      url: window.location.href,
      scroll_y: window.scrollY,
      page_height: document.body.scrollHeight,
      viewport_height: window.innerHeight,
      posts,
    };
  });

  return { screenshotBase64, domData };
}

// ── Vision AI: analyze snapshot and decide next action ──

async function decideAction(screenshotBase64, domData, tracking, engagementRules, db) {
  const postsInfo = domData.posts
    .map(
      (p, i) => {
        const alreadyLikedInDB = isPostAlreadyLiked(db, p.text);
        return `[${i}] idx=${p.index} | liked=${p.already_liked || alreadyLikedInDB} | "${p.text.substring(0, 120)}..."`;
      }
    )
    .join("\n");

  // Get recent tweets for deduplication context
  const recentTweets = getRecentTweets(db, 10);
  const recentTweetsStr = recentTweets.length > 0
    ? recentTweets.map((t, i) => `  ${i + 1}. "${t.text.substring(0, 100)}"`).join("\n")
    : "  (none yet)";

  const sitesList = engagementRules.browse_sites?.length
    ? engagementRules.browse_sites.map((s) => `  - ${s}`).join("\n")
    : "  (none configured)";

  const siteVisitReady = tracking.total_likes >= (tracking.next_site_visit_at || 0);
  const commentReady = tracking.total_likes >= (tracking.next_comment_at || 0);
  const postReady = tracking.total_likes >= (tracking.next_post_at || 0);

  // Get recent search queries for search action
  const searchQueries = engagementRules.search_queries || [];
  const searchReady = tracking.total_likes >= (tracking.next_search_at || 0);

  const systemPrompt = `You are an X.com engagement agent acting as: ${engagementRules.personality_summary}

You see a screenshot of the current browser state and a list of visible posts with their DOM indices.

YOUR STATS:
- Likes: ${tracking.total_likes} | Comments: ${tracking.total_comments} | Reposts: ${tracking.total_reposts} | Tweets: ${tracking.total_tweets || 0} | Site visits: ${tracking.total_site_visits || 0} | Searches: ${tracking.total_searches || 0}

THRESHOLDS:
- Comment READY: ${commentReady ? "YES — you SHOULD comment on the next good post" : `No — due at like #${tracking.next_comment_at}`}
- Site visit READY: ${siteVisitReady ? "YES — you SHOULD visit a site soon" : `No — due at like #${tracking.next_site_visit_at}`}
- Original post READY: ${postReady ? "YES — you SHOULD write an original tweet about something on your mind" : `No — due at like #${tracking.next_post_at}`}
- Search READY: ${searchReady ? "YES — you could do a Google search" : `No — due at like #${tracking.next_search_at}`}

PRIORITY ORDER (follow this):
1. If "Site visit READY: YES" → pick visit_site OR search_google. Alternate between them.
2. If "Original post READY: YES" → pick post_tweet. Write something UNIQUE (see your recent tweets below).
3. If "Comment READY: YES" → comment on a good post.
4. Otherwise → like, repost, or scroll.

HUMAN BEHAVIOR RULES — ACT NATURAL:
- You are in WARMUP MODE — your likes train X's algorithm. ~80% of your likes MUST match your interests/topics listed below. ~20% can be genuinely exceptional posts (viral, hilarious, truly insightful).
- Do NOT like posts just because they exist or are "mildly interesting". If nothing on screen matches your interests, SCROLL. It's better to scroll 5 times than to like irrelevant content.
- Before liking, ask: "Would this person genuinely engage with this topic?" If the answer isn't a clear YES, scroll past it.
- NEVER like a post that shows "liked=true" in the list — it's already liked.
- Mix up your actions: like a few posts, then scroll, then maybe comment. Don't do the same action repeatedly.
- When scrolling, vary the reason — sometimes you're looking for something specific, sometimes just browsing casually.

RULES:
- LIKE: ONLY posts about ${engagementRules.like_topics}. Exception: ~20% of likes can be genuinely exceptional posts (viral, laugh-out-loud funny, deeply insightful) even if off-topic. NEVER like generic/mediocre posts just to engage. SKIP: ${engagementRules.skip_topics}, already liked posts (liked=true).
- COMMENT: Pick a post worth replying to. You do NOT need to write the comment text — just set comment_text to null. The system will open the thread, read existing high-engagement replies, and write a human-sounding comment based on those.
- REPOST: ${engagementRules.repost_criteria}.
- SCROLL: when most visible posts are already liked or truly uninteresting. Vary scroll amount.
- VISIT_SITE: pick a site from the list below.
- SEARCH_GOOGLE: search for something you're curious about from the search queries list.
- POST_TWEET: when you feel like posting, just set action to "post_tweet" — the tweet text will be composed separately by a specialized viral content writer. You don't need to write tweet_text, just decide WHEN to post.
- If on a non-feed page (login, compose, etc.), describe what you see and suggest navigation.

BROWSE SITES:
${sitesList}
${engagementRules.browse_reasoning || ""}

SEARCH QUERIES (pick one if search action):
${searchQueries.map(q => `  - ${q}`).join("\n") || "  (none configured)"}

YOUR RECENT TWEETS (DO NOT repeat similar content):
${recentTweetsStr}

${engagementRules.strategy_context ? `STRATEGY INTELLIGENCE (data-driven, from real X.com research):
- Top topics: ${engagementRules.strategy_context.ranked_topics?.slice(0, 8).map(t => typeof t === 'string' ? t : t.topic || t.name).join(", ") || "N/A"}
- Tone: ${engagementRules.strategy_context.tone_profile?.summary || engagementRules.strategy_context.tone_profile?.voice || JSON.stringify(engagementRules.strategy_context.tone_profile || {}).substring(0, 200)}
- Do: ${engagementRules.strategy_context.dos?.slice(0, 5).join("; ") || "N/A"}
- Don't: ${engagementRules.strategy_context.donts?.slice(0, 5).join("; ") || "N/A"}
- Example winning post: "${engagementRules.strategy_context.examples?.[0]?.text?.substring(0, 200) || "N/A"}"
` : ""}Return ONLY JSON:
{
  "page_description": "brief description of what you see on screen",
  "action": "like" | "comment" | "repost" | "scroll" | "navigate_home" | "post_tweet" | "visit_site" | "search_google" | "skip",
  "target_post_index": <DOM index from the list, or null>,
  "comment_text": null,
  "tweet_text": null,
  "navigate_url": "full URL if action is visit_site, else null",
  "search_query": "query if action is search_google, else null",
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
            text: `Current URL: ${domData.url}\nScroll: ${domData.scroll_y}/${domData.page_height}\n\nVisible posts:\n${postsInfo || "(no posts detected)"}`,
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

// ── Profile check & update ──

async function generateBioFromBackground(bg) {
  const fields = {
    name: bg.identity?.preferred_name || bg.identity?.legal_name || "",
    self_description: bg.personality?.self_description || "",
    interests: bg.hobbies_and_interests?.interests?.map((i) => i.topic).join(", ") || "",
    hobbies: bg.hobbies_and_interests?.hobbies?.map((h) => h.name).join(", ") || "",
    career: bg.career?.headline || "",
    values: bg.personality?.values?.join(", ") || "",
  };

  const response = await openai.chat.completions.create({
    model: "gpt-4o",
    messages: [
      {
        role: "system",
        content: `Generate a natural, engaging Twitter/X bio for this person. Max 160 characters. No quotes around it. Make it feel authentic and human — not corporate or cringe. Can include an emoji or two if it fits naturally.`,
      },
      {
        role: "user",
        content: `Name: ${fields.name}\nAbout: ${fields.self_description}\nInterests: ${fields.interests}\nHobbies: ${fields.hobbies}\nCareer: ${fields.career}\nValues: ${fields.values}`,
      },
    ],
    temperature: 0.8,
    max_tokens: 100,
  });

  return response.choices[0].message.content.trim();
}

function buildDesiredProfile(bg, generatedBio) {
  return {
    displayName: bg.identity?.preferred_name || bg.identity?.legal_name || "Unknown",
    bio: generatedBio,
    location: bg.identity?.location?.city
      ? `${bg.identity.location.city}, ${bg.identity.location.country || ""}`
      : bg.identity?.location?.country || "",
  };
}

async function readCurrentProfile(page) {
  // Click the profile link in the sidebar
  const profileClicked = await smartClick(page, "profileLink", { fallbackToMouse: true });
  if (!profileClicked) {
    // Fallback: navigate via URL — try to extract username from page
    const username = await page.evaluate(() => {
      const link = document.querySelector('a[data-testid="AppTabBar_Profile_Link"]');
      if (link) return link.getAttribute("href")?.replace("/", "");
      return null;
    });
    if (username) {
      await page.goto(`https://x.com/${username}`, { waitUntil: "domcontentloaded", timeout: 60000 });
    } else {
      throw new Error("Cannot find profile link");
    }
  }
  await waitForDomStable(page);

  const screenshotBuf = await page.screenshot({ encoding: "binary" });
  const screenshotBase64 = screenshotBuf.toString("base64");

  const response = await openai.chat.completions.create({
    model: "gpt-4o",
    messages: [
      {
        role: "system",
        content: `You are looking at an X.com (Twitter) profile page. Extract the following information from the screenshot:
1. The display name (the bold name at the top of the profile)
2. The bio text (below the name)
3. The location (if shown, usually near a pin icon)
4. Whether the profile avatar/photo is a custom uploaded image or the default egg/silhouette avatar

Return JSON only:
{
  "displayName": "the name or empty string",
  "bio": "the bio text or empty string",
  "location": "the location or empty string",
  "hasCustomAvatar": true/false
}`,
      },
      {
        role: "user",
        content: [
          {
            type: "image_url",
            image_url: { url: `data:image/png;base64,${screenshotBase64}` },
          },
          { type: "text", text: "Extract the profile information from this screenshot." },
        ],
      },
    ],
    temperature: 0.1,
    response_format: { type: "json_object" },
    max_tokens: 300,
  });

  const current = JSON.parse(response.choices[0].message.content);
  return { screenshotBase64, current };
}

async function checkAvatarMatch(profileScreenshotBase64, avatarPath) {
  // Read the agent's front.png
  const avatarBuf = await fs.readFile(avatarPath);
  const avatarBase64 = avatarBuf.toString("base64");

  const response = await openai.chat.completions.create({
    model: "gpt-4o",
    messages: [
      {
        role: "system",
        content: `You are comparing two images. The first image is a screenshot of an X.com (Twitter) profile page — look at the circular profile avatar/photo on that page. The second image is the reference photo that the profile avatar SHOULD look like.

Determine if the profile avatar matches the reference photo. They match if they show the same person/character/face, even if cropped differently or slightly different quality. They do NOT match if they show different people, a default avatar, or a completely different image.

Return JSON only:
{
  "avatarMatches": true/false,
  "reason": "brief explanation"
}`,
      },
      {
        role: "user",
        content: [
          {
            type: "image_url",
            image_url: { url: `data:image/png;base64,${profileScreenshotBase64}` },
          },
          {
            type: "image_url",
            image_url: { url: `data:image/png;base64,${avatarBase64}` },
          },
          { type: "text", text: "Does the profile avatar in the first image match the reference photo in the second image?" },
        ],
      },
    ],
    temperature: 0.1,
    response_format: { type: "json_object" },
    max_tokens: 200,
  });

  return JSON.parse(response.choices[0].message.content);
}

function compareProfiles(current, desired, avatarNeedsUpdate, avatarPath) {
  const updates = {};
  let needsUpdate = false;

  // Compare display name
  if (current.displayName.trim().toLowerCase() !== desired.displayName.trim().toLowerCase()) {
    updates.displayName = desired.displayName;
    needsUpdate = true;
  }

  // Compare bio using word-overlap ratio
  const currentWords = new Set(current.bio.toLowerCase().split(/\s+/).filter(Boolean));
  const desiredWords = new Set(desired.bio.toLowerCase().split(/\s+/).filter(Boolean));
  if (currentWords.size === 0 && desiredWords.size > 0) {
    updates.bio = desired.bio;
    needsUpdate = true;
  } else if (desiredWords.size > 0) {
    let overlap = 0;
    for (const w of desiredWords) {
      if (currentWords.has(w)) overlap++;
    }
    const ratio = overlap / desiredWords.size;
    if (ratio < 0.5) {
      updates.bio = desired.bio;
      needsUpdate = true;
    }
  }

  // Compare location
  const curLoc = current.location.trim().toLowerCase();
  const desLoc = desired.location.trim().toLowerCase();
  if (desLoc && curLoc !== desLoc && !curLoc.includes(desLoc) && !desLoc.includes(curLoc)) {
    updates.location = desired.location;
    needsUpdate = true;
  }

  // Check avatar
  if (avatarNeedsUpdate && avatarPath) {
    updates.avatar = avatarPath;
    needsUpdate = true;
  }

  return { needsUpdate, updates };
}

async function handleCropDialog(page) {
  await waitForDomStable(page);
  // Try to find and click Apply button
  const applied = await page.evaluate(() => {
    // Look for Apply button by text content
    const buttons = Array.from(document.querySelectorAll('div[role="button"], button'));
    for (const btn of buttons) {
      const text = btn.textContent?.trim();
      if (text === "Apply" || text === "Save") {
        btn.click();
        return true;
      }
    }
    return false;
  });

  if (applied) {
    console.log("  [Profile] Applied crop.");
    await waitForDomStable(page);
    return;
  }

  // Fallback: press Enter
  console.log("  [Profile] No Apply button found, pressing Enter...");
  await page.keyboard.press("Enter");
  await waitForDomStable(page);
}

async function setInputValue(page, selector, value) {
  // React-compatible: set value via native setter then dispatch events
  const result = await page.evaluate((sel, val) => {
    const el = document.querySelector(sel);
    if (!el) return { found: false };

    // Focus the element
    el.focus();
    el.click();

    // Use the native setter to bypass React's controlled input
    const isTextarea = el.tagName === "TEXTAREA";
    const proto = isTextarea ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
    const nativeSetter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
    if (nativeSetter) {
      nativeSetter.call(el, val);
    } else {
      el.value = val;
    }

    // Dispatch events React listens for
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));

    return { found: true, currentValue: el.value };
  }, selector, value);

  if (!result.found) return false;
  console.log(`  [Profile]   → Set "${selector}" = "${value.substring(0, 40)}${value.length > 40 ? "..." : ""}" (read back: "${(result.currentValue || "").substring(0, 40)}")`);
  await humanDelay("micro");
  return true;
}

async function setFieldByVision(page, fieldName, value) {
  // Fallback: use keyboard to fill the field — click it first, select all, type
  // Locate the field by scanning all inputs/textareas in the modal
  const filled = await page.evaluate((name, val) => {
    // Try multiple strategies to find the field
    const selectors = [
      `input[name="${name}"]`,
      `textarea[name="${name}"]`,
      `[data-testid="${name}"]`,
      `[aria-label="${name}"]`,
    ];

    for (const sel of selectors) {
      const el = document.querySelector(sel);
      if (el) {
        el.focus();
        el.click();
        // Native setter
        const isTextarea = el.tagName === "TEXTAREA";
        const proto = isTextarea ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
        const nativeSetter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
        if (nativeSetter) nativeSetter.call(el, val);
        else el.value = val;
        el.dispatchEvent(new Event("input", { bubbles: true }));
        el.dispatchEvent(new Event("change", { bubbles: true }));
        return { found: true, selector: sel };
      }
    }

    // Last resort: find by placeholder or label text
    const allInputs = [...document.querySelectorAll("input, textarea")];
    for (const el of allInputs) {
      const placeholder = (el.placeholder || "").toLowerCase();
      const ariaLabel = (el.getAttribute("aria-label") || "").toLowerCase();
      const nameAttr = (el.name || "").toLowerCase();
      const target = name.toLowerCase();
      if (placeholder.includes(target) || ariaLabel.includes(target) || nameAttr.includes(target)) {
        el.focus();
        el.click();
        const isTextarea = el.tagName === "TEXTAREA";
        const proto = isTextarea ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
        const nativeSetter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
        if (nativeSetter) nativeSetter.call(el, val);
        else el.value = val;
        el.dispatchEvent(new Event("input", { bubbles: true }));
        el.dispatchEvent(new Event("change", { bubbles: true }));
        return { found: true, selector: `[${nameAttr || placeholder || ariaLabel}]` };
      }
    }

    return { found: false };
  }, fieldName, value);

  if (filled.found) {
    console.log(`  [Profile]   → Field "${fieldName}" filled via ${filled.selector}`);
    await humanDelay("micro");
    return true;
  }

  // Keyboard fallback: Cmd+A to select all, then type
  console.log(`  [Profile]   → Field "${fieldName}" not found by selector, trying keyboard...`);
  return false;
}

async function verifyEditModal(page) {
  // Take screenshot of the edit modal and use vision to confirm it's open and read field states
  const buf = await page.screenshot({ encoding: "binary" });
  const base64 = buf.toString("base64");

  const response = await openai.chat.completions.create({
    model: "gpt-4o",
    messages: [
      {
        role: "system",
        content: `You are looking at a screenshot of X.com (Twitter). Determine if the "Edit profile" modal/dialog is currently open.

If the edit modal IS open, read the current values of all visible text fields (Name, Bio, Location, Website).

Return JSON only:
{
  "modalOpen": true/false,
  "fields": {
    "name": "current value or empty string",
    "bio": "current value or empty string",
    "location": "current value or empty string"
  }
}

If the modal is NOT open, return modalOpen: false and empty fields.`,
      },
      {
        role: "user",
        content: [
          {
            type: "image_url",
            image_url: { url: `data:image/png;base64,${base64}` },
          },
          { type: "text", text: "Is the edit profile modal open? What are the current field values?" },
        ],
      },
    ],
    temperature: 0.1,
    response_format: { type: "json_object" },
    max_tokens: 300,
  });

  return JSON.parse(response.choices[0].message.content);
}

async function applyProfileUpdates(page, updates) {
  // Click "Edit profile" button
  const editClicked = await smartClick(page, "editProfile", { fallbackToMouse: true });
  if (!editClicked) throw new Error("Edit profile button not found");
  await waitForDomStable(page);

  // Verify the edit modal opened
  let modalState = await verifyEditModal(page);
  if (!modalState.modalOpen) {
    console.log("  [Profile] Edit modal didn't open, clicking again...");
    await smartClick(page, "editProfile", { fallbackToMouse: true });
    await waitForDomStable(page);
    modalState = await verifyEditModal(page);
    if (!modalState.modalOpen) {
      throw new Error("Edit profile modal failed to open");
    }
  }
  console.log(`  [Profile] Edit modal open. Current fields — Name: "${modalState.fields?.name}", Bio: "${(modalState.fields?.bio || "").substring(0, 40)}", Location: "${modalState.fields?.location}"`);

  // Upload header/banner if needed (first file input)
  if (updates.header) {
    console.log("  [Profile] Uploading header image...");
    try {
      const fileInputs = await page.$$('input[type="file"]');
      if (fileInputs.length >= 1) {
        await fileInputs[0].uploadFile(updates.header);
        await handleCropDialog(page);
      }
    } catch (err) {
      console.log(`  [Profile] Header upload failed: ${err.message}`);
    }
  }

  // Upload avatar if needed (second file input)
  if (updates.avatar) {
    console.log("  [Profile] Uploading avatar...");
    try {
      const currentInputs = await page.$$('input[type="file"]');
      if (currentInputs.length >= 2) {
        await currentInputs[1].uploadFile(updates.avatar);
        await handleCropDialog(page);
      } else if (currentInputs.length >= 1) {
        await currentInputs[0].uploadFile(updates.avatar);
        await handleCropDialog(page);
      } else {
        console.log("  [Profile] No file input found for avatar.");
      }
    } catch (err) {
      console.log(`  [Profile] Avatar upload failed: ${err.message}`);
    }
  }

  // Fill text fields using React-compatible setter
  if (updates.displayName) {
    console.log(`  [Profile] Setting name: "${updates.displayName}"`);
    let set = await setInputValue(page, 'input[name="displayName"]', updates.displayName);
    if (!set) set = await setFieldByVision(page, "displayName", updates.displayName);
    if (!set) set = await setFieldByVision(page, "Name", updates.displayName);
    if (!set) console.log("  [Profile]   ✗ Could not find name field.");
  }

  if (updates.bio) {
    console.log(`  [Profile] Setting bio: "${updates.bio.substring(0, 60)}..."`);
    let set = await setInputValue(page, 'textarea[name="description"]', updates.bio);
    if (!set) set = await setFieldByVision(page, "description", updates.bio);
    if (!set) set = await setFieldByVision(page, "Bio", updates.bio);
    if (!set) console.log("  [Profile]   ✗ Could not find bio field.");
  }

  if (updates.location) {
    console.log(`  [Profile] Setting location: "${updates.location}"`);
    let set = await setInputValue(page, 'input[name="location"]', updates.location);
    if (!set) set = await setFieldByVision(page, "location", updates.location);
    if (!set) set = await setFieldByVision(page, "Location", updates.location);
    if (!set) console.log("  [Profile]   ✗ Could not find location field.");
  }

  // Verify fields before saving — screenshot the modal to confirm
  console.log("  [Profile] Verifying fields before save...");
  await humanDelay("micro");
  const preCheck = await verifyEditModal(page);
  if (preCheck.modalOpen) {
    const f = preCheck.fields || {};
    console.log(`  [Profile] Pre-save state — Name: "${f.name}", Bio: "${(f.bio || "").substring(0, 40)}", Location: "${f.location}"`);

    // Check if fields actually updated
    if (updates.displayName && f.name && f.name.trim().toLowerCase() !== updates.displayName.trim().toLowerCase()) {
      console.log(`  [Profile]   ⚠ Name field shows "${f.name}" instead of "${updates.displayName}", retrying with keyboard...`);
      // Keyboard fallback: click the field, Cmd+A, type
      const nameInput = await page.$('input[name="displayName"]') || await page.$('input[placeholder*="Name" i]');
      if (nameInput) {
        await nameInput.click();
        await humanDelay("micro");
        await page.keyboard.down("Meta");
        await page.keyboard.press("a");
        await page.keyboard.up("Meta");
        await humanDelay("micro");
        await page.keyboard.type(updates.displayName, { delay: 30 });
        await humanDelay("micro");
      }
    }

    if (updates.bio && f.bio && !(f.bio.toLowerCase().includes(updates.bio.substring(0, 20).toLowerCase()))) {
      console.log(`  [Profile]   ⚠ Bio field didn't update, retrying with keyboard...`);
      const bioInput = await page.$('textarea[name="description"]') || await page.$('textarea');
      if (bioInput) {
        await bioInput.click();
        await humanDelay("micro");
        await page.keyboard.down("Meta");
        await page.keyboard.press("a");
        await page.keyboard.up("Meta");
        await humanDelay("micro");
        await page.keyboard.type(updates.bio, { delay: 20 });
        await humanDelay("micro");
      }
    }

    if (updates.location && f.location && f.location.trim().toLowerCase() !== updates.location.trim().toLowerCase()) {
      console.log(`  [Profile]   ⚠ Location field didn't update, retrying with keyboard...`);
      const locInput = await page.$('input[name="location"]') || await page.$('input[placeholder*="Location" i]');
      if (locInput) {
        await locInput.click();
        await humanDelay("micro");
        await page.keyboard.down("Meta");
        await page.keyboard.press("a");
        await page.keyboard.up("Meta");
        await humanDelay("micro");
        await page.keyboard.type(updates.location, { delay: 30 });
        await humanDelay("micro");
      }
    }
  }

  // Click Save
  await humanDelay("micro");
  const saveClicked = await smartClick(page, "saveProfile", { fallbackToMouse: true });
  if (saveClicked) {
    console.log("  [Profile] Clicked Save.");
    await waitForDomStable(page);
  } else {
    const saved = await page.evaluate(() => {
      const buttons = Array.from(document.querySelectorAll('div[role="button"], button'));
      for (const btn of buttons) {
        if (btn.textContent?.trim() === "Save") {
          btn.click();
          return true;
        }
      }
      return false;
    });
    if (saved) {
      console.log("  [Profile] Clicked Save (fallback).");
      await waitForDomStable(page);
    } else {
      console.log("  [Profile] Could not find Save button — pressing Enter...");
      await page.keyboard.press("Enter");
      await waitForDomStable(page);
    }
  }
}

async function checkHeaderMatch(profileScreenshotBase64, headerPath) {
  const headerBuf = await fs.readFile(headerPath);
  const headerBase64 = headerBuf.toString("base64");

  const response = await openai.chat.completions.create({
    model: "gpt-4o",
    messages: [
      {
        role: "system",
        content: `You are comparing two images. The first image is a screenshot of an X.com (Twitter) profile page — look at the wide banner/header image at the top of the profile. The second image is the reference photo that should be used as the header.

Determine if the profile header/banner matches or is derived from the reference photo. They match if they show the same scene/person/content, even if cropped differently. They do NOT match if the header is the default blank/gray banner or shows completely different content.

Return JSON only:
{
  "headerMatches": true/false,
  "reason": "brief explanation"
}`,
      },
      {
        role: "user",
        content: [
          {
            type: "image_url",
            image_url: { url: `data:image/png;base64,${profileScreenshotBase64}` },
          },
          {
            type: "image_url",
            image_url: { url: `data:image/png;base64,${headerBase64}` },
          },
          { type: "text", text: "Does the profile header/banner in the first image match the reference photo in the second image?" },
        ],
      },
    ],
    temperature: 0.1,
    response_format: { type: "json_object" },
    max_tokens: 200,
  });

  return JSON.parse(response.choices[0].message.content);
}

async function checkAndUpdateProfile(page, bg, agentDir) {
  console.log("\n── Profile Check ──");

  try {
    // 1. Generate bio from background
    console.log("  [Profile] Generating bio from background...");
    const generatedBio = await generateBioFromBackground(bg);
    console.log(`  [Profile] Generated bio: "${generatedBio}"`);

    // 2. Build desired profile
    const desired = buildDesiredProfile(bg, generatedBio);
    console.log(`  [Profile] Desired — Name: "${desired.displayName}", Location: "${desired.location}"`);

    // 3. Resolve image paths
    const avatarPath = path.join(agentDir, "photos", "creation", "front.png");
    const headerPath = path.join(agentDir, "photos", "creation", "back.png");
    let avatarExists = false;
    let headerExists = false;
    try { await fs.access(avatarPath); avatarExists = true; } catch {}
    try { await fs.access(headerPath); headerExists = true; } catch {}

    const screenshotsDir = path.join(agentDir, "screenshots");
    await fs.mkdir(screenshotsDir, { recursive: true });

    // 4. Read current profile
    console.log("  [Profile] Reading current profile...");
    const { screenshotBase64, current } = await readCurrentProfile(page);

    const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
    await fs.writeFile(
      path.join(screenshotsDir, `profile_check_${timestamp}.png`),
      Buffer.from(screenshotBase64, "base64")
    );

    console.log(`  [Profile] Current — Name: "${current.displayName}", Bio: "${current.bio?.substring(0, 60) || ""}", Location: "${current.location}", Custom avatar: ${current.hasCustomAvatar}`);

    // 5. Check avatar
    let avatarNeedsUpdate = false;
    if (avatarExists) {
      if (!current.hasCustomAvatar) {
        console.log("  [Profile] Default avatar → needs update.");
        avatarNeedsUpdate = true;
      } else {
        console.log("  [Profile] Checking avatar match...");
        const match = await checkAvatarMatch(screenshotBase64, avatarPath);
        console.log(`  [Profile] Avatar match: ${match.avatarMatches} — ${match.reason}`);
        avatarNeedsUpdate = !match.avatarMatches;
      }
    }

    // 6. Check header
    let headerNeedsUpdate = false;
    if (headerExists) {
      console.log("  [Profile] Checking header match...");
      const headerMatch = await checkHeaderMatch(screenshotBase64, headerPath);
      console.log(`  [Profile] Header match: ${headerMatch.headerMatches} — ${headerMatch.reason}`);
      headerNeedsUpdate = !headerMatch.headerMatches;
    }

    // 7. Compare text fields
    const { needsUpdate, updates } = compareProfiles(current, desired, avatarNeedsUpdate, avatarExists ? avatarPath : null);
    if (headerNeedsUpdate) updates.header = headerPath;

    const anythingToUpdate = needsUpdate || headerNeedsUpdate;

    if (!anythingToUpdate) {
      console.log("  [Profile] ✓ Profile is correct. Moving on.");
    } else {
      const updateKeys = Object.keys(updates);
      console.log(`  [Profile] Updates needed: ${updateKeys.join(", ")}`);

      // Apply updates
      await applyProfileUpdates(page, updates);
      console.log("  [Profile] Updates applied.");

      // One verification pass
      console.log("  [Profile] Verifying...");
      await waitForDomStable(page);
      const { screenshotBase64: verifyShot, current: verified } = await readCurrentProfile(page);
      await fs.writeFile(
        path.join(screenshotsDir, `profile_verify_${timestamp}.png`),
        Buffer.from(verifyShot, "base64")
      );
      console.log(`  [Profile] After update — Name: "${verified.displayName}", Bio: "${verified.bio?.substring(0, 60) || ""}", Location: "${verified.location}", Custom avatar: ${verified.hasCustomAvatar}`);

      // Check what still doesn't match
      const remaining = [];
      if (updates.displayName && verified.displayName.trim().toLowerCase() !== desired.displayName.trim().toLowerCase()) remaining.push("name");
      if (updates.avatar && !verified.hasCustomAvatar) remaining.push("avatar");
      if (remaining.length > 0) {
        console.log(`  [Profile] ⚠ Some updates may not have applied: ${remaining.join(", ")}. Continuing anyway.`);
      } else {
        console.log("  [Profile] ✓ Verified — updates applied successfully.");
      }
    }

    // Navigate home
    await page.goto("https://x.com/home", { waitUntil: "domcontentloaded", timeout: 60000 });
    await waitForDomStable(page);
    console.log("  [Profile] Done.\n");
  } catch (err) {
    console.log(`  [Profile] Error: ${err.message}`);
    try {
      await page.keyboard.press("Escape");
      await humanDelay("between");
      await page.keyboard.press("Escape");
      await humanDelay("micro");
      await page.goto("https://x.com/home", { waitUntil: "domcontentloaded", timeout: 60000 });
      await waitForDomStable(page);
    } catch {
      // ignore recovery failure
    }
    console.log("  [Profile] Continuing to engagement loop...\n");
  }
}

// ── External site visit flow (human-like browsing) ──

async function browseExternalSite(page, engagementRules, tracking, agent, db) {
  const currentUrl = page.url();
  console.log(`  [Browse] Arrived at ${currentUrl}, browsing naturally...`);

  // Step 1: Initial page load — read the page like a human
  await humanDelay("think");

  // Step 2: Scroll down a bit to see more content (like reading)
  const scrollSteps = rand(2, 4);
  const impressions = [];

  for (let i = 0; i < scrollSteps; i++) {
    // Take a reading pause — humans don't scroll at constant speed
    await humanDelay("browse");

    // Scroll down variable amount
    const scrollAmount = rand(200, 600);
    await page.evaluate((amount) => window.scrollBy(0, amount), scrollAmount);
    await humanDelay("between");

    // Occasionally take a snapshot to "read" what's on screen
    if (i === 0 || i === scrollSteps - 1) {
      const buf = await page.screenshot({ encoding: "binary" });
      impressions.push({
        base64: buf.toString("base64"),
        scrollY: await page.evaluate(() => window.scrollY),
      });
    }
  }

  // Step 3: Sometimes scroll back up (humans do this)
  if (Math.random() < 0.3) {
    console.log(`  [Browse] Scrolling back up to re-read something...`);
    await page.evaluate(() => window.scrollBy(0, -300));
    await humanDelay("think");
  }

  // Step 4: Decide if site visit sparked something worth tweeting (~40% chance)
  console.log(`  [Browse] Done browsing ${currentUrl}. Checking if anything's tweet-worthy...`);

  if (Math.random() < 0.4) {
    // Use composeViralTweet with the browsed site as context
    const browseTweet = await composeViralTweet(engagementRules, db, [
      { text: `Just browsed ${currentUrl} — saw some interesting content about ${currentUrl.replace(/https?:\/\/(www\.)?/, "").split("/")[0]}` },
    ]);

    if (browseTweet && !isTweetTooSimilar(db, browseTweet)) {
      console.log(`  [Browse] Tweeting: "${browseTweet}"`);

      await page.goto("https://x.com/compose/post", { waitUntil: "domcontentloaded", timeout: 60000 });
      await waitForDomStable(page);

      await smartFill(page, "tweetEditor", browseTweet);
      await humanDelay("read");
      await humanDelay("between");

      await smartClick(page, "tweetButton", { fallbackToMouse: true });
      await waitForDomStable(page);

      tracking.total_tweets = (tracking.total_tweets || 0) + 1;
      tracking.next_post_at = tracking.total_likes + rand(8, 15);
      saveState(db, "total_tweets", tracking.total_tweets);
      saveState(db, "next_post_at", tracking.next_post_at);
      saveTweet(db, browseTweet, "browse");
      logAction(db, "browse_tweet", browseTweet, currentUrl, null);
      console.log(`  [Browse] Posted tweet #${tracking.total_tweets}`);
    } else {
      const reason = browseTweet ? "too similar to previous" : "nothing good enough";
      logAction(db, "browse_no_tweet", reason, currentUrl, null);
      console.log(`  [Browse] Skipped tweet — ${reason}.`);
    }
  } else {
    logAction(db, "browse_no_tweet", "random skip (60% chance)", currentUrl, null);
    console.log("  [Browse] Just browsing, not every visit needs a tweet.");
  }

  // One final reading pause before leaving
  await humanDelay("between");

  // Navigate back to X home
  await page.goto("https://x.com/home", { waitUntil: "domcontentloaded", timeout: 60000 });
  await waitForDomStable(page);
}

// ── Search X.com feed for relevant content ──

async function searchXFeed(page, engagementRules, agent, db, step, tracking) {
  // Pick a random search query from engagement rules or like_topics
  const searchQueries = engagementRules.search_queries || [];
  const likeTopicsRaw = engagementRules.like_topics || "";
  const likeTopics = typeof likeTopicsRaw === "string"
    ? likeTopicsRaw.split(",").map(t => t.trim()).filter(Boolean)
    : likeTopicsRaw;
  const allQueries = [...searchQueries, ...likeTopics].filter(Boolean);
  if (allQueries.length === 0) return false;

  const query = allQueries[rand(0, allQueries.length - 1)];
  console.log(`  [X Search] No relevant posts found after scrolling, searching X for: "${query}"`);

  // Take screenshot of current state
  const screenshotsDir = path.join(agent.agentDir, "screenshots");
  await fs.mkdir(screenshotsDir, { recursive: true });
  const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
  const searchScreenPath = path.join(screenshotsDir, `search_trigger_${timestamp}.png`);
  const triggerBuf = await page.screenshot({ encoding: "binary" });
  await fs.writeFile(searchScreenPath, triggerBuf);
  console.log(`  [X Search] Screenshot saved: nothing relevant on feed`);

  // Method 1: Try clicking the explore link via smart resolution
  let searchOpened = await smartClick(page, "exploreLink", { fallbackToMouse: true });

  if (searchOpened) {
    await waitForDomStable(page);
  } else {
    // Method 2: Navigate directly to explore
    console.log(`  [X Search] Explore click failed, navigating directly...`);
    await page.goto("https://x.com/explore", { waitUntil: "domcontentloaded", timeout: 30000 });
    await waitForDomStable(page);
    searchOpened = true;
  }

  // Find and click the search input
  let searchInputFocused = await smartClick(page, "searchInput", { fallbackToMouse: true });

  if (!searchInputFocused) {
    // Last resort: try clicking any search-like input visible
    searchInputFocused = await forceMouseClick(page, 'input[aria-label="Search"]');
  }

  if (!searchInputFocused) {
    console.log(`  [X Search] Could not find search input, returning to home`);
    await page.goto("https://x.com/home", { waitUntil: "domcontentloaded", timeout: 30000 });
    await waitForDomStable(page);
    return false;
  }

  await humanDelay("micro");

  // Clear any existing text and type the search query
  await page.keyboard.down("Meta");
  await page.keyboard.press("a");
  await page.keyboard.up("Meta");
  await humanDelay("micro");
  await page.keyboard.type(query, { delay: rand(30, 80) });
  await humanDelay("micro");
  await page.keyboard.press("Enter");
  await waitForDomStable(page);

  // Click on "Latest" tab if available for fresh content
  const latestClicked = await page.evaluate(() => {
    const tabs = document.querySelectorAll('a[role="tab"], div[role="tab"]');
    for (const tab of tabs) {
      if (tab.textContent?.trim() === "Latest") { tab.click(); return true; }
    }
    return false;
  });
  if (latestClicked) {
    console.log(`  [X Search] Switched to Latest tab`);
    await waitForDomStable(page);
  }

  logAction(db, "search_x_feed", query, null, step);
  console.log(`  [X Search] Now browsing search results for "${query}"`);

  // Scroll through search results — like some posts to train the algorithm
  const searchScrolls = rand(3, 5);
  for (let i = 0; i < searchScrolls; i++) {
    const scrollAmt = rand(300, 600);
    await page.evaluate((amt) => window.scrollBy(0, amt), scrollAmt);
    console.log(`  [X Search] Scrolling search results (${i + 1}/${searchScrolls})...`);
    await humanDelay("browse");

    // Like visible posts that are relevant (trains the algorithm)
    if (Math.random() < 0.8) {
      const liked = await page.evaluate(() => {
        const articles = document.querySelectorAll('article[data-testid="tweet"]');
        const results = [];
        for (const article of articles) {
          const rect = article.getBoundingClientRect();
          if (rect.top < 0 || rect.top > window.innerHeight) continue;
          const likeBtn = article.querySelector('[data-testid="like"]');
          if (likeBtn) {
            likeBtn.click();
            const textEl = article.querySelector('[data-testid="tweetText"]');
            results.push(textEl ? textEl.innerText.substring(0, 100) : "(no text)");
            if (results.length >= 2) break;
          }
        }
        return results;
      });
      for (const text of liked) {
        console.log(`  [X Search] Liked search result: "${text.substring(0, 60)}..."`);
        logAction(db, "search_like", text, query, step);
        saveLikedPost(db, text);
        tracking.total_likes++;
        saveState(db, "total_likes", tracking.total_likes);
      }
      if (liked.length > 0) await humanDelay("between");
    }
  }

  // Now go to For You page to warm up the algorithm with the search signals
  console.log(`  [X Search] Done with search. Going to For You to warm up algorithm...`);
  await page.goto("https://x.com/home", { waitUntil: "domcontentloaded", timeout: 30000 });
  await waitForDomStable(page);

  // Make sure we're on the "For you" tab (not "Following")
  const forYouClicked = await page.evaluate(() => {
    const tabs = document.querySelectorAll('a[role="tab"], div[role="tab"]');
    for (const tab of tabs) {
      const text = tab.textContent?.trim();
      if (text === "For you" || text === "For You") { tab.click(); return true; }
    }
    return false;
  });
  if (forYouClicked) {
    console.log(`  [Warmup] Switched to For You tab`);
    await waitForDomStable(page);
  } else {
    // Try mouse click fallback on first tab (For You is usually first)
    await forceMouseClick(page, 'a[role="tab"]');
    await waitForDomStable(page);
  }

  // Scroll through For You feed to let the algorithm serve related content
  const warmupScrolls = rand(3, 5);
  for (let i = 0; i < warmupScrolls; i++) {
    const scrollAmt = rand(300, 700);
    await page.evaluate((amt) => window.scrollBy(0, amt), scrollAmt);
    console.log(`  [Warmup] Scrolling For You (${i + 1}/${warmupScrolls})...`);
    await humanDelay("think");
  }

  logAction(db, "warmup_for_you", `Searched "${query}" then warmed up For You feed`, null, step);
  console.log(`  [Warmup] Done. Feed should now show more relevant content.`);

  return true;
}

// ── Execute browser action ──

async function executeAction(page, action, tracking, db, step, engagementRules, agent) {
  switch (action.action) {
    case "like": {
      if (action.target_post_index == null) return false;
      // Get the post text for dedup tracking
      const postText = await page.evaluate((idx) => {
        const articles = document.querySelectorAll('article[data-testid="tweet"]');
        if (articles[idx]) {
          const textEl = articles[idx].querySelector('[data-testid="tweetText"]');
          const btn = articles[idx].querySelector('[data-testid="like"]');
          if (btn) btn.click();
          return textEl ? textEl.innerText.trim() : "";
        }
        return "";
      }, action.target_post_index);
      // Track the liked post
      if (postText) saveLikedPost(db, postText);
      tracking.total_likes++;
      saveState(db, "total_likes", tracking.total_likes);
      logAction(db, "like", action.reason, `post_${action.target_post_index}`, step);
      console.log(`  [Like #${tracking.total_likes}] ${action.reason}`);
      await humanDelay("between");
      return true;
    }

    case "comment": {
      if (action.target_post_index == null) return false;
      let finalComment = null;

      // Step 1: Click on the post itself to open the full thread and see existing replies
      console.log(`  [Comment] Opening post thread to read existing replies...`);
      const postOpened = await page.evaluate((idx) => {
        const articles = document.querySelectorAll('article[data-testid="tweet"]');
        if (!articles[idx]) return false;
        // Click the post text or timestamp to open thread (not a button)
        const textEl = articles[idx].querySelector('[data-testid="tweetText"]');
        if (textEl) { textEl.click(); return true; }
        // Fallback: click the article time link
        const timeLink = articles[idx].querySelector('time')?.closest('a');
        if (timeLink) { timeLink.click(); return true; }
        return false;
      }, action.target_post_index);

      if (!postOpened) {
        // Mouse click fallback — click the post area
        console.log(`  [Comment] DOM click on post failed, trying mouse click...`);
        await forceMouseClickInArticle(page, action.target_post_index, SELECTORS.tweetText[1]);
      }
      await waitForDomStable(page);

      // Step 2: Scroll down to load replies
      console.log(`  [Comment] Reading existing replies...`);
      await humanDelay("think");
      await page.evaluate(() => window.scrollBy(0, 400));
      await humanDelay("think");
      await page.evaluate(() => window.scrollBy(0, 400));
      await humanDelay("between");

      // Step 3: Extract the original post and top replies from the thread
      const threadData = await page.evaluate(() => {
        const articles = document.querySelectorAll('article[data-testid="tweet"]');
        let originalPost = "";
        const replies = [];

        for (let i = 0; i < articles.length && i < 15; i++) {
          const textEl = articles[i].querySelector('[data-testid="tweetText"]');
          const text = textEl ? textEl.innerText.trim() : "";
          if (!text) continue;

          // Get engagement metrics for this reply
          const likeCount = articles[i].querySelector('[data-testid="like"]')?.getAttribute("aria-label") || "";
          const replyCount = articles[i].querySelector('[data-testid="reply"]')?.getAttribute("aria-label") || "";

          if (i === 0) {
            originalPost = text.substring(0, 500);
          } else {
            replies.push({
              text: text.substring(0, 300),
              likes: likeCount,
              replies: replyCount,
            });
          }
        }

        return { originalPost, replies };
      });

      console.log(`  [Comment] Found ${threadData.replies.length} existing replies`);

      // Step 4: Take a screenshot of the thread
      const threadBuf = await page.screenshot({ encoding: "binary" });
      const threadBase64 = threadBuf.toString("base64");

      // Step 5: Format existing replies for the AI — sort by engagement
      const repliesContext = threadData.replies.length > 0
        ? threadData.replies.map((r, i) => `  Reply ${i + 1} [${r.likes}, ${r.replies}]: "${r.text}"`).join("\n")
        : "  (no replies yet — be the first!)";

      // Step 6: Ask AI to write a comment that sounds like the real humans in the thread
      const commentResponse = await openai.chat.completions.create({
        model: "gpt-4o",
        messages: [
          {
            role: "system",
            content: `You are writing a reply to a tweet on X.com. You are: ${engagementRules.personality_summary}

YOUR GOAL: Write a reply that gets likes and makes people notice you. The best replies either:
- Add a sharp take that builds on the original post
- Make people laugh (wit > generic humor)
- Share a quick, specific personal experience that resonates
- Ask a spicy follow-up question
- Respectfully disagree with a compelling reason

STUDY the existing replies below — the ones with most likes show what works in this thread. Match their energy, don't copy their words.

NEVER:
× "This is so important" / "Great point" / "Love this" / "Absolutely" / "Couldn't agree more"
× Perfect grammar, semicolons, em-dashes, formal tone
× "As someone who..." / "I think what's really interesting is..."
× Generic encouragement, validation, or cheerleading
× Hashtags

DO:
✓ Be specific — reference a detail from the post, don't be vague
✓ Be short and punchy (5-40 words ideal)
✓ Have a POINT OF VIEW — bland agreement is invisible
✓ lowercase, slang, fragments, incomplete thoughts all fine
✓ If you can make it funny AND insightful, that's the jackpot

Return JSON only:
{
  "comment": "your reply text",
  "strategy": "why this reply would get engagement"
}`,
          },
          {
            role: "user",
            content: [
              {
                type: "image_url",
                image_url: { url: `data:image/png;base64,${threadBase64}` },
              },
              {
                type: "text",
                text: `ORIGINAL POST:\n"${threadData.originalPost}"\n\nEXISTING REPLIES (study their style and match it):\n${repliesContext}\n\nWrite a reply that fits naturally among these. Sound like a real person, not an AI.`,
              },
            ],
          },
        ],
        temperature: 0.9,
        response_format: { type: "json_object" },
        max_tokens: 300,
      });

      const commentResult = JSON.parse(commentResponse.choices[0].message.content);
      finalComment = commentResult.comment;
      console.log(`  [Comment] Generated human-like reply (vibe: ${commentResult.vibe}): "${finalComment}"`);

      if (!finalComment) {
        console.log(`  [Comment] AI failed to generate a reply. Skipping.`);
        await page.goBack({ waitUntil: "domcontentloaded", timeout: 30000 });
        await humanDelay("between");
        return true;
      }

      // Step 7: Go back to feed and open reply modal on the post
      await page.goBack({ waitUntil: "domcontentloaded", timeout: 30000 });
      await waitForDomStable(page);

      // Find and click reply on the target post
      let replyOpened = await page.evaluate((idx) => {
        const articles = document.querySelectorAll('article[data-testid="tweet"]');
        if (articles[idx]) {
          const btn = articles[idx].querySelector('[data-testid="reply"]');
          if (btn) { btn.click(); return true; }
        }
        return false;
      }, action.target_post_index);
      await waitForDomStable(page);

      let editorExists = await resolveElement(page, "tweetEditor", { timeout: 3000 });

      if (!editorExists) {
        console.log(`  [Comment] DOM click didn't open modal, forcing mouse click...`);
        const mouseClicked = await forceMouseClickInArticle(page, action.target_post_index, SELECTORS.reply[1]);
        console.log(`  [Comment] Mouse click on reply: ${mouseClicked ? "hit" : "missed"}`);
        await waitForDomStable(page);
        editorExists = await resolveElement(page, "tweetEditor", { timeout: 3000 });
      }

      if (!editorExists) {
        console.log(`  [Comment] Reply modal failed to open. Skipping.`);
        logAction(db, "comment_failed", "Reply modal did not open", `post_${action.target_post_index}`, step);
        return true;
      }

      // Step 8: Type the human-generated reply
      // Use keyboard.type() instead of smartFill's execCommand — Draft.js won't
      // register execCommand text, leaving the Reply button disabled.
      const editorEl = await resolveElement(page, "tweetEditor", { timeout: 3000 });
      if (editorEl) {
        await editorEl.click();
        await humanDelay("micro");
        await page.keyboard.type(finalComment, { delay: rand(30, 80) });
      } else {
        // Fallback: try smartFill if editor element isn't directly clickable
        await smartFill(page, "tweetEditor", finalComment);
      }
      await humanDelay("read");

      // Human re-reads their comment
      await humanDelay("between");

      // Step 4: Take a screenshot of the typed reply before submitting
      const replyScreenshotsDir = path.join(agent.agentDir, "screenshots");
      await fs.mkdir(replyScreenshotsDir, { recursive: true });
      const replyTimestamp = new Date().toISOString().replace(/[:.]/g, "-");
      const replyScreenshotPath = path.join(replyScreenshotsDir, `reply_${replyTimestamp}.png`);
      const replyBuf = await page.screenshot({ encoding: "binary" });
      await fs.writeFile(replyScreenshotPath, replyBuf);
      console.log(`  [Comment] Screenshot saved before submitting`);

      // Step 5: Click the Reply button — retry loop until vision confirms it's sent
      let replyConfirmed = false;
      for (let attempt = 1; attempt <= 3; attempt++) {
        console.log(`  [Comment] Attempt ${attempt}: clicking reply/submit button...`);

        // Strategy 1: smartClick — try tweetButton (modal) first, then tweetButtonInline
        let submitClicked = await smartClick(page, "tweetButton", { fallbackToMouse: true });
        if (!submitClicked) {
          submitClicked = await smartClick(page, "tweetButtonInline", { fallbackToMouse: true });
        }
        console.log(`  [Comment] Submit click: ${submitClicked ? "hit" : "missed"}`);
        await waitForDomStable(page);

        // Strategy 2: DOM-level .click() — bypasses overlay interception
        if (attempt >= 2) {
          console.log(`  [Comment] Attempt ${attempt}: trying DOM-level click to bypass overlay...`);
          await page.evaluate(() => {
            const btn = document.querySelector('[data-testid="tweetButton"]') ||
                        document.querySelector('[data-testid="tweetButtonInline"]');
            if (btn) btn.click();
          });
          await waitForDomStable(page);
        }

        // Strategy 3: Cmd+Enter (Mac) / Ctrl+Enter (other) keyboard shortcut
        if (attempt >= 3) {
          const modKey = process.platform === "darwin" ? "Meta" : "Control";
          console.log(`  [Comment] Attempt ${attempt}: trying ${modKey}+Enter shortcut...`);
          await page.keyboard.down(modKey);
          await page.keyboard.press("Enter");
          await page.keyboard.up(modKey);
          await waitForDomStable(page);
        }

        // Step 6: Take a screenshot and use vision to confirm the reply was sent
        const confirmBuf = await page.screenshot({ encoding: "binary" });
        const confirmBase64 = confirmBuf.toString("base64");

        const confirmResponse = await openai.chat.completions.create({
          model: "gpt-4o",
          messages: [
            {
              role: "system",
              content: `You are checking if a reply on X.com (Twitter) was successfully sent. Look at the screenshot carefully.

A reply IS confirmed sent if ANY of these are true:
- The reply compose modal/dialog has closed and you see the feed again
- You see a toast/notification saying the reply was sent (e.g. "Your post was sent")
- The reply text is no longer in an editable text box
- You can see the feed with posts and NO reply modal is open

A reply is NOT sent if:
- The reply compose modal/dialog is still open with text in the editor
- There's an error message visible
- The reply button is still visible and clickable

Return JSON only:
{
  "reply_sent": true/false,
  "what_i_see": "brief description of current screen state",
  "modal_still_open": true/false
}`,
            },
            {
              role: "user",
              content: [
                {
                  type: "image_url",
                  image_url: { url: `data:image/png;base64,${confirmBase64}` },
                },
                { type: "text", text: "Was the reply successfully sent? Is the reply modal still open?" },
              ],
            },
          ],
          temperature: 0.1,
          response_format: { type: "json_object" },
          max_tokens: 200,
        });

        const confirmResult = JSON.parse(confirmResponse.choices[0].message.content);
        console.log(`  [Comment] Vision check: sent=${confirmResult.reply_sent}, modal_open=${confirmResult.modal_still_open} — "${confirmResult.what_i_see}"`);

        if (confirmResult.reply_sent && !confirmResult.modal_still_open) {
          replyConfirmed = true;
          console.log(`  [Comment] Reply CONFIRMED sent on attempt ${attempt}`);
          break;
        }

        // Reply not sent — try to re-enter text and re-click
        if (confirmResult.modal_still_open) {
          console.log(`  [Comment] Modal still open, checking text and retrying...`);
          // Re-enter text if it's empty
          await page.evaluate((sel1, sel2, text) => {
            const editor = document.querySelector(sel1) || document.querySelector(sel2);
            if (editor) {
              const currentText = editor.textContent || "";
              if (currentText.trim().length === 0) {
                editor.focus();
                document.execCommand("insertText", false, text);
              }
            }
          }, SELECTORS.tweetEditor[0], SELECTORS.tweetEditor[1], finalComment);
          await humanDelay("micro");
          // Click the editor to make sure it's focused (sometimes buttons don't activate without focus)
          await smartClick(page, "tweetEditor", { fallbackToMouse: true });
          await humanDelay("micro");
        } else {
          // Modal closed but reply_sent is false — might be a false negative, break anyway
          console.log(`  [Comment] Modal closed — assuming reply went through`);
          replyConfirmed = true;
          break;
        }
      }

      if (!replyConfirmed) {
        console.log(`  [Comment] WARNING: Reply could not be confirmed after 3 attempts. Dismissing and moving on.`);
        await page.keyboard.press("Escape");
        await humanDelay("between");
        await page.keyboard.press("Escape");
        await humanDelay("micro");
      }

      // Dismiss any remaining overlay just in case
      await page.keyboard.press("Escape");
      await humanDelay("micro");

      tracking.total_comments++;
      tracking.next_comment_at = tracking.total_likes + rand(4, 8);
      saveState(db, "total_comments", tracking.total_comments);
      saveState(db, "next_comment_at", tracking.next_comment_at);
      logAction(db, "comment", finalComment, `post_${action.target_post_index}`, step);
      console.log(`  [Comment #${tracking.total_comments}] "${finalComment.substring(0, 60)}"`);

      // Only scroll to continue AFTER reply is confirmed
      await humanDelay("between");
      const scrollAfterReply = rand(300, 700);
      await page.evaluate((amount) => window.scrollBy(0, amount), scrollAfterReply);
      console.log(`  [Comment] Scrolling ${scrollAfterReply}px to continue browsing`);
      await humanDelay("between");
      return true;
    }

    case "repost": {
      if (action.target_post_index == null) return false;
      // Click the repost button on the target article
      await page.evaluate((idx) => {
        const articles = document.querySelectorAll('article[data-testid="tweet"]');
        if (articles[idx]) {
          const btn = articles[idx].querySelector('[data-testid="retweet"]');
          if (btn) btn.click();
        }
      }, action.target_post_index);
      await waitForDomStable(page);

      // Confirm the repost in the dropdown menu
      await smartClick(page, "retweetConfirm", { fallbackToMouse: true });
      await humanDelay("between");

      tracking.total_reposts++;
      saveState(db, "total_reposts", tracking.total_reposts);
      logAction(db, "repost", action.reason, `post_${action.target_post_index}`, step);
      console.log(`  [Repost #${tracking.total_reposts}] ${action.reason}`);
      await humanDelay("think");
      return true;
    }

    case "post_tweet": {
      // Compose a viral tweet via dedicated prompt — ignore decideAction's generic tweet_text
      console.log(`  [Tweet] Composing viral tweet...`);
      const visiblePosts = await page.evaluate(() => {
        const articles = document.querySelectorAll('article[data-testid="tweet"]');
        return [...articles].slice(0, 8).map(a => {
          const t = a.querySelector('[data-testid="tweetText"]');
          return { text: t ? t.innerText.trim() : "" };
        }).filter(p => p.text);
      });

      const tweetText = await composeViralTweet(engagementRules, db, visiblePosts);
      if (!tweetText) {
        console.log(`  [Tweet] Composer returned null — nothing good enough to post. Skipping.`);
        logAction(db, "skip_weak_tweet", "composer returned null", null, step);
        return true;
      }

      // Check for duplicate tweet before posting
      if (isTweetTooSimilar(db, tweetText)) {
        console.log(`  [Tweet] Skipping — too similar to a previous tweet: "${tweetText.substring(0, 60)}"`);
        logAction(db, "skip_duplicate_tweet", tweetText, null, step);
        return true;
      }

      await page.goto("https://x.com/compose/post", { waitUntil: "domcontentloaded", timeout: 60000 });
      await waitForDomStable(page);

      // Use keyboard.type() instead of smartFill — Draft.js won't register
      // execCommand text, leaving the Post button disabled.
      const tweetEditorEl = await resolveElement(page, "tweetEditor", { timeout: 3000 });
      if (tweetEditorEl) {
        await tweetEditorEl.click();
        await humanDelay("micro");
        await page.keyboard.type(tweetText, { delay: rand(30, 80) });
      } else {
        await smartFill(page, "tweetEditor", tweetText);
      }
      await humanDelay("between");

      // Human re-reads their tweet before posting
      await humanDelay("read");

      // Try smartClick first, then DOM-level click, then Ctrl+Enter for modal popup
      let postClicked = await smartClick(page, "tweetButton", { fallbackToMouse: true });
      if (!postClicked) {
        console.log(`  [Tweet] smartClick missed, trying DOM-level click...`);
        await page.evaluate(() => {
          const btn = document.querySelector('[data-testid="tweetButton"]');
          if (btn) btn.click();
        });
      }
      await waitForDomStable(page);

      // Check if compose modal is still open — if so, use Cmd+Enter (Mac) / Ctrl+Enter (other)
      const composeStillOpen = await page.evaluate(() => !!document.querySelector('[data-testid="tweetTextarea_0"]'));
      if (composeStillOpen) {
        const modKey = process.platform === "darwin" ? "Meta" : "Control";
        console.log(`  [Tweet] Compose still open, trying ${modKey}+Enter...`);
        await page.keyboard.down(modKey);
        await page.keyboard.press("Enter");
        await page.keyboard.up(modKey);
        await waitForDomStable(page);
      }

      tracking.total_tweets = (tracking.total_tweets || 0) + 1;
      tracking.next_post_at = tracking.total_likes + rand(8, 15);
      saveState(db, "total_tweets", tracking.total_tweets);
      saveState(db, "next_post_at", tracking.next_post_at);
      saveTweet(db, tweetText, "organic");
      logAction(db, "post_tweet", tweetText, null, step);
      console.log(`  [Tweet #${tracking.total_tweets}] "${tweetText.substring(0, 60)}"`);
      return true;
    }

    case "scroll": {
      // Vary scroll amount more — sometimes small reads, sometimes big jumps
      const scrollAmount = rand(200, 900);
      await page.evaluate((amount) => window.scrollBy(0, amount), scrollAmount);
      logAction(db, "scroll", action.reason, null, step);
      console.log(`  [Scroll] ${scrollAmount}px — ${action.reason}`);
      // Variable reading time after scroll
      await humanDelay("between");
      return true;
    }

    case "navigate_home": {
      await page.goto("https://x.com/home", { waitUntil: "domcontentloaded", timeout: 60000 });
      logAction(db, "navigate_home", action.reason, null, step);
      console.log("  [Navigate] Back to home feed");
      await waitForDomStable(page);
      return true;
    }

    case "visit_site": {
      if (!action.navigate_url) return false;
      // Update tracking BEFORE navigating — prevents infinite loop if navigation fails
      tracking.total_site_visits = (tracking.total_site_visits || 0) + 1;
      tracking.next_site_visit_at = tracking.total_likes + rand(5, 10);
      saveState(db, "total_site_visits", tracking.total_site_visits);
      saveState(db, "next_site_visit_at", tracking.next_site_visit_at);
      logAction(db, "visit_site", action.reason, action.navigate_url, step);
      console.log(`  [Visit #${tracking.total_site_visits}] ${action.navigate_url} — ${action.reason}`);

      try {
        await page.goto(action.navigate_url, { waitUntil: "domcontentloaded", timeout: 30000 });
        await waitForDomStable(page);
        // Do the full browsing experience inline
        await browseExternalSite(page, engagementRules, tracking, agent, db);
      } catch (err) {
        console.log(`  [Visit] Navigation failed: ${err.message}, returning home`);
        await page.goto("https://x.com/home", { waitUntil: "domcontentloaded", timeout: 60000 });
        await waitForDomStable(page);
      }
      return true;
    }

    case "search_google": {
      const query = action.search_query;
      if (!query) return false;
      // Update search tracking BEFORE navigating
      tracking.total_searches = (tracking.total_searches || 0) + 1;
      tracking.next_search_at = tracking.total_likes + rand(5, 9);
      saveState(db, "total_searches", tracking.total_searches);
      saveState(db, "next_search_at", tracking.next_search_at);
      // Also count as a site visit
      tracking.total_site_visits = (tracking.total_site_visits || 0) + 1;
      tracking.next_site_visit_at = tracking.total_likes + rand(5, 10);
      saveState(db, "total_site_visits", tracking.total_site_visits);
      saveState(db, "next_site_visit_at", tracking.next_site_visit_at);
      logAction(db, "search_google", query, null, step);
      console.log(`  [Search #${tracking.total_searches}] "${query}"`);

      try {
        const searchUrl = `https://www.google.com/search?q=${encodeURIComponent(query)}`;
        await page.goto(searchUrl, { waitUntil: "domcontentloaded", timeout: 30000 });
        await waitForDomStable(page);

        // Read search results like a human
        console.log(`  [Search] Scanning results...`);
        await humanDelay("browse");

        // Scroll down to see more results
        await page.evaluate(() => window.scrollBy(0, 300));
        await humanDelay("think");

        // Try to click the first organic result
        const clicked = await page.evaluate(() => {
          const links = document.querySelectorAll("#search a[href]");
          for (const link of links) {
            const href = link.getAttribute("href");
            if (href && href.startsWith("http") && !href.includes("google.com")) {
              link.click();
              return href;
            }
          }
          return null;
        });

        if (clicked) {
          console.log(`  [Search] Clicked result: ${clicked}`);
          await waitForDomStable(page);
          // Browse the result page
          await browseExternalSite(page, engagementRules, tracking, agent, db);
        } else {
          console.log(`  [Search] No clickable results, heading back`);
          await page.goto("https://x.com/home", { waitUntil: "domcontentloaded", timeout: 60000 });
          await waitForDomStable(page);
        }
      } catch (err) {
        console.log(`  [Search] Failed: ${err.message}, returning home`);
        await page.goto("https://x.com/home", { waitUntil: "domcontentloaded", timeout: 60000 });
        await waitForDomStable(page);
      }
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
//  MAIN — Snapshot-driven engagement loop
// ═══════════════════════════════════════════════

async function main() {
  console.log("╔══════════════════════════════════════════╗");
  console.log("║   Browser Agent — X Engagement (Vision)  ║");
  console.log("╚══════════════════════════════════════════╝");

  // 1. Select agent
  const agents = await listReadyAgents();
  if (agents.length === 0) {
    console.error("No agents ready (need background.json + cookie.txt).");
    process.exit(1);
  }
  const agent = await selectAgent(agents);
  console.log(`\nSelected: ${agent.name}`);

  // 2. Open database
  const dbPath = path.join(agent.agentDir, "engagement.db");
  const db = initDB(dbPath);
  const tracking = loadState(db);
  console.log(`Progress: ${tracking.total_likes} likes, ${tracking.total_comments} comments, ${tracking.total_reposts} reposts, ${tracking.total_tweets || 0} tweets, ${tracking.total_site_visits || 0} site visits`);
  console.log(`Next: comment@${tracking.next_comment_at} likes, site visit@${tracking.next_site_visit_at} likes, post@${tracking.next_post_at} likes`);

  // 3. Load background
  const bgRaw = await fs.readFile(agent.bgPath, "utf-8");
  const bg = JSON.parse(bgRaw);

  // 4. Launch browser
  const curlContent = await fs.readFile(agent.cookiePath, "utf-8");
  const cookies = parseCookiesFromCurl(curlContent);

  console.log("\nLaunching Chrome...");
  const browser = await puppeteer.launch({
    headless: false,
    args: ["--no-sandbox", "--disable-setuid-sandbox", "--window-size=1280,900"],
    defaultViewport: { width: 1280, height: 900 },
  });

  const page = await browser.newPage();
  await page.setCookie(...cookies);
  await page.goto("https://x.com/home", { waitUntil: "domcontentloaded", timeout: 60000 });
  await waitForDomStable(page);

  if (page.url().includes("login") || page.url().includes("flow")) {
    console.error("\nCookies expired. Update cookie.txt.");
    await browser.close();
    process.exit(1);
  }

  console.log("Logged in.\n");

  // 5. Profile check & update
  await checkAndUpdateProfile(page, bg, agent.agentDir);

  // 5.5 Check for engagement strategy
  const strategyPath = path.join(agent.agentDir, "engagement-strategy.md");
  let strategyData = null;
  try {
    const strategyContent = await fs.readFile(strategyPath, "utf-8");
    strategyData = parseStrategyMd(strategyContent);
    console.log("  [Strategy] Loaded engagement-strategy.md");
  } catch {
    console.log("  [Strategy] No strategy found. Running strategy engine...");
    const { execFileSync } = await import("child_process");
    try {
      execFileSync("node", [path.resolve(__dirname, "../strategy-engine/index.js"), "--agent", agent.uuid], { stdio: "inherit", timeout: 20 * 60 * 1000 });
      const strategyContent = await fs.readFile(strategyPath, "utf-8");
      strategyData = parseStrategyMd(strategyContent);
      console.log("  [Strategy] Strategy engine complete. Loaded engagement-strategy.md");
    } catch (stratErr) {
      console.log(`  [Strategy] Strategy engine failed: ${stratErr.message}. Continuing without strategy.`);
    }
  }

  // 6. Generate engagement rules from background
  console.log("Generating engagement rules...");
  const engagementRules = await generateEngagementRules(bg);

  // 6.5 Merge strategy data into engagement rules
  if (strategyData) {
    // Combine ranked_topics (data-driven research) + like_topics (engagement section)
    // with the GPT-generated engagement rules as base — strategy topics take priority
    const strategyTopics = [
      ...(strategyData.ranked_topics || []),
      ...(strategyData.like_topics || []),
    ];
    // Deduplicate
    const uniqueStrategyTopics = [...new Set(strategyTopics.map(t => t.toLowerCase()))].map(lower => {
      return strategyTopics.find(t => t.toLowerCase() === lower);
    });

    if (uniqueStrategyTopics.length > 0) {
      // Prepend strategy topics to the GPT-generated ones (strategy = data-driven priority)
      const existingTopics = (engagementRules.like_topics || "").split(",").map(t => t.trim()).filter(Boolean);
      const combined = [...uniqueStrategyTopics];
      // Add GPT topics that aren't already covered by strategy
      for (const t of existingTopics) {
        if (!combined.some(s => s.toLowerCase().includes(t.toLowerCase().substring(0, 10)))) {
          combined.push(t);
        }
      }
      engagementRules.like_topics = combined.join(", ");
      console.log(`  [Strategy] Enriched like_topics: ${uniqueStrategyTopics.length} data-driven + ${existingTopics.length} persona topics`);
    }

    if (strategyData.skip_topics?.length) {
      // Merge skip_topics: strategy + existing
      const existingSkip = (engagementRules.skip_topics || "").split(",").map(t => t.trim()).filter(Boolean);
      const combined = [...new Set([...strategyData.skip_topics, ...existingSkip])];
      engagementRules.skip_topics = combined.join(", ");
    }
    if (strategyData.comment_style) {
      engagementRules.comment_style = strategyData.comment_style;
    }
    if (strategyData.repost_criteria) {
      engagementRules.repost_criteria = strategyData.repost_criteria;
    }
    engagementRules.strategy_context = {
      tone_profile: strategyData.tone_profile,
      examples: strategyData.examples?.slice(0, 5),
      dos: strategyData.dos,
      donts: strategyData.donts,
      cadence: {
        recommended_posts_per_day: strategyData.recommended_posts_per_day,
        content_mix: strategyData.content_mix,
        best_times: strategyData.best_times,
      },
      ranked_topics: strategyData.ranked_topics,
    };
  }

  console.log(`  [Rules] Persona: ${engagementRules.personality_summary}`);
  console.log(`  [Rules] Like: ${engagementRules.like_topics}`);
  console.log(`  [Rules] Skip: ${engagementRules.skip_topics}`);
  console.log(`  [Rules] Comment style: ${engagementRules.comment_style}`);
  console.log(`  [Rules] Repost: ${engagementRules.repost_criteria}`);
  console.log(`  [Rules] Browse sites: ${engagementRules.browse_sites?.join(", ") || "none"}`);
  if (strategyData) console.log(`  [Rules] Strategy intelligence: ACTIVE`);
  console.log();

  console.log("Starting vision-driven engagement loop...\n");
  console.log("Press Ctrl+C to stop.\n");

  // 7. Snapshot → Decide → Act loop (runs forever)
  let step = 0;
  let consecutiveScrolls = 0;

  while (true) {
    try {
      step++;
      console.log(`\n── Step ${step} ──`);

      // A) If somehow on an external site (shouldn't happen with new flow, but safety net)
      const currentUrl = page.url();
      if (!currentUrl.includes("x.com") && !currentUrl.includes("twitter.com") && !currentUrl.includes("about:")) {
        console.log(`  [External] Unexpected external page: ${currentUrl}, browsing then heading home...`);
        await browseExternalSite(page, engagementRules, tracking, agent, db);
        continue;
      }

      // B) Take snapshot
      const { screenshotBase64, domData } = await takeSnapshot(page);
      console.log(`  [Snapshot] ${domData.url} | ${domData.posts.length} posts visible | scrolls_in_row=${consecutiveScrolls}`);

      // C) Ask AI what to do based on screenshot
      const action = await decideAction(screenshotBase64, domData, tracking, engagementRules, db);
      console.log(`  [Vision] "${action.page_description}"`);
      console.log(`  [Decision] ${action.action} → ${action.reason}`);

      // Track consecutive scrolls — if too many without engagement, search X for relevant content
      if (action.action === "scroll") {
        consecutiveScrolls++;
        if (consecutiveScrolls >= 2) {
          console.log(`  [Feed] ${consecutiveScrolls} scrolls without relevant content — searching X for better content...`);
          const searched = await searchXFeed(page, engagementRules, agent, db, step, tracking);
          consecutiveScrolls = 0;
          if (searched) continue;
          // If search also failed, just keep scrolling — do NOT force-like irrelevant posts
        }
      } else {
        consecutiveScrolls = 0;
      }

      // D) Execute (DB writes happen inside executeAction)
      await executeAction(page, action, tracking, db, step, engagementRules, agent);

      // E) Natural pauses — varied and realistic
      const pauseRoll = Math.random();
      if (pauseRoll < 0.05) {
        // Long break — checking phone, getting coffee, etc.
        console.log(`  [Pause] Long break...`);
        await humanDelay("longPause");
      } else if (pauseRoll < 0.15) {
        // Medium pause — reading something carefully
        console.log(`  [Pause] Reading pause...`);
        await humanDelay("browse");
      } else {
        // Normal between-action time
        await humanDelay("between");
      }
    } catch (err) {
      if (err.message && err.message.includes("automated")) {
        console.log("\n  [Rate Limited] Waiting 20 minutes...");
        await sleep(20 * 60 * 1000);
        await page.goto("https://x.com/home", { waitUntil: "domcontentloaded", timeout: 60000 });
        await waitForDomStable(page);
      } else {
        console.log(`  [Error] ${err.message}`);
        await humanDelay("longPause");
        try {
          await page.goto("https://x.com/home", { waitUntil: "domcontentloaded", timeout: 60000 });
          await waitForDomStable(page);
        } catch {
          // ignore recovery failure
        }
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
