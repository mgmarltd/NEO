/**
 * tiktok-helpers.js — TikTok-specific Puppeteer utilities
 *
 * Reuses core helpers from browser-helpers.js (waitForDomStable, humanDelay,
 * forceMouseClick, getAccessibilitySnapshot) and adds TikTok-specific
 * selectors, element resolution, scroll-snap navigation, and video data
 * extraction.
 */

import fs from "fs/promises";
import path from "path";
import { execSync } from "child_process";
import {
  waitForDomStable,
  humanDelay,
  forceMouseClick,
  getAccessibilitySnapshot,
} from "../browser-agent/browser-helpers.js";

// Re-export shared helpers so engage.js only needs to import from here
export { waitForDomStable, humanDelay, forceMouseClick, getAccessibilitySnapshot };

// ── Tiny helpers (private) ──

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function rand(min, max) {
  return Math.floor(Math.random() * (max - min + 1)) + min;
}

// ── TikTok Selector Map ──
// 3-level fallback: data-e2e → aria-label → CSS class/tag
// Each entry: [dataE2e, ariaLabel, cssFallback]

export const TT_SELECTORS = {
  videoContainer:   ['[data-e2e="recommend-list-item-container"]',  null,                                           'div[class*="DivItemContainer"]'],
  videoPlayer:      ['[data-e2e="feed-video"]',                     null,                                           'video'],
  videoCaption:     ['[data-e2e="video-desc"]',                     null,                                           'div[class*="DivVideoInfoContainer"] span'],
  videoAuthor:      ['[data-e2e="video-author-uniqueid"]',          null,                                           'a[class*="StyledAuthorAnchor"] span'],
  likeButton:       ['[data-e2e="like-icon"]',                      'button[aria-label*="Like"]',                    'span[data-e2e="like-icon"]'],
  commentButton:    ['[data-e2e="comment-icon"]',                   'button[aria-label*="Comment"]',                 'button[class*="ButtonActionItem"]:nth-child(2)'],
  shareButton:      ['[data-e2e="share-icon"]',                     'button[aria-label*="Share"]',                   'button[class*="ButtonActionItem"]:nth-child(3)'],
  followButton:     ['[data-e2e="browse-follow"]',                  'button[aria-label*="Follow"]',                  'button[class*="FollowButton"]'],
  likeCount:        ['[data-e2e="like-count"]',                     null,                                           'strong[data-e2e="like-count"]'],
  commentCount:     ['[data-e2e="comment-count"]',                  null,                                           'strong[data-e2e="comment-count"]'],
  commentInput:     ['[data-e2e="comment-input"]',                  'div[aria-label*="comment" i]',                  'div[contenteditable="true"][class*="DivInputEditorContainer"]'],
  commentSubmit:    ['[data-e2e="comment-post"]',                   'button[aria-label*="Post" i]',                  'div[class*="DivPostButton"]'],
  commentList:      ['[data-e2e="comment-list-item"]',              null,                                           'div[class*="DivCommentItemContainer"]'],
  searchInput:      ['[data-e2e="search-user-input"]',              'input[aria-label*="Search"]',                   'input[type="search"]'],
  fypTab:           ['[data-e2e="nav-foryou"]',                     'a[aria-label*="For You"]',                      'a[href*="/foryou"]'],
  followingTab:     ['[data-e2e="nav-following"]',                  'a[aria-label*="Following"]',                    'a[href*="/following"]'],
  exploreTab:       ['[data-e2e="nav-explore"]',                    'a[aria-label*="Explore"]',                      'a[href*="/explore"]'],
  loginModal:       ['[data-e2e="modal-close-inner-button"]',       'button[aria-label="Close"]',                    'div[class*="DivCloseIcon"], button[class*="CloseButton"]'],
};

// ── ttResolveElement ──
// Resolve element using TT_SELECTORS 3-level chain.
// Returns ElementHandle | null.

export async function ttResolveElement(page, name, { within, timeout = 5000 } = {}) {
  const triple = TT_SELECTORS[name];
  if (!triple) {
    console.log(`  [tt-resolve] Unknown selector name: "${name}"`);
    return null;
  }
  const [e2eSel, ariaSel, cssSel] = triple;

  if (within) {
    for (const sel of [e2eSel, ariaSel, cssSel]) {
      if (!sel) continue;
      const el = await within.$(sel).catch(() => null);
      if (el) return el;
    }
    return null;
  }

  // Try each level with short timeouts
  for (const sel of [e2eSel, ariaSel, cssSel]) {
    if (!sel) continue;
    try {
      const el = await page.waitForSelector(sel, { timeout: Math.min(timeout, 2000) });
      if (el) return el;
    } catch {
      // selector didn't match in time
    }
  }

  return null;
}

// ── ttSmartClick ──
// Click with 3-level fallback + optional mouse fallback.

export async function ttSmartClick(page, name, { fallbackToMouse = false, timeout = 5000 } = {}) {
  const el = await ttResolveElement(page, name, { timeout });
  if (el) {
    try {
      await el.click();
      return true;
    } catch {
      // element might be obscured
    }
  }

  if (fallbackToMouse) {
    const triple = TT_SELECTORS[name];
    if (!triple) return false;
    for (const sel of triple) {
      if (!sel) continue;
      const clicked = await forceMouseClick(page, sel);
      if (clicked) return true;
    }
  }

  return false;
}

// ── ttSmartFill ──
// Fill contenteditable (TikTok comment input) or regular inputs.

export async function ttSmartFill(page, name, value) {
  const triple = TT_SELECTORS[name];
  if (!triple) return false;
  const [e2eSel, ariaSel, cssSel] = triple;

  const filled = await page.evaluate(
    (sel1, sel2, sel3, val) => {
      const el = (sel1 && document.querySelector(sel1)) ||
                 (sel2 && document.querySelector(sel2)) ||
                 (sel3 && document.querySelector(sel3));
      if (!el) return false;
      el.focus();
      if (el.getAttribute("contenteditable") === "true" || el.getAttribute("role") === "textbox") {
        document.execCommand("selectAll", false, null);
        document.execCommand("insertText", false, val);
        return true;
      }
      // Regular input
      const isTextarea = el.tagName === "TEXTAREA";
      const proto = isTextarea ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
      const nativeSetter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
      if (nativeSetter) nativeSetter.call(el, val);
      else el.value = val;
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
      return true;
    },
    e2eSel,
    ariaSel,
    cssSel,
    value
  );

  return filled;
}

// ── scrollToNextVideo ──
// TikTok desktop navigates videos via keyboard (Down arrow) or the
// on-screen down-arrow button, NOT window.scrollBy. The feed container
// swaps videos on key press.

export async function scrollToNextVideo(page, screenshotsDir) {
  // Record which video src is currently playing so we can verify the switch
  const beforeSrc = await page.evaluate(() => {
    const v = document.querySelector("video");
    return v ? v.currentSrc || v.src : null;
  });

  // Strategy 1: Press Down arrow — TikTok's primary navigation
  await page.keyboard.press("ArrowDown");
  await sleep(400);

  // Check if video changed
  let changed = await _videoChanged(page, beforeSrc);
  if (changed) {
    await waitForDomStable(page, { timeout: 2000, idleMs: 200 });
    return true;
  }

  // Strategy 2: Click TikTok's down-arrow button on the right side
  const btnClicked = await page.evaluate(() => {
    const downBtns = document.querySelectorAll(
      'button[data-e2e="arrow-right"], button[data-e2e="arrow-down"], ' +
      'button[class*="ButtonBasic"]:last-child, ' +
      'svg[class*="StyledDownArrow"]'
    );
    for (const btn of downBtns) {
      const rect = btn.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0 && rect.right > window.innerWidth * 0.7) {
        btn.click();
        return true;
      }
    }
    const arrows = document.querySelectorAll('[class*="arrow" i], [class*="Arrow" i], [class*="next" i]');
    for (const a of arrows) {
      const rect = a.getBoundingClientRect();
      if (rect.width > 20 && rect.height > 20 && rect.right > window.innerWidth * 0.6) {
        a.click();
        return true;
      }
    }
    return false;
  });

  if (btnClicked) {
    await sleep(400);
    changed = await _videoChanged(page, beforeSrc);
    if (changed) {
      await waitForDomStable(page, { timeout: 2000, idleMs: 200 });
      return true;
    }
  }

  // Strategy 3: Mouse wheel on the video area
  const videoBox = await page.evaluate(() => {
    const v = document.querySelector("video");
    if (!v) return null;
    const rect = v.getBoundingClientRect();
    return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
  });
  if (videoBox) {
    await page.mouse.move(videoBox.x, videoBox.y);
    await page.mouse.wheel({ deltaY: 800 });
    await sleep(400);
    changed = await _videoChanged(page, beforeSrc);
    if (changed) {
      await waitForDomStable(page, { timeout: 2000, idleMs: 200 });
      return true;
    }
  }

  // ── ALL strategies failed — something is blocking (CAPTCHA, modal, etc.) ──
  // Do NOT dismiss. Alert the human and wait.
  console.log(`\n  *** SCROLL BLOCKED — possible CAPTCHA or overlay! ***`);
  console.log(`  *** Waiting for human to resolve... ***\n`);

  // Save screenshot
  try {
    const buf = await page.screenshot({ encoding: "binary" });
    if (screenshotsDir) {
      await fs.mkdir(screenshotsDir, { recursive: true });
      const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
      const screenshotPath = path.join(screenshotsDir, `blocked_${timestamp}.png`);
      await fs.writeFile(screenshotPath, buf);
      console.log(`  [Blocked] Screenshot saved: ${screenshotPath}`);
    }
  } catch {}

  // Play alert sound repeatedly until resolved
  while (true) {
    try {
      if (process.platform === "darwin") {
        execSync("afplay /System/Library/Sounds/Sosumi.aiff");
      } else {
        process.stdout.write("\x07");
      }
    } catch {
      process.stdout.write("\x07");
    }

    // Wait 5 seconds then check if the block is gone (human solved it)
    await sleep(5000);

    // Try scrolling again
    await page.keyboard.press("ArrowDown");
    await sleep(600);
    const nowChanged = await _videoChanged(page, beforeSrc);
    if (nowChanged) {
      console.log(`  *** Block resolved! Resuming... ***\n`);
      // One more alert to confirm
      try {
        if (process.platform === "darwin") {
          execSync("afplay /System/Library/Sounds/Glass.aiff");
        }
      } catch {}
      await waitForDomStable(page, { timeout: 2000, idleMs: 200 });
      return true;
    }
    console.log(`  [Blocked] Still blocked... waiting for human...`);
  }
}

// Helper: check if the current video source changed from before
async function _videoChanged(page, beforeSrc) {
  const afterSrc = await page.evaluate(() => {
    const v = document.querySelector("video");
    return v ? v.currentSrc || v.src : null;
  });
  return afterSrc && afterSrc !== beforeSrc;
}

// ── scrollToPrevVideo ──
// Navigate to previous video via Up arrow.

export async function scrollToPrevVideo(page) {
  await page.keyboard.press("ArrowUp");
  await sleep(400);
  await waitForDomStable(page, { timeout: 2000, idleMs: 200 });
  return true;
}

// ── extractCurrentVideoData ──
// Extracts data about the currently visible video from the DOM.

export async function extractCurrentVideoData(page) {
  return page.evaluate(() => {
    // Find the video element currently in view
    const videos = document.querySelectorAll("video");
    let activeVideo = null;
    for (const v of videos) {
      const rect = v.getBoundingClientRect();
      if (rect.top >= -100 && rect.top < window.innerHeight * 0.5) {
        activeVideo = v;
        break;
      }
    }

    // Find the enclosing container (walk up to find the item container)
    let container = activeVideo?.closest('[data-e2e="recommend-list-item-container"]')
                 || activeVideo?.closest('div[class*="DivItemContainer"]')
                 || activeVideo?.parentElement?.parentElement?.parentElement;

    if (!container) container = document;

    // Extract caption
    const captionEl = container.querySelector('[data-e2e="video-desc"]')
                   || container.querySelector('div[class*="DivVideoInfoContainer"] span');
    const caption = captionEl ? captionEl.innerText.trim() : "";

    // Extract author
    const authorEl = container.querySelector('[data-e2e="video-author-uniqueid"]')
                  || container.querySelector('a[class*="StyledAuthorAnchor"]');
    const author = authorEl ? (authorEl.innerText || authorEl.textContent || "").trim().replace("@", "") : "";

    // Extract counts
    const likeCountEl = container.querySelector('[data-e2e="like-count"]');
    const commentCountEl = container.querySelector('[data-e2e="comment-count"]');
    const shareCountEl = container.querySelector('[data-e2e="share-count"]');
    const likes = likeCountEl ? likeCountEl.innerText.trim() : "";
    const comments = commentCountEl ? commentCountEl.innerText.trim() : "";
    const shares = shareCountEl ? shareCountEl.innerText.trim() : "";

    // Check if already liked (button state)
    const likeBtn = container.querySelector('[data-e2e="like-icon"]')
                 || container.querySelector('button[aria-label*="Like"]');
    const isLiked = likeBtn
      ? (likeBtn.getAttribute("aria-pressed") === "true" ||
         likeBtn.classList.toString().includes("liked") ||
         likeBtn.querySelector('svg[fill="rgb(254, 44, 85)"]') !== null ||
         likeBtn.closest('[class*="liked" i]') !== null)
      : false;

    // Check if already followed
    const followBtn = container.querySelector('[data-e2e="browse-follow"]')
                   || container.querySelector('button[class*="FollowButton"]');
    const isFollowed = !followBtn || followBtn.style.display === "none";

    // Music info
    const musicEl = container.querySelector('[data-e2e="video-music"]')
                 || container.querySelector('div[class*="DivMusicText"]');
    const music = musicEl ? musicEl.innerText.trim() : "";

    // Video timing
    const videoDuration = activeVideo ? activeVideo.duration || 0 : 0;
    const videoCurrentTime = activeVideo ? activeVideo.currentTime || 0 : 0;

    // URL
    const linkEl = container.querySelector('a[href*="/video/"]');
    const url = linkEl ? linkEl.href : window.location.href;

    return {
      url,
      caption: caption.substring(0, 500),
      author,
      likes,
      comments,
      shares,
      isLiked,
      isFollowed,
      music,
      videoDuration: Math.round(videoDuration),
      videoCurrentTime: Math.round(videoCurrentTime),
    };
  });
}

// ── checkForCaptcha ──
// Proactively checks if a CAPTCHA or verification overlay is visible.
// If found: screenshot, alert sound, and wait for human to solve it.

export async function checkForCaptcha(page, screenshotsDir) {
  const captchaDetected = await page.evaluate(() => {
    function isVisible(el) {
      if (!el) return false;
      const rect = el.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) return false;
      const style = window.getComputedStyle(el);
      if (style.display === "none") return false;
      if (style.visibility === "hidden") return false;
      if (parseFloat(style.opacity) < 0.1) return false;
      if (rect.bottom < 0 || rect.top > window.innerHeight) return false;
      if (rect.right < 0 || rect.left > window.innerWidth) return false;
      return true;
    }

    // Check for common CAPTCHA / verification elements
    const captchaSelectors = [
      // TikTok verification
      '[class*="captcha" i]',
      '[id*="captcha" i]',
      '[class*="verify" i][class*="container" i]',
      '[class*="Verify" i][class*="Container" i]',
      '[data-e2e*="verify" i]',
      // Iframe-based CAPTCHAs
      'iframe[src*="captcha" i]',
      'iframe[src*="verify" i]',
      'iframe[src*="challenge" i]',
      // Slide/puzzle CAPTCHA
      '[class*="secsdk" i]',
      '[class*="captcha_verify" i]',
      '[class*="SliderCaptcha" i]',
      '[class*="puzzle" i]',
      // Generic verification overlays
      '[class*="verify-bar" i]',
      '[class*="VerifyBar" i]',
      '[class*="verification" i]',
    ];

    for (const sel of captchaSelectors) {
      const els = document.querySelectorAll(sel);
      for (const el of els) {
        if (isVisible(el)) {
          const rect = el.getBoundingClientRect();
          // Must be a substantial element, not a tiny hidden thing
          if (rect.width > 50 && rect.height > 50) {
            return sel;
          }
        }
      }
    }

    // Also check page title / body text for verification keywords
    const bodyText = document.body?.innerText || "";
    const title = document.title || "";
    const combined = (title + " " + bodyText.substring(0, 2000)).toLowerCase();
    if (
      combined.includes("verify you are human") ||
      combined.includes("security verification") ||
      combined.includes("slide to verify") ||
      combined.includes("complete the puzzle") ||
      combined.includes("drag the slider") ||
      combined.includes("captcha")
    ) {
      return "text-match";
    }

    return null;
  });

  if (!captchaDetected) return false;

  console.log(`\n  *** CAPTCHA DETECTED (${captchaDetected})! ***`);
  console.log(`  *** Waiting for human to solve... ***\n`);

  // Save screenshot
  try {
    const buf = await page.screenshot({ encoding: "binary" });
    if (screenshotsDir) {
      await fs.mkdir(screenshotsDir, { recursive: true });
      const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
      const screenshotPath = path.join(screenshotsDir, `captcha_${timestamp}.png`);
      await fs.writeFile(screenshotPath, buf);
      console.log(`  [CAPTCHA] Screenshot saved: ${screenshotPath}`);
    }
  } catch {}

  // Alert sound loop — keep beeping every 5s until captcha is gone
  while (true) {
    try {
      if (process.platform === "darwin") {
        execSync("afplay /System/Library/Sounds/Sosumi.aiff");
      } else {
        process.stdout.write("\x07");
      }
    } catch {
      process.stdout.write("\x07");
    }

    await sleep(5000);

    // Re-check if captcha is still there
    const stillThere = await page.evaluate(() => {
      function isVisible(el) {
        if (!el) return false;
        const rect = el.getBoundingClientRect();
        if (rect.width === 0 || rect.height === 0) return false;
        const style = window.getComputedStyle(el);
        if (style.display === "none" || style.visibility === "hidden" || parseFloat(style.opacity) < 0.1) return false;
        if (rect.bottom < 0 || rect.top > window.innerHeight) return false;
        return true;
      }
      const sels = [
        '[class*="captcha" i]', '[id*="captcha" i]', '[class*="verify" i][class*="container" i]',
        '[class*="secsdk" i]', '[class*="captcha_verify" i]', '[class*="SliderCaptcha" i]',
        '[class*="puzzle" i]', 'iframe[src*="captcha" i]', 'iframe[src*="verify" i]',
      ];
      for (const sel of sels) {
        const els = document.querySelectorAll(sel);
        for (const el of els) {
          if (isVisible(el) && el.getBoundingClientRect().width > 50) return true;
        }
      }
      const text = ((document.title || "") + " " + (document.body?.innerText || "").substring(0, 2000)).toLowerCase();
      if (text.includes("verify you are human") || text.includes("slide to verify") || text.includes("captcha")) return true;
      return false;
    });

    if (!stillThere) {
      console.log(`  *** CAPTCHA solved! Resuming... ***\n`);
      try {
        if (process.platform === "darwin") {
          execSync("afplay /System/Library/Sounds/Glass.aiff");
        }
      } catch {}
      return true;
    }
    console.log(`  [CAPTCHA] Still waiting for human...`);
  }
}

// ── dismissLoginModal ──
// TikTok aggressively pushes login/signup modals. Dismiss them.
// When a modal IS dismissed: takes a screenshot, saves it, and plays an alert sound.

export async function dismissLoginModal(page, screenshotsDir) {
  const dismissed = await page.evaluate(() => {
    // Helper: check if an element is truly visible to the user
    function isVisible(el) {
      if (!el) return false;
      const rect = el.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) return false;
      const style = window.getComputedStyle(el);
      if (style.display === "none") return false;
      if (style.visibility === "hidden") return false;
      if (parseFloat(style.opacity) < 0.1) return false;
      // Must be within viewport
      if (rect.bottom < 0 || rect.top > window.innerHeight) return false;
      if (rect.right < 0 || rect.left > window.innerWidth) return false;
      return true;
    }

    // First: check if there's actually a visible modal/dialog overlay on screen.
    // TikTok login modals have a dark backdrop + a dialog container.
    // Only proceed if we detect a visible modal-like overlay covering the page.
    const modalContainers = document.querySelectorAll(
      '[role="dialog"], [data-e2e="modal-overlay"], div[class*="DivLoginContainer"], ' +
      'div[class*="DivModalContainer"], div[class*="LoginModal"]'
    );
    let hasVisibleModal = false;
    for (const mc of modalContainers) {
      if (isVisible(mc)) {
        const rect = mc.getBoundingClientRect();
        // Modal should be a substantial overlay, not a tiny hidden element
        if (rect.width > 200 && rect.height > 200) {
          hasVisibleModal = true;
          break;
        }
      }
    }

    // Also check for visible backdrop/mask that covers most of the screen
    if (!hasVisibleModal) {
      const masks = document.querySelectorAll('div[class*="DivMask"], div[class*="Backdrop"]');
      for (const mask of masks) {
        if (isVisible(mask)) {
          const rect = mask.getBoundingClientRect();
          // A real modal mask covers most of the viewport
          if (rect.width > window.innerWidth * 0.5 && rect.height > window.innerHeight * 0.5) {
            hasVisibleModal = true;
            break;
          }
        }
      }
    }

    if (!hasVisibleModal) return null;

    // Modal IS visible — now try to close it
    // Strategy 1: Close button with data-e2e
    const closeBtn = document.querySelector('[data-e2e="modal-close-inner-button"]');
    if (isVisible(closeBtn)) { closeBtn.click(); return "data-e2e"; }

    // Strategy 2: aria-label Close inside a dialog
    const dialogs = document.querySelectorAll('[role="dialog"], div[class*="Modal"]');
    for (const dialog of dialogs) {
      if (!isVisible(dialog)) continue;
      const closeInDialog = dialog.querySelector('button[aria-label="Close"], [class*="CloseIcon"], [class*="DivCloseIcon"]');
      if (isVisible(closeInDialog)) { closeInDialog.click(); return "dialog-close"; }
    }

    // Strategy 3: Any visible close button/icon
    const closeIcons = document.querySelectorAll('div[class*="CloseIcon"], div[class*="DivCloseIcon"], button[class*="CloseButton"]');
    for (const icon of closeIcons) {
      if (isVisible(icon)) { icon.click(); return "css-close"; }
    }

    // Strategy 4: Click the backdrop to dismiss
    const masks = document.querySelectorAll('div[class*="DivMask"], div[class*="Backdrop"]');
    for (const mask of masks) {
      if (isVisible(mask)) { mask.click(); return "overlay"; }
    }

    return null;
  });

  if (dismissed) {
    console.log(`  [LoginModal] Dismissed via ${dismissed}`);

    // Take screenshot BEFORE the modal fully disappears
    try {
      const buf = await page.screenshot({ encoding: "binary" });
      if (screenshotsDir) {
        await fs.mkdir(screenshotsDir, { recursive: true });
        const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
        const screenshotPath = path.join(screenshotsDir, `login_modal_${timestamp}.png`);
        await fs.writeFile(screenshotPath, buf);
        console.log(`  [LoginModal] Screenshot saved: ${screenshotPath}`);
      }
    } catch (err) {
      console.log(`  [LoginModal] Screenshot failed: ${err.message}`);
    }

    // Play alert sound (macOS afplay, fallback to bell character)
    try {
      if (process.platform === "darwin") {
        execSync("afplay /System/Library/Sounds/Glass.aiff &");
      } else {
        process.stdout.write("\x07"); // terminal bell
      }
    } catch {
      process.stdout.write("\x07");
    }
    console.log(`  [LoginModal] *** ALERT: Login modal detected! Check screenshot. ***`);

    await sleep(500);
  }

  return !!dismissed;
}
