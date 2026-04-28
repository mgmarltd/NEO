import "dotenv/config";
import fs from "fs/promises";
import path from "path";
import readline from "readline";
import { fileURLToPath } from "url";
import OpenAI from "openai";
import { GoogleGenAI } from "@google/genai";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const AGENTS_DIR = path.resolve(__dirname, "../../agents");
const FRONT_SHOT_PROMPT_PATH = path.resolve(
  __dirname,
  "creation/front-shot-generation.prompt"
);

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

// ── Step 1: List agents that have a background.json ──

async function listAgentsWithBackground() {
  const entries = await fs.readdir(AGENTS_DIR, { withFileTypes: true });
  const agents = [];

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const bgPath = path.join(AGENTS_DIR, entry.name, "background.json");
    try {
      await fs.access(bgPath);
      const raw = await fs.readFile(bgPath, "utf-8");
      const data = JSON.parse(raw);
      const name =
        data.identity?.preferred_name ||
        data.identity?.legal_name ||
        "Unknown";
      agents.push({ uuid: entry.name, name, bgPath });
    } catch {
      // no background.json – skip
    }
  }

  return agents;
}

// ── Step 2: Prompt selection in terminal ──

async function selectAgent(agents) {
  const rl = createRL();

  console.log("\nAvailable agents:\n");
  agents.forEach((a, i) => {
    console.log(`  [${i + 1}] ${a.name}  (${a.uuid})`);
  });
  console.log();

  const answer = await ask(rl, "Select an agent (number): ");
  rl.close();

  const index = parseInt(answer, 10) - 1;
  if (isNaN(index) || index < 0 || index >= agents.length) {
    throw new Error("Invalid selection.");
  }

  return agents[index];
}

// ── Step 3: Generate structured prompt via OpenAI ──

async function generateImagePrompt(backgroundJson) {
  const systemPrompt = await fs.readFile(FRONT_SHOT_PROMPT_PATH, "utf-8");
  const client = new OpenAI();

  const response = await client.chat.completions.create({
    model: "gpt-4o",
    messages: [
      { role: "system", content: systemPrompt },
      { role: "user", content: backgroundJson },
    ],
    temperature: 0.7,
    response_format: { type: "json_object" },
  });

  return response.choices[0].message.content;
}

// ── Step 4: Generate image via Gemini 2.5 Flash ──

async function generateImage(promptJson) {
  const parsed = JSON.parse(promptJson);

  // Build a single text prompt from the structured object
  const parts = [
    parsed.prompt,
    `Negative prompt: ${parsed.negative_prompt}`,
    `Lighting: ${parsed.lighting}`,
    `Composition: ${parsed.composition}`,
    `Camera specs: ${parsed.camera_specs}`,
  ];
  const fullPrompt = parts.join("\n\n");

  const genAI = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });

  const response = await genAI.models.generateContent({
    model: "gemini-2.5-flash-image",
    contents: fullPrompt,
    config: {
      responseModalities: ["IMAGE", "TEXT"],
    },
  });

  // Extract the image part from the response
  for (const part of response.candidates[0].content.parts) {
    if (part.inlineData) {
      return Buffer.from(part.inlineData.data, "base64");
    }
  }

  throw new Error("Gemini did not return an image in the response.");
}

// ── Main ──

async function main() {
  // 1. List agents
  const agents = await listAgentsWithBackground();
  if (agents.length === 0) {
    console.error("No agents with background.json found in", AGENTS_DIR);
    process.exit(1);
  }

  // 2. Let user pick one
  const selected = await selectAgent(agents);
  console.log(`\nSelected: ${selected.name} (${selected.uuid})`);

  // 3. Check if init.prompt already exists
  const creationDir = path.join(AGENTS_DIR, selected.uuid, "creation");
  await fs.mkdir(creationDir, { recursive: true });
  const promptPath = path.join(creationDir, "init.prompt");

  let promptJson;
  let promptExists = false;
  try {
    await fs.access(promptPath);
    promptExists = true;
  } catch {
    // does not exist
  }

  if (promptExists) {
    const rl = createRL();
    const answer = await ask(
      rl,
      `Prompt already exists at ${promptPath}\nRecreate it? (y/n): `
    );
    rl.close();

    if (answer.trim().toLowerCase() === "y") {
      const backgroundJson = await fs.readFile(selected.bgPath, "utf-8");
      console.log("Regenerating image prompt via OpenAI...");
      promptJson = await generateImagePrompt(backgroundJson);
      await fs.writeFile(promptPath, promptJson, "utf-8");
      console.log("Saved prompt to:", promptPath);
    } else {
      console.log("Using existing prompt.");
      promptJson = await fs.readFile(promptPath, "utf-8");
    }
  } else {
    const backgroundJson = await fs.readFile(selected.bgPath, "utf-8");
    console.log("Generating image prompt via OpenAI...");
    promptJson = await generateImagePrompt(backgroundJson);
    await fs.writeFile(promptPath, promptJson, "utf-8");
    console.log("Saved prompt to:", promptPath);
  }

  // 6. Generate image via Gemini 2.5 Flash
  console.log("Generating image via Gemini 2.5 Flash...");
  const imageBuffer = await generateImage(promptJson);

  // 7. Save image to agents/<UUID>/photos/creation/front.png
  const photosDir = path.join(AGENTS_DIR, selected.uuid, "photos", "creation");
  await fs.mkdir(photosDir, { recursive: true });
  const imagePath = path.join(photosDir, "front.png");
  await fs.writeFile(imagePath, imageBuffer);
  console.log("Saved image to:", imagePath);

  console.log(`\nFront shot for "${selected.name}" generated successfully.`);
}

main().catch((err) => {
  console.error("Error:", err.message);
  process.exit(1);
});
