import "dotenv/config";
import fs from "fs/promises";
import path from "path";
import readline from "readline";
import { fileURLToPath } from "url";
import { v4 as uuidv4 } from "uuid";
import OpenAI from "openai";
import { GoogleGenAI } from "@google/genai";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const AGENTS_DIR = path.resolve(__dirname, "../../agents");

// ── Prompt file paths (from agent-image-generator service) ──
const TASK_PROMPT_PATH = path.resolve(__dirname, "../agent-creator/task.md");
const FRONT_PROMPT_PATH = path.resolve(
  __dirname,
  "../agent-image-generator/creation/front-shot-generation.prompt"
);
const SIDE_PROMPT_PATH = path.resolve(
  __dirname,
  "../agent-image-generator/creation/side-shot-generation.prompt"
);
const BACK_PROMPT_PATH = path.resolve(
  __dirname,
  "../agent-image-generator/creation/back-shot-generation.prompt"
);

const openai = new OpenAI();
const genAI = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });

// ── Terminal helpers ──

function createRL() {
  return readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  });
}

function ask(rl, question) {
  return new Promise((resolve) => rl.question(question, resolve));
}

// ═══════════════════════════════════════════════
//  SEED COLLECTION — 3 modes
// ═══════════════════════════════════════════════

async function collectSeed() {
  const rl = createRL();

  console.log("How would you like to create the agent?\n");
  console.log("  [1] Auto Generate");
  console.log("  [2] Basic Questions");
  console.log("  [3] Agent Paragraph\n");

  const choice = await ask(rl, "Select mode (1/2/3): ");

  let seed;

  switch (choice.trim()) {
    case "1": {
      rl.close();
      seed = "Generate a completely random person with no specific constraints.";
      console.log("\nMode: Auto Generate\n");
      break;
    }

    case "2": {
      console.log("\nAnswer the following (press Enter to skip any):\n");

      const age = await ask(rl, "  Age: ");
      const gender = await ask(rl, "  Gender: ");
      const country = await ask(rl, "  Country: ");
      const city = await ask(rl, "  City: ");
      const language = await ask(rl, "  Language(s): ");
      const occupation = await ask(rl, "  Occupation / Industry: ");
      const relationship = await ask(rl, "  Relationship status: ");
      const hobbies = await ask(rl, "  Hobbies / Interests: ");

      rl.close();

      const parts = [];
      if (age.trim()) parts.push(`Age: ${age.trim()}`);
      if (gender.trim()) parts.push(`Gender: ${gender.trim()}`);
      if (country.trim()) parts.push(`Country: ${country.trim()}`);
      if (city.trim()) parts.push(`City: ${city.trim()}`);
      if (language.trim()) parts.push(`Languages: ${language.trim()}`);
      if (occupation.trim()) parts.push(`Occupation/Industry: ${occupation.trim()}`);
      if (relationship.trim()) parts.push(`Relationship status: ${relationship.trim()}`);
      if (hobbies.trim()) parts.push(`Hobbies/Interests: ${hobbies.trim()}`);

      if (parts.length === 0) {
        seed = "Generate a completely random person with no specific constraints.";
      } else {
        seed = parts.join("\n");
      }

      console.log("\nMode: Basic Questions\n");
      break;
    }

    case "3": {
      console.log("\nDescribe your agent (write a paragraph, then press Enter):\n");
      const paragraph = await ask(rl, "  > ");
      rl.close();

      seed = paragraph.trim() || "Generate a completely random person with no specific constraints.";
      console.log("\nMode: Agent Paragraph\n");
      break;
    }

    default: {
      rl.close();
      console.log("\nInvalid choice, defaulting to Auto Generate.\n");
      seed = "Generate a completely random person with no specific constraints.";
      break;
    }
  }

  return seed;
}

// ═══════════════════════════════════════════════
//  PHASE 1 — Create agent (background.json)
// ═══════════════════════════════════════════════

async function createAgent(seed) {
  const agentId = uuidv4();
  const agentDir = path.join(AGENTS_DIR, agentId);

  // Create directory structure
  await fs.mkdir(path.join(agentDir, "photos", "creation"), { recursive: true });
  await fs.mkdir(path.join(agentDir, "photos", "instagram"), { recursive: true });
  await fs.mkdir(path.join(agentDir, "photos", "x"), { recursive: true });
  await fs.mkdir(path.join(agentDir, "videos"), { recursive: true });
  await fs.mkdir(path.join(agentDir, "creation"), { recursive: true });

  // Generate profile via OpenAI
  const systemPrompt = await fs.readFile(TASK_PROMPT_PATH, "utf-8");
  const fullSystemPrompt = systemPrompt.replace(
    "<PASTE_SEED_TEXT_OR_SEED_JSON_HERE>",
    seed
  );

  const response = await openai.chat.completions.create({
    model: "gpt-4o",
    messages: [
      { role: "system", content: fullSystemPrompt },
      { role: "user", content: seed },
    ],
    temperature: 1,
    response_format: { type: "json_object" },
  });

  const profile = JSON.parse(response.choices[0].message.content);

  // Save background.json
  const bgPath = path.join(agentDir, "background.json");
  await fs.writeFile(bgPath, JSON.stringify(profile, null, 2), "utf-8");

  const name =
    profile.identity?.preferred_name ||
    profile.identity?.legal_name ||
    "Unknown";

  return { agentId, agentDir, name, profile, bgPath };
}

// ═══════════════════════════════════════════════
//  PHASE 2 — Front shot
// ═══════════════════════════════════════════════

async function generateFrontShot(agentDir, backgroundJson) {
  // Step A: Generate structured prompt via OpenAI
  const systemPrompt = await fs.readFile(FRONT_PROMPT_PATH, "utf-8");

  const response = await openai.chat.completions.create({
    model: "gpt-4o",
    messages: [
      { role: "system", content: systemPrompt },
      { role: "user", content: backgroundJson },
    ],
    temperature: 0.7,
    response_format: { type: "json_object" },
  });

  const promptJson = response.choices[0].message.content;

  // Save prompt
  await fs.writeFile(
    path.join(agentDir, "creation", "init.prompt"),
    promptJson,
    "utf-8"
  );

  // Step B: Generate image via Gemini
  const parsed = JSON.parse(promptJson);
  const fullPrompt = [
    parsed.prompt,
    `Negative prompt: ${parsed.negative_prompt}`,
    `Lighting: ${parsed.lighting}`,
    `Composition: ${parsed.composition}`,
    `Camera specs: ${parsed.camera_specs}`,
  ].join("\n\n");

  const imgResponse = await genAI.models.generateContent({
    model: "gemini-2.5-flash-image",
    contents: fullPrompt,
    config: { responseModalities: ["IMAGE", "TEXT"] },
  });

  for (const part of imgResponse.candidates[0].content.parts) {
    if (part.inlineData) {
      const buf = Buffer.from(part.inlineData.data, "base64");
      const imgPath = path.join(agentDir, "photos", "creation", "front.png");
      await fs.writeFile(imgPath, buf);
      return buf;
    }
  }

  throw new Error("Gemini did not return a front image.");
}

// ═══════════════════════════════════════════════
//  PHASE 3 — Side shot (uses front.png as ref)
// ═══════════════════════════════════════════════

async function generateSideShot(agentDir, frontImageBase64, backgroundJson) {
  // Step A: Generate structured prompt via OpenAI (with front image)
  const systemPrompt = await fs.readFile(SIDE_PROMPT_PATH, "utf-8");

  const response = await openai.chat.completions.create({
    model: "gpt-4o",
    messages: [
      { role: "system", content: systemPrompt },
      {
        role: "user",
        content: [
          {
            type: "image_url",
            image_url: { url: `data:image/png;base64,${frontImageBase64}` },
          },
          {
            type: "text",
            text: `Reference front image is attached above.\n\nbackground.json:\n${backgroundJson}`,
          },
        ],
      },
    ],
    temperature: 0.7,
    response_format: { type: "json_object" },
  });

  const promptJson = response.choices[0].message.content;

  // Save prompt
  await fs.writeFile(
    path.join(agentDir, "creation", "side.prompt"),
    promptJson,
    "utf-8"
  );

  // Step B: Generate image via Gemini with front image reference
  const parsed = JSON.parse(promptJson);
  const fullPrompt = [
    "Using the attached front-view reference image of this person, generate a SIDE PROFILE view of the SAME person.",
    "",
    parsed.prompt,
    `Negative prompt: ${parsed.negative_prompt}`,
    `Lighting: ${parsed.lighting}`,
    `Composition: ${parsed.composition}`,
    `Camera specs: ${parsed.camera_specs}`,
  ].join("\n\n");

  const imgResponse = await genAI.models.generateContent({
    model: "gemini-2.5-flash-image",
    contents: [
      {
        role: "user",
        parts: [
          { inlineData: { mimeType: "image/png", data: frontImageBase64 } },
          { text: fullPrompt },
        ],
      },
    ],
    config: { responseModalities: ["IMAGE", "TEXT"] },
  });

  for (const part of imgResponse.candidates[0].content.parts) {
    if (part.inlineData) {
      const buf = Buffer.from(part.inlineData.data, "base64");
      await fs.writeFile(
        path.join(agentDir, "photos", "creation", "side.png"),
        buf
      );
      return;
    }
  }

  throw new Error("Gemini did not return a side image.");
}

// ═══════════════════════════════════════════════
//  PHASE 4 — Back shot (uses front.png as ref)
// ═══════════════════════════════════════════════

async function generateBackShot(agentDir, frontImageBase64, backgroundJson) {
  // Step A: Generate structured prompt via OpenAI (with front image)
  const systemPrompt = await fs.readFile(BACK_PROMPT_PATH, "utf-8");

  const response = await openai.chat.completions.create({
    model: "gpt-4o",
    messages: [
      { role: "system", content: systemPrompt },
      {
        role: "user",
        content: [
          {
            type: "image_url",
            image_url: { url: `data:image/png;base64,${frontImageBase64}` },
          },
          {
            type: "text",
            text: `Reference front image is attached above.\n\nbackground.json:\n${backgroundJson}`,
          },
        ],
      },
    ],
    temperature: 0.7,
    response_format: { type: "json_object" },
  });

  const promptJson = response.choices[0].message.content;

  // Save prompt
  await fs.writeFile(
    path.join(agentDir, "creation", "back.prompt"),
    promptJson,
    "utf-8"
  );

  // Step B: Generate image via Gemini with front image reference
  const parsed = JSON.parse(promptJson);
  const fullPrompt = [
    "Using the attached front-view reference image of this person, generate a BACK VIEW of the SAME person facing away from the camera.",
    "",
    parsed.prompt,
    `Negative prompt: ${parsed.negative_prompt}`,
    `Lighting: ${parsed.lighting}`,
    `Composition: ${parsed.composition}`,
    `Camera specs: ${parsed.camera_specs}`,
  ].join("\n\n");

  const imgResponse = await genAI.models.generateContent({
    model: "gemini-2.5-flash-image",
    contents: [
      {
        role: "user",
        parts: [
          { inlineData: { mimeType: "image/png", data: frontImageBase64 } },
          { text: fullPrompt },
        ],
      },
    ],
    config: { responseModalities: ["IMAGE", "TEXT"] },
  });

  for (const part of imgResponse.candidates[0].content.parts) {
    if (part.inlineData) {
      const buf = Buffer.from(part.inlineData.data, "base64");
      await fs.writeFile(
        path.join(agentDir, "photos", "creation", "back.png"),
        buf
      );
      return;
    }
  }

  throw new Error("Gemini did not return a back image.");
}

// ═══════════════════════════════════════════════
//  MAIN — Full pipeline
// ═══════════════════════════════════════════════

async function main() {
  console.log("╔══════════════════════════════════════════╗");
  console.log("║          NEO AGENT ENGINE                ║");
  console.log("╚══════════════════════════════════════════╝\n");

  const seed = await collectSeed();
  console.log("Seed:", seed, "\n");

  // ── Phase 1: Create agent ──
  console.log("── Phase 1/4: Creating agent profile ──");
  const { agentId, agentDir, name } = await createAgent(seed);
  console.log(`   Agent: ${name}`);
  console.log(`   UUID:  ${agentId}`);
  console.log(`   Dir:   ${agentDir}`);

  const backgroundJson = await fs.readFile(
    path.join(agentDir, "background.json"),
    "utf-8"
  );

  // ── Phase 2: Front shot ──
  console.log("\n── Phase 2/4: Generating front shot ──");
  console.log("   [OpenAI] Creating image prompt...");
  const frontImageBuffer = await generateFrontShot(agentDir, backgroundJson);
  const frontImageBase64 = frontImageBuffer.toString("base64");
  console.log("   [Gemini] Front image saved.");

  // ── Phase 3: Side shot ──
  console.log("\n── Phase 3/4: Generating side shot ──");
  console.log("   [OpenAI] Creating image prompt...");
  await generateSideShot(agentDir, frontImageBase64, backgroundJson);
  console.log("   [Gemini] Side image saved.");

  // ── Phase 4: Back shot ──
  console.log("\n── Phase 4/4: Generating back shot ──");
  console.log("   [OpenAI] Creating image prompt...");
  await generateBackShot(agentDir, frontImageBase64, backgroundJson);
  console.log("   [Gemini] Back image saved.");

  // ── Done ──
  console.log("\n╔══════════════════════════════════════════╗");
  console.log("║          AGENT CREATED SUCCESSFULLY      ║");
  console.log("╚══════════════════════════════════════════╝");
  console.log(`\n  Name:  ${name}`);
  console.log(`  UUID:  ${agentId}`);
  console.log(`  Path:  ${agentDir}`);
  console.log(`\n  Files:`);
  console.log(`    background.json`);
  console.log(`    creation/init.prompt`);
  console.log(`    creation/side.prompt`);
  console.log(`    creation/back.prompt`);
  console.log(`    photos/creation/front.png`);
  console.log(`    photos/creation/side.png`);
  console.log(`    photos/creation/back.png\n`);
}

main().catch((err) => {
  console.error("\nEngine failed:", err.message);
  process.exit(1);
});
