import fs from "fs/promises";
import path from "path";
import OpenAI from "openai";
import {
  getTopPostsByEngagement,
  getImageAnalyses,
  getPatternAnalyses,
  getSessionStats,
} from "./db.js";
import { buildAgentContext } from "./analysis.js";

let _openai;
function getOpenAI() {
  if (!_openai) _openai = new OpenAI();
  return _openai;
}

// ── Generate engagement-strategy.md ──

export async function generateStrategyMd(db, sessionId, bg, agentDir) {
  const topPosts = getTopPostsByEngagement(db, sessionId, 30);
  const imageAnalyses = getImageAnalyses(db, sessionId).filter(ia => ia.image_type);
  const patterns = getPatternAnalyses(db, sessionId);
  const stats = getSessionStats(db, sessionId);
  const agentContext = buildAgentContext(bg);

  // Group patterns by category
  const grouped = {};
  for (const p of patterns) {
    if (!grouped[p.category]) grouped[p.category] = [];
    grouped[p.category].push(p);
  }

  // Build example posts (top 10 by engagement)
  const examples = topPosts.slice(0, 10).map(p => ({
    text: (p.post_text || "").substring(0, 280),
    author: p.author_handle,
    likes: p.likes,
    retweets: p.retweets,
    replies: p.replies,
    engagement_rate: p.engagement_rate,
    has_image: !!p.has_image,
  }));

  // Image type distribution
  const imageTypeCounts = {};
  for (const ia of imageAnalyses) {
    imageTypeCounts[ia.image_type] = (imageTypeCounts[ia.image_type] || 0) + 1;
  }
  const imageTypesRanked = Object.entries(imageTypeCounts)
    .sort((a, b) => b[1] - a[1])
    .map(([type, count]) => ({ type, count, pct: Math.round(count / imageAnalyses.length * 100) }));

  // Generate the strategy document via GPT-4o
  const response = await getOpenAI().chat.completions.create({
    model: "gpt-4o",
    messages: [
      {
        role: "system",
        content: `You are a social media strategist writing a comprehensive engagement strategy document for an X.com bot.

Based on real research data (pattern analyses, top posts, image analyses), write a strategy document in Markdown.

CRITICAL FORMAT RULES:
- Each section MUST have both human-readable prose AND a JSON code block
- JSON blocks MUST be preceded by the comment <!-- MACHINE-READABLE -->
- JSON blocks must be valid JSON inside \`\`\`json fences
- Be SPECIFIC and data-driven — reference actual patterns found in the data
- The strategy must be tailored to this specific agent's background

SECTIONS (in order):
1. **Top Performing Topics** — ranked list with engagement data
2. **Tone & Wording Guide** — how to write, with examples
3. **Image Strategy** — what image types work, visual style guidance
4. **Example High-Performing Posts** — real examples from research
5. **Posting Cadence** — frequency and content mix recommendations
6. **Do's and Don'ts** — specific actionable rules
7. **Like & Engage Topics** — what to like, skip, comment on, repost

Return ONLY the Markdown content. No wrapping.`,
      },
      {
        role: "user",
        content: `AGENT PROFILE:
${JSON.stringify(agentContext, null, 2)}

RESEARCH STATS:
- Topics searched: ${stats.topics_searched}
- Posts collected: ${stats.posts_collected}
- Images analyzed: ${stats.images_analyzed}
- Patterns identified: ${stats.patterns_found}

PATTERN FINDINGS:
${JSON.stringify(grouped, null, 2)}

TOP 10 EXAMPLE POSTS:
${JSON.stringify(examples, null, 2)}

IMAGE TYPE DISTRIBUTION:
${JSON.stringify(imageTypesRanked, null, 2)}

IMAGE STYLE NOTES:
${imageAnalyses.slice(0, 10).map(ia => `- [${ia.image_type}] ${ia.style_notes}`).join("\n")}

Generate the full engagement-strategy.md now.`,
      },
    ],
    temperature: 0.5,
    max_tokens: 4000,
  });

  const mdContent = response.choices[0].message.content;

  // Write to file
  const strategyPath = path.join(agentDir, "engagement-strategy.md");
  await fs.writeFile(strategyPath, mdContent, "utf-8");
  console.log(`  [Strategy] Written to ${strategyPath}`);

  return strategyPath;
}

// ── Parse engagement-strategy.md back into structured data ──

export function parseStrategyMd(mdContent) {
  const result = {
    ranked_topics: [],
    tone_profile: {},
    image_types_ranked: [],
    style_guidelines: "",
    examples: [],
    recommended_posts_per_day: 3,
    content_mix: {},
    best_times: [],
    dos: [],
    donts: [],
    like_topics: [],
    skip_topics: [],
    comment_style: "",
    repost_criteria: "",
    raw_md: mdContent,
  };

  // Extract all JSON blocks preceded by <!-- MACHINE-READABLE -->
  const jsonBlockRegex = /<!-- MACHINE-READABLE -->\s*```json\s*([\s\S]*?)```/g;
  let match;
  const jsonBlocks = [];

  while ((match = jsonBlockRegex.exec(mdContent)) !== null) {
    try {
      const parsed = JSON.parse(match[1].trim());
      jsonBlocks.push(parsed);
    } catch {
      // Skip malformed JSON blocks
    }
  }

  // Also try extracting JSON blocks without the comment marker as fallback
  if (jsonBlocks.length === 0) {
    const fallbackRegex = /```json\s*([\s\S]*?)```/g;
    while ((match = fallbackRegex.exec(mdContent)) !== null) {
      try {
        const parsed = JSON.parse(match[1].trim());
        jsonBlocks.push(parsed);
      } catch {
        // Skip
      }
    }
  }

  // Helper: find a value from a block by trying multiple key names
  function pick(block, ...keys) {
    for (const k of keys) {
      if (block[k] !== undefined && block[k] !== null) return block[k];
    }
    return undefined;
  }

  // Helper: normalize dos/donts — GPT may return objects or strings
  function normalizeDoDont(arr) {
    if (!Array.isArray(arr)) return [];
    return arr.map(item => typeof item === "string" ? item : item.action || item.finding || item.rule || JSON.stringify(item));
  }

  // Helper: normalize topics — GPT may return objects or strings
  function normalizeTopics(arr) {
    if (!Array.isArray(arr)) return [];
    return arr.map(item => typeof item === "string" ? item : item.topic || item.name || item.label || JSON.stringify(item));
  }

  // Merge all JSON blocks into result, handling varied key names from GPT
  for (const block of jsonBlocks) {
    // Topics
    const topics = pick(block, "ranked_topics", "top_performing_topics", "topics");
    if (topics) result.ranked_topics = normalizeTopics(topics);

    // Tone
    const tone = pick(block, "tone_profile", "tone_and_wording_guide", "tone", "wording_guide");
    if (tone) {
      if (Array.isArray(tone)) {
        result.tone_profile = { summary: tone.map(t => t.tone || t.style || t.name || "").filter(Boolean).join(", "), entries: tone };
      } else {
        result.tone_profile = tone;
      }
    }

    // Image strategy
    const images = pick(block, "image_types_ranked", "image_strategy", "image_styles");
    if (images) result.image_types_ranked = images;
    const styleGuide = pick(block, "style_guidelines", "visual_style");
    if (styleGuide) result.style_guidelines = typeof styleGuide === "string" ? styleGuide : JSON.stringify(styleGuide);

    // Examples
    const examples = pick(block, "examples", "example_high_performing_posts", "high_performing_posts");
    if (examples) result.examples = examples;

    // Cadence
    const cadence = pick(block, "posting_cadence", "cadence");
    if (cadence) {
      result.recommended_posts_per_day = cadence.recommended_posts_per_day || cadence.frequency || result.recommended_posts_per_day;
      result.content_mix = cadence.content_mix || result.content_mix;
      result.best_times = cadence.best_times || cadence.timing || result.best_times;
    }
    if (block.recommended_posts_per_day) result.recommended_posts_per_day = block.recommended_posts_per_day;
    if (block.content_mix) result.content_mix = block.content_mix;
    if (block.best_times) result.best_times = block.best_times;

    // Dos/Donts
    const dos = pick(block, "dos");
    if (dos) result.dos = normalizeDoDont(dos);
    const donts = pick(block, "donts");
    if (donts) result.donts = normalizeDoDont(donts);

    // Like/Engage topics
    const likeTops = pick(block, "like_topics", "like_and_engage_topics");
    if (likeTops) {
      if (Array.isArray(likeTops)) {
        const flat = [];
        for (const item of likeTops) {
          if (typeof item === "string") { flat.push(item); continue; }
          // For objects with action field, only include like/comment actions (skip "Skip", "Repost")
          const action = (item.action || "").toLowerCase();
          if (action.includes("skip") || action.includes("repost")) continue;
          if (item.topics) flat.push(...item.topics);
          else if (item.topic) flat.push(item.topic);
        }
        if (flat.length) result.like_topics = flat;
      }
    }

    const skipTops = pick(block, "skip_topics");
    if (skipTops) result.skip_topics = Array.isArray(skipTops) ? normalizeTopics(skipTops) : [skipTops];

    // Also extract skip from like_and_engage_topics
    if (Array.isArray(likeTops)) {
      for (const item of likeTops) {
        if (typeof item === "object" && item.action && item.action.toLowerCase().includes("skip")) {
          if (item.topics) result.skip_topics = [...result.skip_topics, ...item.topics];
        }
      }
    }

    if (block.comment_style) result.comment_style = block.comment_style;
    if (block.repost_criteria) result.repost_criteria = block.repost_criteria;

    // Also extract repost from like_and_engage_topics
    if (Array.isArray(likeTops)) {
      for (const item of likeTops) {
        if (typeof item === "object" && item.action && item.action.toLowerCase().includes("repost")) {
          if (item.topics) result.repost_criteria = item.topics.join(", ");
        }
      }
    }
  }

  return result;
}
