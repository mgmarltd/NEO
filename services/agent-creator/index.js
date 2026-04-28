import "dotenv/config";
import fs from "fs/promises";
import path from "path";
import { fileURLToPath } from "url";
import { v4 as uuidv4 } from "uuid";
import OpenAI from "openai";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const AGENTS_DIR = path.resolve(__dirname, "../../agents");
const TASK_PROMPT_PATH = path.resolve(__dirname, "task.md");

async function loadTaskPrompt() {
  const content = await fs.readFile(TASK_PROMPT_PATH, "utf-8");
  return content;
}

function getSeedInput() {
  // Accept seed as CLI argument: node index.js '{"age": 25, "city": "Istanbul"}'
  // Or as free text:              node index.js "25 year old male from Istanbul"
  const arg = process.argv[2];
  if (!arg) {
    return "Generate a completely random person with no specific constraints.";
  }
  return arg;
}

async function createAgentDirectories(agentDir) {
  await fs.mkdir(path.join(agentDir, "photos", "creation"), { recursive: true });
  await fs.mkdir(path.join(agentDir, "photos", "instagram"), { recursive: true });
  await fs.mkdir(path.join(agentDir, "photos", "x"), { recursive: true });
  await fs.mkdir(path.join(agentDir, "videos"), { recursive: true });
}

async function generateAgent(seed) {
  const client = new OpenAI();
  const systemPrompt = await loadTaskPrompt();

  // Replace the placeholder with the actual seed input
  const fullSystemPrompt = systemPrompt.replace(
    "<PASTE_SEED_TEXT_OR_SEED_JSON_HERE>",
    seed
  );

  const response = await client.chat.completions.create({
    model: "gpt-4o",
    messages: [
      { role: "system", content: fullSystemPrompt },
      { role: "user", content: seed },
    ],
    temperature: 1,
    response_format: { type: "json_object" },
  });

  const content = response.choices[0].message.content;
  const profile = JSON.parse(content);
  return profile;
}

async function main() {
  const seed = getSeedInput();
  console.log("Seed input:", seed);

  // Generate UUID for the new agent
  const agentId = uuidv4();
  console.log("Agent UUID:", agentId);

  // Create agent directory structure
  const agentDir = path.join(AGENTS_DIR, agentId);
  await createAgentDirectories(agentDir);
  console.log("Created directory:", agentDir);

  // Generate profile via OpenAI
  console.log("Generating agent profile via OpenAI...");
  const profile = await generateAgent(seed);

  // Save to background.json
  const backgroundPath = path.join(agentDir, "background.json");
  await fs.writeFile(backgroundPath, JSON.stringify(profile, null, 2), "utf-8");
  console.log("Saved profile to:", backgroundPath);

  const name = profile.identity?.preferred_name || profile.identity?.legal_name || "Unknown";
  console.log(`\nAgent "${name}" created successfully.`);
  console.log("Agent ID:", agentId);

  return { agentId, profile };
}

main().catch((err) => {
  console.error("Error creating agent:", err.message);
  process.exit(1);
});
