/**
 * browser-helpers.js — MCP-inspired Puppeteer utilities
 *
 * Centralizes selector resolution (ARIA-first with data-testid fallback),
 * DOM-stability waiting, human-like delays, and smart click/fill helpers.
 */

// ── Centralized selector map ──
// Each entry: [ariaSelector, testidFallback]
export const SELECTORS = {
  tweet:              ['article[role="article"]',                                     'article[data-testid="tweet"]'],
  tweetText:          ['article[role="article"] div[lang]',                           '[data-testid="tweetText"]'],
  like:               ['button[aria-label*="Like"]:not([aria-label*="Liked"])',        '[data-testid="like"]'],
  unlike:             ['button[aria-label*="Liked"]',                                 '[data-testid="unlike"]'],
  reply:              ['button[aria-label*="Reply"]',                                 '[data-testid="reply"]'],
  retweet:            ['button[aria-label*="Repost"]',                                '[data-testid="retweet"]'],
  retweetConfirm:     ['[role="menuitem"][data-testid="retweetConfirm"]',             '[data-testid="retweetConfirm"]'],
  tweetEditor:        ['[role="textbox"][data-testid="tweetTextarea_0"]',             '[data-testid="tweetTextarea_0"]'],
  tweetButton:        ['[data-testid="tweetButton"]',                                '[data-testid="tweetButton"]'],
  tweetButtonInline:  ['[data-testid="tweetButtonInline"]',                           '[data-testid="tweetButtonInline"]'],
  profileLink:        ['a[aria-label="Profile"]',                                     'a[data-testid="AppTabBar_Profile_Link"]'],
  exploreLink:        ['a[aria-label="Explore"]',                                     'a[data-testid="AppTabBar_Explore_Link"]'],
  searchInput:        ['input[aria-label="Search query"]',                            'input[data-testid="SearchBox_Search_Input"]'],
  editProfile:        ['[aria-label="Edit profile"][role="button"]',                  '[data-testid="editProfileButton"]'],
  saveProfile:        ['[data-testid="Profile_Save_Button"]',                         '[data-testid="Profile_Save_Button"]'],
};

// ── Tiny helpers (private) ──

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function rand(min, max) {
  return Math.floor(Math.random() * (max - min + 1)) + min;
}

// ── waitForDomStable ──
// Uses MutationObserver inside the page to wait until DOM stops changing.

export async function waitForDomStable(page, { timeout = 10000, idleMs = 500 } = {}) {
  try {
    await page.evaluate(
      (timeoutMs, idle) => {
        return new Promise((resolve, reject) => {
          let timer = null;
          const deadline = setTimeout(() => {
            if (observer) observer.disconnect();
            resolve(); // resolve even on timeout — don't block the bot
          }, timeoutMs);

          const observer = new MutationObserver(() => {
            if (timer) clearTimeout(timer);
            timer = setTimeout(() => {
              observer.disconnect();
              clearTimeout(deadline);
              resolve();
            }, idle);
          });

          observer.observe(document.body, {
            childList: true,
            subtree: true,
            attributes: true,
            characterData: true,
          });

          // Kick-start: if DOM is already stable, resolve after idleMs
          timer = setTimeout(() => {
            observer.disconnect();
            clearTimeout(deadline);
            resolve();
          }, idle);
        });
      },
      timeout,
      idleMs
    );
  } catch {
    // page might have navigated; swallow
  }
}

// ── resolveElement ──
// Looks up a logical name in SELECTORS and tries ARIA selector first,
// falls back to data-testid.  Returns ElementHandle | null.

export async function resolveElement(page, name, { within, timeout = 5000 } = {}) {
  const pair = SELECTORS[name];
  if (!pair) {
    console.log(`  [resolve] Unknown selector name: "${name}"`);
    return null;
  }
  const [ariaSel, testidSel] = pair;

  // If we have a parent element to scope within, search inside it
  if (within) {
    const el = await within.$(ariaSel).catch(() => null) || await within.$(testidSel).catch(() => null);
    return el;
  }

  // Try ARIA first
  let el = null;
  try {
    el = await page.waitForSelector(ariaSel, { timeout: Math.min(timeout, 3000) });
  } catch {
    // ARIA selector didn't match in time
  }

  if (el) return el;

  // Fallback to data-testid
  try {
    el = await page.waitForSelector(testidSel, { timeout: Math.min(timeout, 3000) });
  } catch {
    // testid also didn't match
  }

  return el;
}

// ── smartClick ──
// Resolves an element by name, clicks it via Puppeteer,
// falls back to physical mouse movement + click if requested.

export async function smartClick(page, name, { fallbackToMouse = false, timeout = 5000 } = {}) {
  const el = await resolveElement(page, name, { timeout });
  if (el) {
    try {
      await el.click();
      return true;
    } catch {
      // element might be obscured — fall through to mouse fallback
    }
  }

  if (fallbackToMouse) {
    const pair = SELECTORS[name];
    if (!pair) return false;
    // Try ARIA then testid with physical mouse
    return (await forceMouseClick(page, pair[0])) || (await forceMouseClick(page, pair[1]));
  }

  return false;
}

// ── smartFill ──
// Resolves a named element, focuses it, and fills using React-compatible
// native setter + event dispatch.

export async function smartFill(page, name, value) {
  const pair = SELECTORS[name];
  if (!pair) return false;
  const [ariaSel, testidSel] = pair;

  const filled = await page.evaluate(
    (sel1, sel2, val) => {
      const el = document.querySelector(sel1) || document.querySelector(sel2);
      if (!el) return false;
      el.focus();
      // For contenteditable (tweet editor)
      if (el.getAttribute("contenteditable") === "true" || el.getAttribute("role") === "textbox") {
        document.execCommand("selectAll", false, null);
        document.execCommand("insertText", false, val);
        return true;
      }
      // For regular inputs/textareas — React-compatible native setter
      const isTextarea = el.tagName === "TEXTAREA";
      const proto = isTextarea ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
      const nativeSetter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
      if (nativeSetter) nativeSetter.call(el, val);
      else el.value = val;
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
      return true;
    },
    ariaSel,
    testidSel,
    value
  );

  return filled;
}

// ── humanDelay ──
// Categorized random delays that replace raw sleep(rand(...)) calls.

const DELAY_RANGES = {
  micro:     [50,   200],
  read:      [1000, 4000],
  think:     [2000, 5000],
  between:   [1500, 3000],
  browse:    [3000, 6000],
  longPause: [5000, 15000],
};

export async function humanDelay(category) {
  const range = DELAY_RANGES[category];
  if (!range) {
    console.log(`  [delay] Unknown category "${category}", using 'between'`);
    return sleep(rand(1500, 3000));
  }
  return sleep(rand(range[0], range[1]));
}

// ── forceMouseClick ──
// Moves the mouse to an element's center with slight wobble and physically clicks.

export async function forceMouseClick(page, selector) {
  const box = await page.evaluate((sel) => {
    const el = document.querySelector(sel);
    if (!el) return null;
    const rect = el.getBoundingClientRect();
    return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2, w: rect.width, h: rect.height };
  }, selector);
  if (!box) return false;
  const offsetX = rand(-2, 2);
  const offsetY = rand(-2, 2);
  await page.mouse.move(box.x + offsetX, box.y + offsetY, { steps: rand(5, 15) });
  await sleep(rand(100, 300));
  await page.mouse.click(box.x + offsetX, box.y + offsetY);
  return true;
}

// ── forceMouseClickInArticle ──
// Force-clicks an element inside a specific tweet article by index.

export async function forceMouseClickInArticle(page, articleIndex, innerSelector) {
  const box = await page.evaluate(
    (idx, sel) => {
      const articles = document.querySelectorAll('article[data-testid="tweet"]');
      if (!articles[idx]) return null;
      const el = articles[idx].querySelector(sel);
      if (!el) return null;
      const rect = el.getBoundingClientRect();
      return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
    },
    articleIndex,
    innerSelector
  );
  if (!box) return false;
  const offsetX = rand(-2, 2);
  const offsetY = rand(-2, 2);
  await page.mouse.move(box.x + offsetX, box.y + offsetY, { steps: rand(5, 15) });
  await sleep(rand(100, 300));
  await page.mouse.click(box.x + offsetX, box.y + offsetY);
  return true;
}

// ── getAccessibilitySnapshot ──
// Wraps page.accessibility.snapshot() for richer context alongside screenshots.

export async function getAccessibilitySnapshot(page) {
  try {
    const snapshot = await page.accessibility.snapshot();
    return snapshot;
  } catch {
    return null;
  }
}
