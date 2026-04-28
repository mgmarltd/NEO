import "dotenv/config";
import fs from "fs/promises";
import path from "path";
import readline from "readline";
import { fileURLToPath } from "url";
import OpenAI from "openai";
import { GoogleGenAI } from "@google/genai";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const AGENTS_DIR = path.resolve(__dirname, "../../agents");
const INSTA_PROMPT_PATH = path.resolve(
  __dirname,
  "instagram/instagram-image-gen.prompt"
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

// ── Find agents that are fully set up ──

async function listReadyAgents() {
  const entries = await fs.readdir(AGENTS_DIR, { withFileTypes: true });
  const agents = [];

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const uuid = entry.name;
    const agentDir = path.join(AGENTS_DIR, uuid);

    // Must have background.json
    const bgPath = path.join(agentDir, "background.json");
    try {
      await fs.access(bgPath);
    } catch {
      continue;
    }

    // Must have all 3 creation photos
    const frontPath = path.join(agentDir, "photos", "creation", "front.png");
    const sidePath = path.join(agentDir, "photos", "creation", "side.png");
    const backPath = path.join(agentDir, "photos", "creation", "back.png");
    try {
      await fs.access(frontPath);
      await fs.access(sidePath);
      await fs.access(backPath);
    } catch {
      continue;
    }

    // Must have at least one daily-update
    const updatesDir = path.join(agentDir, "daily-updates");
    let latestUpdate = null;
    try {
      const files = await fs.readdir(updatesDir);
      const jsonFiles = files.filter((f) => f.endsWith(".json")).sort();
      if (jsonFiles.length === 0) continue;
      latestUpdate = path.join(updatesDir, jsonFiles[jsonFiles.length - 1]);
    } catch {
      continue;
    }

    // Read name
    const raw = await fs.readFile(bgPath, "utf-8");
    const data = JSON.parse(raw);
    const name =
      data.identity?.preferred_name ||
      data.identity?.legal_name ||
      "Unknown";

    agents.push({
      uuid,
      name,
      bgPath,
      frontPath,
      sidePath,
      backPath,
      latestUpdate,
    });
  }

  return agents;
}

// ── Select agent ──

async function selectAgent(agents) {
  const rl = createRL();

  console.log("\nAgents ready for Instagram post:\n");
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

// ── Generate image prompt via OpenAI (with 3 reference images) ──

async function generateInstaPrompt(agent) {
  const systemPrompt = await fs.readFile(INSTA_PROMPT_PATH, "utf-8");
  const backgroundJson = await fs.readFile(agent.bgPath, "utf-8");
  const dailyUpdateJson = await fs.readFile(agent.latestUpdate, "utf-8");

  const [frontBuf, sideBuf, backBuf] = await Promise.all([
    fs.readFile(agent.frontPath),
    fs.readFile(agent.sidePath),
    fs.readFile(agent.backPath),
  ]);

  const response = await openai.chat.completions.create({
    model: "gpt-4o",
    messages: [
      { role: "system", content: systemPrompt },
      {
        role: "user",
        content: [
          {
            type: "text",
            text: `background.json:\n${backgroundJson}`,
          },
          {
            type: "text",
            text: `daily_update_json (latest):\n${dailyUpdateJson}`,
          },
          {
            type: "text",
            text: "Reference images (front, side, back):",
          },
          {
            type: "image_url",
            image_url: {
              url: `data:image/png;base64,${frontBuf.toString("base64")}`,
            },
          },
          {
            type: "image_url",
            image_url: {
              url: `data:image/png;base64,${sideBuf.toString("base64")}`,
            },
          },
          {
            type: "image_url",
            image_url: {
              url: `data:image/png;base64,${backBuf.toString("base64")}`,
            },
          },
        ],
      },
    ],
    temperature: 0.8,
  });

  return response.choices[0].message.content;
}

// ── Generate Instagram image via Gemini (with front reference only) ──

async function generateInstaImage(promptText, agent) {
  const frontBuf = await fs.readFile(agent.frontPath);

  const response = await genAI.models.generateContent({
    model: "gemini-2.5-flash-image",
    contents: [
      {
        role: "user",
        parts: [
          {
            inlineData: {
              mimeType: "image/png",
              data: frontBuf.toString("base64"),
            },
          },
          {
            text: `This is the reference photo of the person. Generate a new image of the SAME person (same face, same features, same identity) in a different scene as described below.\n\n${promptText}`,
          },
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

  throw new Error("Gemini did not return an image.");
}

// ── Main ──

async function main() {
  console.log("╔══════════════════════════════════════════╗");
  console.log("║       Instagram Post Generator           ║");
  console.log("╚══════════════════════════════════════════╝");

  // 1. List & select
  const agents = await listReadyAgents();
  if (agents.length === 0) {
    console.error(
      "No agents ready (need background.json + 3 creation photos + daily-update)."
    );
    process.exit(1);
  }

  const selected = await selectAgent(agents);
  console.log(`\nSelected: ${selected.name} (${selected.uuid})`);
  console.log(`Using daily update: ${path.basename(selected.latestUpdate)}`);

  // 2. Generate prompt via OpenAI
  console.log("\n[OpenAI] Generating Instagram image prompt...");
  const promptText = await generateInstaPrompt(selected);

  // 3. Save prompt
  const promptsDir = path.join(
    AGENTS_DIR,
    selected.uuid,
    "photos",
    "instagram",
    "prompts"
  );
  await fs.mkdir(promptsDir, { recursive: true });

  const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
  const promptPath = path.join(promptsDir, `${timestamp}.txt`);
  await fs.writeFile(promptPath, promptText, "utf-8");
  console.log("Saved prompt to:", promptPath);

  // 4. Generate image via Gemini
  console.log("\n[Gemini] Generating Instagram image...");
  const imageBuffer = await generateInstaImage(promptText, selected);

  // 5. Save image
  const instaDir = path.join(AGENTS_DIR, selected.uuid, "photos", "instagram");
  const imagePath = path.join(instaDir, `${timestamp}.png`);
  await fs.writeFile(imagePath, imageBuffer);
  console.log("Saved image to:", imagePath);

  console.log(
    `\nInstagram post for "${selected.name}" generated successfully.`
  );
}

main().catch((err) => {
  console.error("Error:", err.message);
  process.exit(1);
});
