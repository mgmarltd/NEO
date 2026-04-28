import "dotenv/config";
import fs from "fs/promises";
import path from "path";
import readline from "readline";
import { fileURLToPath } from "url";
import OpenAI from "openai";
import { GoogleGenAI } from "@google/genai";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const AGENTS_DIR = path.resolve(__dirname, "../../agents");
const SIDE_SHOT_PROMPT_PATH = path.resolve(
  __dirname,
  "creation/side-shot-generation.prompt"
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

// ── Step 1: List agents that have front.png ──

async function listAgentsWithFrontShot() {
  const entries = await fs.readdir(AGENTS_DIR, { withFileTypes: true });
  const agents = [];

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;

    const frontPath = path.join(
      AGENTS_DIR,
      entry.name,
      "photos",
      "creation",
      "front.png"
    );

    try {
      await fs.access(frontPath);
    } catch {
      continue; // no front.png – skip
    }

    // Try to read a name from background.json
    let name = "Unknown";
    const bgPath = path.join(AGENTS_DIR, entry.name, "background.json");
    try {
      const raw = await fs.readFile(bgPath, "utf-8");
      const data = JSON.parse(raw);
      name =
        data.identity?.preferred_name ||
        data.identity?.legal_name ||
        "Unknown";
    } catch {
      // no background.json – that's fine
    }

    agents.push({ uuid: entry.name, name, frontPath, bgPath });
  }

  return agents;
}

// ── Step 2: Agent selection ──

async function selectAgent(agents) {
  const rl = createRL();

  console.log("\nAgents with front shot:\n");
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

// ── Step 3: Generate structured side-shot prompt via OpenAI ──

async function generateSidePrompt(frontImageBase64, backgroundJson) {
  const systemPrompt = await fs.readFile(SIDE_SHOT_PROMPT_PATH, "utf-8");
  const client = new OpenAI();

  const userContent = [
    {
      type: "image_url",
      image_url: {
        url: `data:image/png;base64,${frontImageBase64}`,
      },
    },
    {
      type: "text",
      text: backgroundJson
        ? `Reference front image is attached above.\n\nbackground.json:\n${backgroundJson}`
        : "Reference front image is attached above. No background.json available.",
    },
  ];

  const response = await client.chat.completions.create({
    model: "gpt-4o",
    messages: [
      { role: "system", content: systemPrompt },
      { role: "user", content: userContent },
    ],
    temperature: 0.7,
    response_format: { type: "json_object" },
  });

  return response.choices[0].message.content;
}

// ── Step 4: Generate side image via Gemini with front image reference ──

async function generateSideImage(promptJson, frontImageBase64) {
  const parsed = JSON.parse(promptJson);

  const textParts = [
    "Using the attached front-view reference image of this person, generate a SIDE PROFILE view of the SAME person.",
    "",
    parsed.prompt,
    `Negative prompt: ${parsed.negative_prompt}`,
    `Lighting: ${parsed.lighting}`,
    `Composition: ${parsed.composition}`,
    `Camera specs: ${parsed.camera_specs}`,
  ];
  const fullPrompt = textParts.join("\n\n");

  const genAI = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });

  const response = await genAI.models.generateContent({
    model: "gemini-2.5-flash-image",
    contents: [
      {
        role: "user",
        parts: [
          {
            inlineData: {
              mimeType: "image/png",
              data: frontImageBase64,
            },
          },
          { text: fullPrompt },
        ],
      },
    ],
    config: {
      responseModalities: ["IMAGE", "TEXT"],
    },
  });

  for (const part of response.candidates[0].content.parts) {
    if (part.inlineData) {
      return Buffer.from(part.inlineData.data, "base64");
    }
  }

  throw new Error("Gemini did not return an image in the response.");
}

// ── Main ──

async function main() {
  // 1. List agents with a front.png
  const agents = await listAgentsWithFrontShot();
  if (agents.length === 0) {
    console.error(
      "No agents with photos/creation/front.png found in",
      AGENTS_DIR
    );
    process.exit(1);
  }

  // 2. Pick one
  const selected = await selectAgent(agents);
  console.log(`\nSelected: ${selected.name} (${selected.uuid})`);

  // 3. Read front image as base64
  const frontImageBuffer = await fs.readFile(selected.frontPath);
  const frontImageBase64 = frontImageBuffer.toString("base64");
  console.log("Loaded front image:", selected.frontPath);

  // 4. Check if side prompt already exists
  const creationDir = path.join(AGENTS_DIR, selected.uuid, "creation");
  await fs.mkdir(creationDir, { recursive: true });
  const promptPath = path.join(creationDir, "side.prompt");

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
      let backgroundJson = null;
      try {
        backgroundJson = await fs.readFile(selected.bgPath, "utf-8");
      } catch {
        // no background.json
      }
      console.log("Regenerating side-shot prompt via OpenAI...");
      promptJson = await generateSidePrompt(frontImageBase64, backgroundJson);
      await fs.writeFile(promptPath, promptJson, "utf-8");
      console.log("Saved prompt to:", promptPath);
    } else {
      console.log("Using existing prompt.");
      promptJson = await fs.readFile(promptPath, "utf-8");
    }
  } else {
    let backgroundJson = null;
    try {
      backgroundJson = await fs.readFile(selected.bgPath, "utf-8");
    } catch {
      // no background.json
    }
    console.log("Generating side-shot prompt via OpenAI...");
    promptJson = await generateSidePrompt(frontImageBase64, backgroundJson);
    await fs.writeFile(promptPath, promptJson, "utf-8");
    console.log("Saved prompt to:", promptPath);
  }

  // 5. Generate side image via Gemini with front image as reference
  console.log("Generating side image via Gemini 2.5 Flash...");
  const imageBuffer = await generateSideImage(promptJson, frontImageBase64);

  // 6. Save to agents/<UUID>/photos/creation/side.png
  const photosDir = path.join(
    AGENTS_DIR,
    selected.uuid,
    "photos",
    "creation"
  );
  await fs.mkdir(photosDir, { recursive: true });
  const imagePath = path.join(photosDir, "side.png");
  await fs.writeFile(imagePath, imageBuffer);
  console.log("Saved image to:", imagePath);

  console.log(`\nSide shot for "${selected.name}" generated successfully.`);
}

main().catch((err) => {
  console.error("Error:", err.message);
  process.exit(1);
});
