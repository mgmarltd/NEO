import { fileURLToPath } from "url";
import path from "path";
const __dirname_early = path.dirname(fileURLToPath(import.meta.url));

// Load .env from browser-agent (shared API key)
import dotenv from "dotenv";
dotenv.config({ path: path.resolve(__dirname_early, "../browser-agent/.env") });

import fs from "fs/promises";
import readline from "readline";
import puppeteer from "puppeteer";
import { initStrategyDB, createSession, finishSession, getSessionStats } from "./db.js";
import { runResearch } from "./research.js";
import { runImageAnalysis, analyzePatterns } from "./analysis.js";
import { generateStrategyMd } from "./strategy-writer.js";

const __dirname = __dirname_early;
const AGENTS_DIR = path.resolve(__dirname, "../../agents");

// ── Helpers ──

function createRL() {
  return readline.createInterface({ input: process.stdin, output: process.stdout });
}
function ask(rl, q) {
  return new Promise((r) => rl.question(q, r));
}

// ── Cookie parser (duplicated from engage.js to keep services decoupled) ──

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

// ── Agent listing (duplicated from engage.js to keep services decoupled) ──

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
  console.log("\nAgents ready for strategy research:\n");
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

// ── Main orchestrator (exported for subprocess use from engage.js) ──

export async function runStrategyEngine(agentUUID) {
  // Find the agent
  const agents = await listReadyAgents();
  const agent = agentUUID
    ? agents.find(a => a.uuid === agentUUID)
    : null;

  if (agentUUID && !agent) {
    throw new Error(`Agent ${agentUUID} not found or not ready.`);
  }

  const selectedAgent = agent || await selectAgent(agents);
  console.log(`\n[Strategy Engine] Agent: ${selectedAgent.name} (${selectedAgent.uuid})`);

  // Check for existing strategy (skip if not --force)
  const strategyPath = path.join(selectedAgent.agentDir, "engagement-strategy.md");
  const forceArg = process.argv.includes("--force");
  if (!forceArg) {
    try {
      await fs.access(strategyPath);
      console.log(`[Strategy Engine] engagement-strategy.md already exists. Use --force to regenerate.`);
      return strategyPath;
    } catch {
      // Doesn't exist, proceed
    }
  }

  // Load background
  const bgRaw = await fs.readFile(selectedAgent.bgPath, "utf-8");
  const bg = JSON.parse(bgRaw);

  // Parse cookies
  const curlContent = await fs.readFile(selectedAgent.cookiePath, "utf-8");
  const cookies = parseCookiesFromCurl(curlContent);

  // Init strategy DB
  const dbPath = path.join(selectedAgent.agentDir, "strategy.db");
  const db = initStrategyDB(dbPath);
  const sessionId = createSession(db);
  console.log(`[Strategy Engine] Research session #${sessionId} started.\n`);

  // Launch browser
  console.log("[Strategy Engine] Launching Chrome...");
  const browser = await puppeteer.launch({
    headless: false,
    args: ["--no-sandbox", "--disable-setuid-sandbox", "--window-size=1280,900"],
    defaultViewport: { width: 1280, height: 900 },
  });

  const page = await browser.newPage();
  await page.setCookie(...cookies);
  await page.goto("https://x.com/home", { waitUntil: "domcontentloaded", timeout: 60000 });
  const { waitForDomStable } = await import("../browser-agent/browser-helpers.js");
  await waitForDomStable(page);

  // Verify login
  if (page.url().includes("login") || page.url().includes("flow")) {
    console.error("\n[Strategy Engine] Cookies expired. Update cookie.txt.");
    await browser.close();
    finishSession(db, sessionId, "failed");
    db.close();
    process.exit(1);
  }
  console.log("[Strategy Engine] Logged in.\n");

  try {
    // Phase 1: Research — search X.com and collect posts
    console.log("═══ PHASE 1: RESEARCH ═══\n");
    const researchResult = await runResearch(page, bg, db, sessionId, selectedAgent.agentDir);

    // Phase 2: Image Analysis — analyze screenshots via GPT-4o Vision
    console.log("\n═══ PHASE 2: IMAGE ANALYSIS ═══\n");
    await runImageAnalysis(db, sessionId);

    // Phase 3: Pattern Analysis — find engagement patterns via GPT-4o
    console.log("\n═══ PHASE 3: PATTERN ANALYSIS ═══\n");
    await analyzePatterns(db, sessionId, bg);

    // Phase 4: Generate Strategy Document
    console.log("\n═══ PHASE 4: STRATEGY GENERATION ═══\n");
    await generateStrategyMd(db, sessionId, bg, selectedAgent.agentDir);

    // Finish session
    finishSession(db, sessionId, "completed");
    const stats = getSessionStats(db, sessionId);

    console.log("\n═══ STRATEGY ENGINE COMPLETE ═══");
    console.log(`  Topics searched: ${stats.topics_searched}`);
    console.log(`  Posts collected: ${stats.posts_collected}`);
    console.log(`  Images analyzed: ${stats.images_analyzed}`);
    console.log(`  Patterns found:  ${stats.patterns_found}`);
    console.log(`  Strategy:        ${strategyPath}\n`);

  } catch (err) {
    console.error(`[Strategy Engine] Error: ${err.message}`);
    finishSession(db, sessionId, "failed");
    throw err;
  } finally {
    await browser.close();
    db.close();
  }

  return strategyPath;
}

// ── CLI entry point ──

const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectRun) {
  // Parse --agent UUID
  const agentIdx = process.argv.indexOf("--agent");
  const agentUUID = agentIdx !== -1 ? process.argv[agentIdx + 1] : null;

  runStrategyEngine(agentUUID).catch((err) => {
    console.error("Fatal error:", err.message);
    process.exit(1);
  });
}
