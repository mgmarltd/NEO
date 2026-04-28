import "dotenv/config";
import fs from "fs/promises";
import path from "path";
import readline from "readline";
import { fileURLToPath } from "url";
import OpenAI from "openai";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const AGENTS_DIR = path.resolve(__dirname, "../../../agents");
const DECISION_PROMPT_PATH = path.resolve(__dirname, "decision.prompt");

const openai = new OpenAI();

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

// ── List agents with background.json ──

async function listAgents() {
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
      const timezone = data.identity?.location?.timezone || "Unknown TZ";
      const city = data.identity?.location?.city || "";
      agents.push({ uuid: entry.name, name, timezone, city, bgPath });
    } catch {
      // no background.json – skip
    }
  }

  return agents;
}

// ── Select agent ──

async function selectAgent(agents) {
  const rl = createRL();

  console.log("\nAvailable agents:\n");
  agents.forEach((a, i) => {
    console.log(`  [${i + 1}] ${a.name}  (${a.city}, ${a.timezone})`);
    console.log(`      ${a.uuid}`);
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

// ── Get real current time in agent's timezone ──

function getCurrentTimeInTimezone(timezone) {
  const now = new Date();
  const formatted = now.toLocaleString("en-US", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
    weekday: "long",
  });

  // Also get the ISO string in that timezone
  const iso = now.toLocaleString("sv-SE", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });

  return { formatted, iso: iso.replace(" ", "T"), utcNow: now.toISOString() };
}

// ── Generate 3-hour simulation ──

async function generateDecision(backgroundJson, timezone) {
  const systemPrompt = await fs.readFile(DECISION_PROMPT_PATH, "utf-8");
  const realTime = getCurrentTimeInTimezone(timezone);

  const timeInjection = [
    `CRITICAL TIME CONTEXT (use these exact values):`,
    `- Current real date & time in agent's timezone (${timezone}): ${realTime.iso}`,
    `- Current UTC time: ${realTime.utcNow}`,
    `- Human-readable: ${realTime.formatted}`,
    `- simulation_start MUST be: ${realTime.iso}`,
    ``,
    `Here is the agent's background.json:`,
    backgroundJson,
  ].join("\n");

  const response = await openai.chat.completions.create({
    model: "gpt-4o",
    messages: [
      { role: "system", content: systemPrompt },
      { role: "user", content: timeInjection },
    ],
    temperature: 0.9,
    response_format: { type: "json_object" },
  });

  const content = response.choices[0].message.content;
  return JSON.parse(content);
}

// ── Main ──

async function main() {
  console.log("╔══════════════════════════════════════════╗");
  console.log("║      DECISION MAKING — 3 Hour Sim       ║");
  console.log("╚══════════════════════════════════════════╝");

  // 1. List & select agent
  const agents = await listAgents();
  if (agents.length === 0) {
    console.error("No agents with background.json found in", AGENTS_DIR);
    process.exit(1);
  }

  const selected = await selectAgent(agents);
  console.log(`\nSelected: ${selected.name} (${selected.uuid})`);

  // 2. Read background.json
  const backgroundJson = await fs.readFile(selected.bgPath, "utf-8");

  // 3. Generate simulation with real current time
  const realTime = getCurrentTimeInTimezone(selected.timezone);
  console.log(`Current time in ${selected.timezone}: ${realTime.formatted}`);
  console.log("Simulating next 3 hours...\n");
  const simulation = await generateDecision(backgroundJson, selected.timezone);

  // 4. Create timestamp for filename
  const now = new Date();
  const timestamp = now.toISOString().replace(/[:.]/g, "-");

  // 5. Save to agents/<UUID>/daily-updates/<timestamp>.json
  const updatesDir = path.join(AGENTS_DIR, selected.uuid, "daily-updates");
  await fs.mkdir(updatesDir, { recursive: true });

  const outputPath = path.join(updatesDir, `${timestamp}.json`);
  await fs.writeFile(outputPath, JSON.stringify(simulation, null, 2), "utf-8");

  // 6. Print summary
  console.log(`Simulation: ${simulation.simulation_start} → ${simulation.simulation_end}`);
  console.log(`Location:   ${simulation.location_context?.city}, ${simulation.location_context?.environment}`);
  console.log(`Energy:     ${simulation.state_summary?.energy_level_0_100}/100`);
  console.log(`Mood:       ${simulation.state_summary?.mental_state}`);
  console.log();

  console.log("Timeline:");
  for (const entry of simulation.timeline) {
    const mins = entry.time_offset_min;
    const h = Math.floor(mins / 60);
    const m = String(mins % 60).padStart(2, "0");
    console.log(`  +${h}:${m}  ${entry.activity} (${entry.location}) [${Math.round(entry.confidence * 100)}%]`);
  }

  console.log(`\nSaved to: ${outputPath}`);
}

main().catch((err) => {
  console.error("Error:", err.message);
  process.exit(1);
});
