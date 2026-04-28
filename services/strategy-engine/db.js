import Database from "better-sqlite3";

export function initStrategyDB(dbPath) {
  const db = new Database(dbPath);
  db.pragma("journal_mode = WAL");

  db.exec(`
    CREATE TABLE IF NOT EXISTS research_sessions (
      id              INTEGER PRIMARY KEY AUTOINCREMENT,
      started_at      TEXT NOT NULL DEFAULT (datetime('now')),
      finished_at     TEXT,
      topics_searched  INTEGER DEFAULT 0,
      posts_collected  INTEGER DEFAULT 0,
      status          TEXT NOT NULL DEFAULT 'running'
    );

    CREATE TABLE IF NOT EXISTS searches (
      id             INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id     INTEGER NOT NULL,
      query          TEXT NOT NULL,
      tab            TEXT NOT NULL DEFAULT 'top',
      results_found  INTEGER DEFAULT 0,
      created_at     TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (session_id) REFERENCES research_sessions(id)
    );

    CREATE TABLE IF NOT EXISTS posts (
      id              INTEGER PRIMARY KEY AUTOINCREMENT,
      search_id       INTEGER NOT NULL,
      session_id      INTEGER NOT NULL,
      author_handle   TEXT,
      author_name     TEXT,
      post_text       TEXT,
      post_url        TEXT,
      likes           INTEGER DEFAULT 0,
      retweets        INTEGER DEFAULT 0,
      replies         INTEGER DEFAULT 0,
      views           INTEGER DEFAULT 0,
      has_image       INTEGER DEFAULT 0,
      has_video       INTEGER DEFAULT 0,
      has_link        INTEGER DEFAULT 0,
      is_promoted     INTEGER DEFAULT 0,
      engagement_rate REAL DEFAULT 0,
      created_at      TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (search_id) REFERENCES searches(id),
      FOREIGN KEY (session_id) REFERENCES research_sessions(id)
    );

    CREATE TABLE IF NOT EXISTS image_analyses (
      id              INTEGER PRIMARY KEY AUTOINCREMENT,
      post_id         INTEGER NOT NULL,
      screenshot_path TEXT,
      image_type      TEXT,
      description     TEXT,
      style_notes     TEXT,
      created_at      TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (post_id) REFERENCES posts(id)
    );

    CREATE TABLE IF NOT EXISTS pattern_analyses (
      id                INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id        INTEGER NOT NULL,
      category          TEXT NOT NULL,
      finding           TEXT NOT NULL,
      confidence        REAL DEFAULT 0,
      evidence_post_ids TEXT,
      created_at        TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (session_id) REFERENCES research_sessions(id)
    );
  `);

  return db;
}

export function createSession(db) {
  const info = db.prepare("INSERT INTO research_sessions DEFAULT VALUES").run();
  return info.lastInsertRowid;
}

export function finishSession(db, sessionId, status = "completed") {
  const stats = getSessionStats(db, sessionId);
  db.prepare(`
    UPDATE research_sessions
    SET finished_at = datetime('now'), status = ?, topics_searched = ?, posts_collected = ?
    WHERE id = ?
  `).run(status, stats.topics_searched, stats.posts_collected, sessionId);
}

export function insertSearch(db, sessionId, query, tab) {
  const info = db.prepare(
    "INSERT INTO searches (session_id, query, tab) VALUES (?, ?, ?)"
  ).run(sessionId, query, tab);
  return info.lastInsertRowid;
}

export function updateSearchResults(db, searchId, resultsFound) {
  db.prepare("UPDATE searches SET results_found = ? WHERE id = ?").run(resultsFound, searchId);
}

export function insertPost(db, searchId, sessionId, post) {
  const info = db.prepare(`
    INSERT INTO posts (search_id, session_id, author_handle, author_name, post_text, post_url,
      likes, retweets, replies, views, has_image, has_video, has_link, is_promoted, engagement_rate)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    searchId, sessionId,
    post.author_handle || null, post.author_name || null,
    post.post_text || null, post.post_url || null,
    post.likes || 0, post.retweets || 0, post.replies || 0, post.views || 0,
    post.has_image ? 1 : 0, post.has_video ? 1 : 0, post.has_link ? 1 : 0,
    post.is_promoted ? 1 : 0, post.engagement_rate || 0
  );
  return info.lastInsertRowid;
}

export function insertImageAnalysis(db, postId, screenshotPath, imageType, description, styleNotes) {
  const info = db.prepare(`
    INSERT INTO image_analyses (post_id, screenshot_path, image_type, description, style_notes)
    VALUES (?, ?, ?, ?, ?)
  `).run(postId, screenshotPath, imageType || null, description || null, styleNotes || null);
  return info.lastInsertRowid;
}

export function insertPatternAnalysis(db, sessionId, category, finding, confidence, evidencePostIds) {
  const ids = Array.isArray(evidencePostIds) ? JSON.stringify(evidencePostIds) : evidencePostIds || "[]";
  db.prepare(`
    INSERT INTO pattern_analyses (session_id, category, finding, confidence, evidence_post_ids)
    VALUES (?, ?, ?, ?, ?)
  `).run(sessionId, category, finding, confidence || 0, ids);
}

export function getTopPostsByEngagement(db, sessionId, limit = 50) {
  return db.prepare(`
    SELECT * FROM posts
    WHERE session_id = ? AND is_promoted = 0
    ORDER BY engagement_rate DESC
    LIMIT ?
  `).all(sessionId, limit);
}

export function getPostsWithImages(db, sessionId, limit = 20) {
  return db.prepare(`
    SELECT * FROM posts
    WHERE session_id = ? AND has_image = 1 AND is_promoted = 0
    ORDER BY engagement_rate DESC
    LIMIT ?
  `).all(sessionId, limit);
}

export function getImageAnalyses(db, sessionId) {
  return db.prepare(`
    SELECT ia.*, p.post_text, p.likes, p.engagement_rate
    FROM image_analyses ia
    JOIN posts p ON ia.post_id = p.id
    WHERE p.session_id = ?
    ORDER BY p.engagement_rate DESC
  `).all(sessionId);
}

export function getPatternAnalyses(db, sessionId) {
  return db.prepare(
    "SELECT * FROM pattern_analyses WHERE session_id = ? ORDER BY confidence DESC"
  ).all(sessionId);
}

export function getSessionStats(db, sessionId) {
  const topics = db.prepare(
    "SELECT COUNT(DISTINCT query) as cnt FROM searches WHERE session_id = ?"
  ).get(sessionId);
  const posts = db.prepare(
    "SELECT COUNT(*) as cnt FROM posts WHERE session_id = ?"
  ).get(sessionId);
  const images = db.prepare(
    "SELECT COUNT(*) as cnt FROM image_analyses ia JOIN posts p ON ia.post_id = p.id WHERE p.session_id = ?"
  ).get(sessionId);
  const patterns = db.prepare(
    "SELECT COUNT(*) as cnt FROM pattern_analyses WHERE session_id = ?"
  ).get(sessionId);

  return {
    topics_searched: topics.cnt,
    posts_collected: posts.cnt,
    images_analyzed: images.cnt,
    patterns_found: patterns.cnt,
  };
}

export function isDuplicatePost(db, sessionId, postText) {
  if (!postText || postText.length < 20) return false;
  const snippet = postText.substring(0, 100);
  const row = db.prepare(
    "SELECT id FROM posts WHERE session_id = ? AND post_text LIKE ? LIMIT 1"
  ).get(sessionId, `%${snippet}%`);
  return !!row;
}
