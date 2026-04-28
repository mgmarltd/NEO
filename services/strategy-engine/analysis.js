import fs from "fs/promises";
import OpenAI from "openai";
import {
  getTopPostsByEngagement,
  getImageAnalyses,
  insertImageAnalysis,
  insertPatternAnalysis,
} from "./db.js";

let _openai;
function getOpenAI() {
  if (!_openai) _openai = new OpenAI();
  return _openai;
}

// ── Build agent context from background.json (mirrors engage.js:230-287) ──

export function buildAgentContext(bg) {
  return {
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
    career_headline: bg.career?.headline || "",
    industry: bg.career?.roles?.[0]?.industry || "",
    hobbies: bg.hobbies_and_interests?.hobbies?.map((h) => {
      let s = h.name;
      if (h.notes) s += ` — ${h.notes}`;
      return s;
    }) || [],
    interests: bg.hobbies_and_interests?.interests?.map((i) => {
      let s = `${i.topic} (${i.intensity || "moderate"})`;
      if (i.notes) s += ` — ${i.notes}`;
      return s;
    }) || [],
    favorite_creators: bg.hobbies_and_interests?.media_taste?.creators_or_influencers || [],
    goals: [
      ...(bg.goals?.short_term_0_6_months?.map((g) => g.goal) || []),
      ...(bg.goals?.mid_term_6_24_months?.map((g) => g.goal) || []),
      ...(bg.goals?.long_term_2_plus_years?.map((g) => g.goal) || []),
    ],
  };
}

// ── Phase A: Analyze post images via GPT-4o Vision ──

export async function analyzePostImage(screenshotPath, postText) {
  let imageBase64;
  try {
    const buf = await fs.readFile(screenshotPath);
    imageBase64 = buf.toString("base64");
  } catch {
    return null;
  }

  const response = await getOpenAI().chat.completions.create({
    model: "gpt-4o",
    messages: [
      {
        role: "system",
        content: `You analyze social media post images to identify visual strategies that drive engagement.
Classify the image and describe its style. Return JSON only:
{
  "image_type": "infographic" | "selfie" | "meme" | "screenshot" | "photo" | "chart" | "quote_card" | "product" | "other",
  "description": "what the image shows in 1-2 sentences",
  "style_notes": "visual style observations — colors, text overlays, composition, branding, etc."
}`,
      },
      {
        role: "user",
        content: [
          {
            type: "text",
            text: `Post text: "${postText || "(no text)"}".\nAnalyze the image in this post:`,
          },
          {
            type: "image_url",
            image_url: { url: `data:image/png;base64,${imageBase64}` },
          },
        ],
      },
    ],
    temperature: 0.3,
    response_format: { type: "json_object" },
    max_tokens: 300,
  });

  try {
    return JSON.parse(response.choices[0].message.content);
  } catch {
    return null;
  }
}

// ── Run image analysis for all screenshotted posts ──

export async function runImageAnalysis(db, sessionId) {
  const analyses = getImageAnalyses(db, sessionId);
  let analyzed = 0;

  for (const row of analyses) {
    // Skip if already analyzed (has image_type set)
    if (row.image_type) continue;
    if (!row.screenshot_path) continue;

    console.log(`  [Analysis] Analyzing image for post #${row.post_id}...`);
    const result = await analyzePostImage(row.screenshot_path, row.post_text);

    if (result) {
      // Update the existing image_analyses row
      const { default: Database } = await import("better-sqlite3");
      db.prepare(`
        UPDATE image_analyses
        SET image_type = ?, description = ?, style_notes = ?
        WHERE id = ?
      `).run(result.image_type, result.description, result.style_notes, row.id);
      analyzed++;
    }
  }

  console.log(`  [Analysis] Analyzed ${analyzed} images.`);
  return analyzed;
}

// ── Phase B: Pattern analysis via GPT-4o ──

export async function analyzePatterns(db, sessionId, bg) {
  const topPosts = getTopPostsByEngagement(db, sessionId, 50);
  const imageAnalyses = getImageAnalyses(db, sessionId);
  const agentContext = buildAgentContext(bg);

  if (topPosts.length === 0) {
    console.log("  [Analysis] No posts to analyze patterns from.");
    return [];
  }

  // Build post summaries for the prompt
  const postSummaries = topPosts.map((p, i) => ({
    id: p.id,
    text: (p.post_text || "").substring(0, 300),
    likes: p.likes,
    retweets: p.retweets,
    replies: p.replies,
    views: p.views,
    engagement_rate: p.engagement_rate,
    has_image: !!p.has_image,
    has_video: !!p.has_video,
    author: p.author_handle,
  }));

  // Build image analysis summaries
  const imageInfo = imageAnalyses
    .filter(ia => ia.image_type)
    .map(ia => ({
      post_id: ia.post_id,
      image_type: ia.image_type,
      description: ia.description,
      style_notes: ia.style_notes,
    }));

  const response = await getOpenAI().chat.completions.create({
    model: "gpt-4o",
    messages: [
      {
        role: "system",
        content: `You are an expert social media strategist analyzing X.com (Twitter) engagement data.

Given a set of top-performing posts from searches relevant to a specific person's interests, identify patterns that drive engagement. Analyze across these categories:

1. **tone** — What tone/voice drives engagement? (casual, authoritative, humorous, contrarian, etc.)
2. **topics** — Which specific sub-topics get the most engagement?
3. **image_style** — What visual styles work? (from image analysis data)
4. **format** — Post structure patterns (threads, one-liners, listicles, question-led, etc.)
5. **cadence** — Timing and frequency observations
6. **dos** — Specific things to do (with evidence from the data)
7. **donts** — Specific things to avoid (with evidence from the data)

For each finding, cite the post IDs that support it. Be specific and data-driven, not generic.

Return JSON:
{
  "findings": [
    {
      "category": "tone|topics|image_style|format|cadence|dos|donts",
      "finding": "specific observation backed by data",
      "confidence": 0.0-1.0,
      "evidence_post_ids": [1, 2, 3]
    }
  ]
}

Generate 15-25 findings total across all categories.`,
      },
      {
        role: "user",
        content: `AGENT PROFILE:\n${JSON.stringify(agentContext, null, 2)}\n\nTOP ${postSummaries.length} POSTS BY ENGAGEMENT:\n${JSON.stringify(postSummaries, null, 2)}\n\nIMAGE ANALYSES (${imageInfo.length} posts):\n${JSON.stringify(imageInfo, null, 2)}`,
      },
    ],
    temperature: 0.4,
    response_format: { type: "json_object" },
    max_tokens: 3000,
  });

  let result;
  try {
    result = JSON.parse(response.choices[0].message.content);
  } catch {
    console.log("  [Analysis] Failed to parse pattern analysis response");
    return [];
  }

  const findings = result.findings || [];

  // Store findings in DB
  for (const f of findings) {
    insertPatternAnalysis(
      db, sessionId,
      f.category, f.finding, f.confidence,
      f.evidence_post_ids || []
    );
  }

  console.log(`  [Analysis] Found ${findings.length} patterns across categories.`);
  return findings;
}
