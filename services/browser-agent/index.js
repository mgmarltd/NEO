import "dotenv/config";
import fs from "fs/promises";
import path from "path";
import readline from "readline";
import { fileURLToPath } from "url";
import puppeteer from "puppeteer";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const AGENTS_DIR = path.resolve(__dirname, "../../agents");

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

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ── Parse cookies from curl command ──

function parseCookiesFromCurl(curlString) {
  let cookieStr = "";

  const bMatch = curlString.match(/-b\s+'([^']+)'/);
  if (bMatch) {
    cookieStr = bMatch[1];
  }

  if (!cookieStr) {
    const hMatch = curlString.match(/-H\s+'[Cc]ookie:\s*([^']+)'/);
    if (hMatch) {
      cookieStr = hMatch[1];
    }
  }

  if (!cookieStr) {
    throw new Error(
      "Could not find cookies in cookie.txt. Make sure it contains -b '...' or -H 'cookie: ...'"
    );
  }

  const cookies = cookieStr.split(";").map((pair) => {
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

  return cookies;
}

// ── Find agents with Instagram photos + cookie.txt ──

async function listReadyAgents() {
  const entries = await fs.readdir(AGENTS_DIR, { withFileTypes: true });
  const agents = [];

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const uuid = entry.name;
    const agentDir = path.join(AGENTS_DIR, uuid);

    const bgPath = path.join(agentDir, "background.json");
    try {
      await fs.access(bgPath);
    } catch {
      continue;
    }

    const cookiePath = path.join(agentDir, "cookie.txt");
    try {
      await fs.access(cookiePath);
    } catch {
      continue;
    }

    const instaDir = path.join(agentDir, "photos", "instagram");
    let latestPhoto = null;
    try {
      const files = await fs.readdir(instaDir);
      const pngFiles = files
        .filter((f) => f.endsWith(".png") && !f.startsWith("."))
        .sort();
      if (pngFiles.length === 0) continue;
      latestPhoto = path.join(instaDir, pngFiles[pngFiles.length - 1]);
    } catch {
      continue;
    }

    const raw = await fs.readFile(bgPath, "utf-8");
    const data = JSON.parse(raw);
    const name =
      data.identity?.preferred_name ||
      data.identity?.legal_name ||
      "Unknown";

    agents.push({ uuid, name, latestPhoto, cookiePath });
  }

  return agents;
}

// ── Select agent ──

async function selectAgent(agents) {
  const rl = createRL();

  console.log("\nAgents ready to post:\n");
  agents.forEach((a, i) => {
    console.log(`  [${i + 1}] ${a.name}  (${a.uuid})`);
    console.log(`      Latest: ${path.basename(a.latestPhoto)}`);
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

// ── Get latest Instagram photo for an agent ──

async function getLatestPhoto(uuid) {
  const instaDir = path.join(AGENTS_DIR, uuid, "photos", "instagram");
  const files = await fs.readdir(instaDir);
  const pngFiles = files
    .filter((f) => f.endsWith(".png") && !f.startsWith("."))
    .sort();
  if (pngFiles.length === 0) return null;
  return path.join(instaDir, pngFiles[pngFiles.length - 1]);
}

// ── Main ──

async function main() {
  console.log("╔══════════════════════════════════════════╗");
  console.log("║       Browser Agent — Post to X          ║");
  console.log("╚══════════════════════════════════════════╝");

  // 1. List & select agent
  const agents = await listReadyAgents();
  if (agents.length === 0) {
    console.error(
      "No agents ready (need background.json + cookie.txt + Instagram photos)."
    );
    process.exit(1);
  }

  const selected = await selectAgent(agents);
  console.log(`\nSelected: ${selected.name}`);

  // 2. Read cookies from agent's cookie.txt
  const curlContent = await fs.readFile(selected.cookiePath, "utf-8");
  const cookies = parseCookiesFromCurl(curlContent);
  console.log(`Loaded ${cookies.length} cookies from cookie.txt`);

  // 3. Launch browser & inject cookies
  console.log("\nLaunching Chrome...");
  const browser = await puppeteer.launch({
    headless: false,
    args: [
      "--no-sandbox",
      "--disable-setuid-sandbox",
      "--window-size=1280,900",
    ],
    defaultViewport: { width: 1280, height: 900 },
  });

  const page = await browser.newPage();
  console.log("Injecting session cookies...");
  await page.setCookie(...cookies);

  // 4. Navigate to X home to verify login
  await page.goto("https://x.com/home", {
    waitUntil: "networkidle2",
    timeout: 30000,
  });
  await sleep(2000);

  const currentUrl = page.url();
  if (currentUrl.includes("login") || currentUrl.includes("flow")) {
    console.error(
      "\nCookies are expired or invalid. Update cookie.txt with a fresh curl."
    );
    await browser.close();
    process.exit(1);
  }

  console.log("Logged in successfully.\n");

  // 5. Command loop — keeps running until user types 'exit'
  while (true) {
    const rl = createRL();
    console.log("╔══════════════════════════════════════════╗");
    console.log("║  Commands:                                ║");
    console.log("║    post   — Post latest photo to X        ║");
    console.log("║    reload — Refresh the latest photo      ║");
    console.log("║    home   — Navigate to X home            ║");
    console.log("║    exit   — Close browser and quit        ║");
    console.log("╚══════════════════════════════════════════╝\n");

    const cmd = (await ask(rl, "> ")).trim().toLowerCase();
    rl.close();

    if (cmd === "exit" || cmd === "quit") {
      console.log("Shutting down...");
      await browser.close();
      break;
    }

    if (cmd === "home") {
      console.log("Navigating to home...");
      await page.goto("https://x.com/home", {
        waitUntil: "networkidle2",
        timeout: 30000,
      });
      console.log("Done.\n");
      continue;
    }

    if (cmd === "reload") {
      const photo = await getLatestPhoto(selected.uuid);
      if (photo) {
        selected.latestPhoto = photo;
        console.log(`Latest photo: ${path.basename(photo)}\n`);
      } else {
        console.log("No photos found.\n");
      }
      continue;
    }

    if (cmd === "post") {
      // Re-check for the latest photo
      const photo = await getLatestPhoto(selected.uuid);
      if (photo) {
        selected.latestPhoto = photo;
      }

      console.log(`Posting: ${path.basename(selected.latestPhoto)}`);

      // Navigate to compose
      await page.goto("https://x.com/compose/post", {
        waitUntil: "networkidle2",
        timeout: 30000,
      });
      await sleep(2000);

      // Upload image
      console.log("Uploading photo...");
      const fileInput = await page.waitForSelector('input[type="file"]', {
        timeout: 15000,
      });
      await fileInput.uploadFile(selected.latestPhoto);
      await sleep(3000);
      console.log("Photo attached. Review in browser and click Post.\n");

      // Wait for user to confirm they posted
      const rl2 = createRL();
      await ask(rl2, "Press Enter after posting (or to skip)...");
      rl2.close();
      console.log();
      continue;
    }

    console.log(`Unknown command: ${cmd}\n`);
  }

  console.log("Browser agent stopped.");
}

main().catch((err) => {
  console.error("Error:", err.message);
  process.exit(1);
});
