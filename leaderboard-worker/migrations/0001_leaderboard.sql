-- StudyGarage Daily Challenge leaderboard on Cloudflare D1 (SQLite).
-- Only a random device id made by the app and a nickname the student typed. No name, phone or email.

-- One row per device per challenge day: the first score sent on that day's own date. joined = 1 once that
-- score has been added to the weekly board (only with a nickname). Replays never change a row.
CREATE TABLE IF NOT EXISTS plays (
  board TEXT NOT NULL,
  cls TEXT NOT NULL,
  day TEXT NOT NULL,
  device_id TEXT NOT NULL,
  points INTEGER NOT NULL,
  joined INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (board, cls, day, device_id)
) WITHOUT ROWID;

-- Weekly totals of the devices on the board (ISO week, Monday start).
CREATE TABLE IF NOT EXISTS weekly (
  board TEXT NOT NULL,
  cls TEXT NOT NULL,
  week TEXT NOT NULL,
  device_id TEXT NOT NULL,
  nickname TEXT NOT NULL,
  points INTEGER NOT NULL,
  PRIMARY KEY (board, cls, week, device_id)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS weekly_top ON weekly (board, cls, week, points DESC);

-- How many devices have each weekly total, so a rank is 1 + the devices above it without reading every row.
CREATE TABLE IF NOT EXISTS hist (
  board TEXT NOT NULL,
  cls TEXT NOT NULL,
  week TEXT NOT NULL,
  points INTEGER NOT NULL,
  n INTEGER NOT NULL,
  PRIMARY KEY (board, cls, week, points)
) WITHOUT ROWID;

-- Devices that finished each day's challenge ("X students played today").
CREATE TABLE IF NOT EXISTS daily (
  board TEXT NOT NULL,
  cls TEXT NOT NULL,
  day TEXT NOT NULL,
  played INTEGER NOT NULL,
  PRIMARY KEY (board, cls, day)
) WITHOUT ROWID;

-- Question count of each day's set, read from QuizData on GitHub. 0 = not a challenge day.
CREATE TABLE IF NOT EXISTS qcount (
  board TEXT NOT NULL,
  cls TEXT NOT NULL,
  day TEXT NOT NULL,
  count INTEGER NOT NULL,
  checked_at INTEGER NOT NULL,
  PRIMARY KEY (board, cls, day)
) WITHOUT ROWID;

-- The public board of each class, rebuilt at most every 2 minutes, so most reads touch one row.
CREATE TABLE IF NOT EXISTS snapshot (
  board TEXT NOT NULL,
  cls TEXT NOT NULL,
  body TEXT NOT NULL,
  made_at INTEGER NOT NULL,
  PRIMARY KEY (board, cls)
) WITHOUT ROWID;
