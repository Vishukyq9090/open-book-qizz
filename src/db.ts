import { Pool } from 'pg';
import { cleanEnv, DEFAULT_GIFT_TAGLINE, makeQuestionHash } from './config';

export const DATABASE_URL = cleanEnv(process.env.DATABASE_URL);
const DB_SSL_CA = cleanEnv(process.env.DB_SSL_CA);

export const logErr = (scope: string, err: unknown): void => {
  const msg = err instanceof Error ? err.message : String(err ?? 'Unknown error');
  console.error(`[${scope}]`, msg.substring(0, 220));
};

export const pool = new Pool({
  connectionString: DATABASE_URL,
  ssl: DB_SSL_CA ? { ca: DB_SSL_CA, rejectUnauthorized: true } : { rejectUnauthorized: false },
  max: 8,
  connectionTimeoutMillis: 15000,
  idleTimeoutMillis: 25000,
  keepAlive: true,
  keepAliveInitialDelayMillis: 10000,
  statement_timeout: 15000
});

pool.on('error', (err) => logErr('PG Pool', err));

export let dbStatusText = 'Connecting to PostgreSQL...';
export const setDbStatusText = (s: string) => { dbStatusText = s; };

const cfgCache = new Map<string, { val: string; ts: number }>();
let subjectStatsCache: { map: Record<string, number>; verifiedMap: Record<string, number>; total: number; verifiedTotal: number; ts: number } | null = null;

export const pruneCfgCache = () => {
  const now = Date.now();
  for (const [k, v] of cfgCache.entries()) {
    if (now - v.ts > 300000) cfgCache.delete(k);
  }
};

export const getCfg = async (k: string): Promise<string> => {
  const cached = cfgCache.get(k);
  if (cached && Date.now() - cached.ts < 90000) return cached.val;
  try {
    const res = await pool.query('SELECT value FROM bot_settings WHERE key=$1', [k]);
    const val = res.rows[0]?.value || '';
    cfgCache.set(k, { val, ts: Date.now() });
    return val;
  } catch (err) {
    logErr('getCfg', err);
    return '';
  }
};

export const setCfg = async (k: string, v: string): Promise<void> => {
  cfgCache.set(k, { val: v, ts: Date.now() });
  try {
    await pool.query(
      'INSERT INTO bot_settings(key,value) VALUES($1,$2) ON CONFLICT(key) DO UPDATE SET value=$2',
      [k, v]
    );
  } catch (err) {
    logErr('setCfg', err);
  }
};

export const logEvent = (
  eventType: string,
  opts: { chatId?: number; userId?: number; subject?: string; meta?: Record<string, any> } = {}
): void => {
  pool
    .query(
      'INSERT INTO analytics_events(event_type, chat_id, user_id, subject, meta) VALUES($1,$2,$3,$4,$5)',
      [eventType, opts.chatId ?? null, opts.userId ?? null, opts.subject ?? null, JSON.stringify(opts.meta || {})]
    )
    .catch((err) => logErr('logEvent', err));
};

export interface UserState {
  action: string;
  targetId?: number;
  meta?: string;
}

export const getUserState = async (userId: number): Promise<UserState | null> => {
  try {
    const r = await pool.query(
      "SELECT action, target_id, meta FROM user_states WHERE user_id=$1 AND updated_at > NOW() - INTERVAL '30 minutes'",
      [userId]
    );
    if (r.rows.length === 0) return null;
    return {
      action: String(r.rows[0].action),
      targetId: r.rows[0].target_id !== null ? Number(r.rows[0].target_id) : undefined,
      meta: r.rows[0].meta !== null ? String(r.rows[0].meta) : undefined
    };
  } catch (err) {
    logErr('getUserState', err);
    return null;
  }
};

export const setUserState = async (userId: number, st: UserState): Promise<void> => {
  try {
    await pool.query(
      `INSERT INTO user_states(user_id, action, target_id, meta, updated_at)
       VALUES($1,$2,$3,$4,NOW())
       ON CONFLICT (user_id) DO UPDATE SET action=$2, target_id=$3, meta=$4, updated_at=NOW()`,
      [userId, st.action, st.targetId ?? null, st.meta ?? null]
    );
  } catch (err) {
    logErr('setUserState', err);
  }
};

export const clearUserState = async (userId: number): Promise<void> => {
  await pool.query('DELETE FROM user_states WHERE user_id=$1', [userId]).catch((err) => logErr('clearUserState', err));
};

export interface StoredLobby {
  chatId: number;
  subject: string;
  readyUsers: Record<string, string>;
}

export const getLobby = async (chatId: number): Promise<StoredLobby | null> => {
  try {
    const r = await pool.query(
      "SELECT chat_id, subject, ready_users FROM quiz_lobbies WHERE chat_id=$1 AND updated_at > NOW() - INTERVAL '30 minutes'",
      [chatId]
    );
    if (r.rows.length === 0) return null;
    return {
      chatId: Number(r.rows[0].chat_id),
      subject: String(r.rows[0].subject),
      readyUsers: (r.rows[0].ready_users || {}) as Record<string, string>
    };
  } catch (err) {
    logErr('getLobby', err);
    return null;
  }
};

export const saveLobby = async (lobby: StoredLobby): Promise<void> => {
  await pool
    .query(
      `INSERT INTO quiz_lobbies(chat_id, subject, ready_users, updated_at)
       VALUES($1,$2,$3::jsonb,NOW())
       ON CONFLICT (chat_id) DO UPDATE SET subject=$2, ready_users=$3::jsonb, updated_at=NOW()`,
      [lobby.chatId, lobby.subject, JSON.stringify(lobby.readyUsers)]
    )
    .catch((err) => logErr('saveLobby', err));
};

export const deleteLobby = async (chatId: number): Promise<void> => {
  await pool.query('DELETE FROM quiz_lobbies WHERE chat_id=$1', [chatId]).catch((err) => logErr('deleteLobby', err));
};

export const syncQuestionsSequence = async (): Promise<void> => {
  try {
    const seqRes = await pool.query("SELECT pg_get_serial_sequence('questions', 'id') AS seq");
    const seqName = seqRes.rows[0]?.seq;
    if (seqName) {
      await pool.query(`SELECT setval($1, COALESCE((SELECT MAX(id) FROM questions), 1), true)`, [seqName]);
    }
  } catch (err) {
    logErr('syncQuestionsSequence', err);
  }
};

export const getSubjectStats = async (forceRefresh: boolean = false) => {
  if (!forceRefresh && subjectStatsCache && Date.now() - subjectStatsCache.ts < 180000) {
    return subjectStatsCache;
  }
  try {
    const res = await pool.query(
      `SELECT subject,
              COUNT(*)::int AS c,
              COUNT(*) FILTER (WHERE status = 'verified')::int AS vc
       FROM questions
       WHERE status IN ('approved', 'verified')
       GROUP BY subject`
    );
    const map: Record<string, number> = {};
    const verifiedMap: Record<string, number> = {};
    let total = 0;
    let verifiedTotal = 0;
    for (const r of res.rows) {
      const sub = String(r.subject || '');
      const cnt = Number(r.c || 0);
      const vcnt = Number(r.vc || 0);
      map[sub] = (map[sub] || 0) + cnt;
      verifiedMap[sub] = (verifiedMap[sub] || 0) + vcnt;
      total += cnt;
      verifiedTotal += vcnt;
    }
    subjectStatsCache = { map, verifiedMap, total, verifiedTotal, ts: Date.now() };
  } catch (err) {
    logErr('getSubjectStats', err);
    if (!subjectStatsCache) {
      subjectStatsCache = { map: {}, verifiedMap: {}, total: 0, verifiedTotal: 0, ts: 0 };
    }
  }
  return subjectStatsCache;
};

export const bumpSubjectStatCache = (subject: string, delta: number, isVerified: boolean): void => {
  if (!subjectStatsCache || delta <= 0) return;
  subjectStatsCache.map[subject] = (subjectStatsCache.map[subject] || 0) + delta;
  subjectStatsCache.total += delta;
  if (isVerified) {
    subjectStatsCache.verifiedMap[subject] = (subjectStatsCache.verifiedMap[subject] || 0) + delta;
    subjectStatsCache.verifiedTotal += delta;
  }
};

export const promoteStatToVerified = (subject: string, wasInActiveBank: boolean): void => {
  if (!subjectStatsCache) return;
  if (!wasInActiveBank) {
    subjectStatsCache.map[subject] = (subjectStatsCache.map[subject] || 0) + 1;
    subjectStatsCache.total += 1;
  }
  subjectStatsCache.verifiedMap[subject] = (subjectStatsCache.verifiedMap[subject] || 0) + 1;
  subjectStatsCache.verifiedTotal += 1;
};

export const initDB = async (): Promise<boolean> => {
  try {
    await pool.query('SELECT 1');
    const queries = [
      `CREATE TABLE IF NOT EXISTS users (
        telegram_id BIGINT PRIMARY KEY, username TEXT, first_name TEXT,
        is_banned BOOLEAN DEFAULT FALSE, target_exam TEXT DEFAULT 'UPSC / UPPSC',
        preferred_subjects TEXT[] DEFAULT ARRAY['HISTORY','POLITY','GEOGRAPHY','CURRENT AFFAIRS'],
        alerts_enabled BOOLEAN DEFAULT TRUE, referred_by BIGINT DEFAULT NULL,
        ref_credited BOOLEAN DEFAULT FALSE, wallet_balance INT DEFAULT 0,
        referral_count INT DEFAULT 0, free_pdf_used BOOLEAN DEFAULT FALSE,
        last_cleared_at TEXT DEFAULT NULL, quiz_answers_count INT NOT NULL DEFAULT 0,
        joined_at TIMESTAMP DEFAULT NOW()
      )`,
      'ALTER TABLE users ADD COLUMN IF NOT EXISTS quiz_answers_count INT NOT NULL DEFAULT 0',
      `CREATE TABLE IF NOT EXISTS channels (
        chat_id BIGINT PRIMARY KEY, title TEXT, chat_type TEXT DEFAULT 'supergroup',
        owner_id BIGINT, is_active BOOLEAN DEFAULT TRUE, approval_status TEXT DEFAULT 'APPROVED',
        custom_caption TEXT DEFAULT NULL, trial_ends_at TIMESTAMP DEFAULT (NOW() + INTERVAL '30 days'),
        sub_ends_at TIMESTAMP DEFAULT NULL, checkpoints JSONB DEFAULT '{}'::jsonb,
        exam_pref TEXT DEFAULT 'All Exams', selected_subjects TEXT[],
        difficulty_mode TEXT DEFAULT 'Progressive', language_pref TEXT DEFAULT 'ALL',
        timer_sec INT DEFAULT 0, neg_marking NUMERIC(4,2) DEFAULT 0.25
      )`,
      "ALTER TABLE channels ADD COLUMN IF NOT EXISTS language_pref TEXT DEFAULT 'ALL'",
      'ALTER TABLE channels ADD COLUMN IF NOT EXISTS timer_sec INT DEFAULT 0',
      'ALTER TABLE channels ADD COLUMN IF NOT EXISTS neg_marking NUMERIC(4,2) DEFAULT 0.25',
      'ALTER TABLE questions ADD COLUMN IF NOT EXISTS source_name TEXT',
      'ALTER TABLE questions ADD COLUMN IF NOT EXISTS source_year INT',
      'ALTER TABLE questions ADD COLUMN IF NOT EXISTS pyq_verified BOOLEAN NOT NULL DEFAULT FALSE',
      'ALTER TABLE questions ADD COLUMN IF NOT EXISTS rand_key DOUBLE PRECISION NOT NULL DEFAULT random()',
      'ALTER TABLE questions ADD COLUMN IF NOT EXISTS verified_by TEXT',
      'ALTER TABLE questions ADD COLUMN IF NOT EXISTS verified_at TIMESTAMPTZ',
      'ALTER TABLE questions ADD COLUMN IF NOT EXISTS review_note TEXT',
      'ALTER TABLE questions ADD COLUMN IF NOT EXISTS verify_confidence SMALLINT',
      'ALTER TABLE questions ADD COLUMN IF NOT EXISTS repair_attempts SMALLINT NOT NULL DEFAULT 0',
      'ALTER TABLE questions ADD COLUMN IF NOT EXISTS next_repair_at TIMESTAMPTZ',
      'ALTER TABLE questions ADD COLUMN IF NOT EXISTS evidence_url TEXT',
      'ALTER TABLE questions ADD COLUMN IF NOT EXISTS repaired_at TIMESTAMPTZ',
      'ALTER TABLE questions ADD COLUMN IF NOT EXISTS repaired_from_note TEXT',
      "CREATE UNIQUE INDEX IF NOT EXISTS idx_questions_q_hash ON questions(q_hash) WHERE q_hash IS NOT NULL",
      "CREATE INDEX IF NOT EXISTS idx_questions_verified_pick ON questions(subject, difficulty, is_pyq, rand_key) WHERE status = 'verified'",
      "CREATE INDEX IF NOT EXISTS idx_questions_verified_sub_rand ON questions(subject, rand_key) WHERE status = 'verified'",
      "CREATE INDEX IF NOT EXISTS idx_questions_verified_global_rand ON questions(rand_key) WHERE status = 'verified'",
      "CREATE INDEX IF NOT EXISTS idx_questions_needs_repair ON questions(next_repair_at NULLS FIRST, id ASC) WHERE status = 'needs_review' AND repair_attempts < 3",
      "CREATE INDEX IF NOT EXISTS idx_questions_pending_review ON questions(id ASC) WHERE status = 'pending_review'",
      "CREATE INDEX IF NOT EXISTS idx_questions_approved_id ON questions(id ASC) WHERE status = 'approved'",
      'CREATE INDEX IF NOT EXISTS idx_questions_status_sub ON questions(status, subject)',
      'CREATE UNIQUE INDEX IF NOT EXISTS idx_asked_history_chat_qid ON asked_history(chat_id, question_id)',
      'CREATE INDEX IF NOT EXISTS idx_asked_history_asked_at ON asked_history(asked_at)',
      'CREATE INDEX IF NOT EXISTS idx_poll_tracking_created ON poll_tracking(created_at)',
      'ALTER TABLE user_mistakes ADD COLUMN IF NOT EXISTS review_stage SMALLINT NOT NULL DEFAULT 0',
      'ALTER TABLE user_mistakes ADD COLUMN IF NOT EXISTS next_review_at TIMESTAMPTZ NOT NULL DEFAULT NOW()',
      `CREATE TABLE IF NOT EXISTS question_reports (
        id BIGSERIAL PRIMARY KEY, question_id INT NOT NULL REFERENCES questions(id) ON DELETE CASCADE,
        reporter_telegram_id BIGINT, reason TEXT, status TEXT NOT NULL DEFAULT 'open',
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )`,
      `CREATE TABLE IF NOT EXISTS payout_requests (
        id BIGSERIAL PRIMARY KEY, user_id BIGINT NOT NULL, first_name TEXT,
        amount INT NOT NULL, upi_details TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','paid','rejected')),
        admin_note TEXT, requested_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), resolved_at TIMESTAMPTZ
      )`,
      `CREATE TABLE IF NOT EXISTS analytics_events (
        id BIGSERIAL PRIMARY KEY, event_type TEXT NOT NULL, chat_id BIGINT,
        user_id BIGINT, subject TEXT, meta JSONB DEFAULT '{}'::jsonb,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )`,
      `CREATE TABLE IF NOT EXISTS user_states (
        user_id BIGINT PRIMARY KEY, action TEXT NOT NULL, target_id BIGINT,
        meta TEXT, updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )`,
      `CREATE TABLE IF NOT EXISTS quiz_lobbies (
        chat_id BIGINT PRIMARY KEY, subject TEXT NOT NULL,
        ready_users JSONB NOT NULL DEFAULT '{}'::jsonb, updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )`,
      "INSERT INTO syllabus_progress (subject, topic_index, cycles_completed) VALUES ('BIOLOGY', 0, 0) ON CONFLICT (subject) DO NOTHING",
      `INSERT INTO bot_settings (key, value) VALUES
        ('fsub_enabled', 'false'), ('min_participants_enabled', 'true'),
        ('service_clean_enabled', 'true'), ('factory_on', 'false'),
        ('verifier_on', 'true'), ('auto_repair_on', 'true'), ('verifier_web_search', 'true'),
        ('gift_tagline', '${DEFAULT_GIFT_TAGLINE.replace(/'/g, "''")}'),
        ('seo_tags', '#UPSC #UPPSC #SSC #RailwayExams #LiveQuiz #TestSeries #DailyGK #ProfessorBot')
       ON CONFLICT (key) DO NOTHING`
    ];

    for (const q of queries) {
      await pool.query(q).catch((err) => {
        if (!String(err?.message || '').includes('already exists')) logErr('initDB', err);
      });
    }

    await syncQuestionsSequence();
    await getSubjectStats(true);
    dbStatusText = 'PostgreSQL Connected & Active';
    console.log('[DB] Professor V12 Self-Healing AI DB Ready!');
    return true;
  } catch (err) {
    dbStatusText = 'DB Connection Error';
    logErr('initDB Fatal', err);
    return false;
  }
};

export const runDatabaseAutoCleaner = async (): Promise<void> => {
  try {
    await Promise.allSettled([
      pool.query("DELETE FROM poll_tracking WHERE created_at < NOW() - INTERVAL '2 hours'"),
      pool.query("DELETE FROM asked_history WHERE asked_at < NOW() - INTERVAL '15 days'"),
      pool.query("DELETE FROM user_mistakes WHERE wrong_at < NOW() - INTERVAL '45 days'"),
      pool.query("DELETE FROM user_states WHERE updated_at < NOW() - INTERVAL '1 hour'"),
      pool.query("DELETE FROM quiz_lobbies WHERE updated_at < NOW() - INTERVAL '1 hour'"),
      pool.query("DELETE FROM analytics_events WHERE created_at < NOW() - INTERVAL '90 days'")
    ]);

    const missing = await pool
      .query('SELECT id, question_text FROM questions WHERE q_hash IS NULL LIMIT 200')
      .catch(() => ({ rows: [] }));
    for (const row of missing.rows) {
      const h = makeQuestionHash(row.question_text);
      await pool.query('UPDATE questions SET q_hash = $1 WHERE id = $2', [h, row.id]).catch((err) => logErr('hashBackfill', err));
    }
    await getSubjectStats(true);
  } catch (err) {
    logErr('autoCleaner', err);
  }
};
