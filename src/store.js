import { DatabaseSync } from 'node:sqlite'
import { createHmac } from 'node:crypto'

const hour = 3600000
export function createStore(path, secret, maxRequests = 30, clock = Date.now, evaluation = false) {
  const db = new DatabaseSync(path)
  db.exec(
    'PRAGMA secure_delete=ON; PRAGMA busy_timeout=1000; CREATE TABLE IF NOT EXISTS activity (id INTEGER PRIMARY KEY, visitor TEXT, session TEXT, at INTEGER, question TEXT); CREATE INDEX IF NOT EXISTS recent ON activity(at); CREATE TABLE IF NOT EXISTS quota (id INTEGER PRIMARY KEY, used INTEGER); INSERT OR IGNORE INTO quota VALUES (1,0)',
  )
  if (
    !db
      .prepare('PRAGMA table_info(activity)')
      .all()
      .some((c) => c.name === 'focus')
  )
    db.exec('ALTER TABLE activity ADD COLUMN focus TEXT')
  const hash = (kind, id) =>
    createHmac('sha256', secret)
      .update(kind + id)
      .digest('hex')
  function expire() {
    const now = clock()
    db.prepare('DELETE FROM activity WHERE at <= ?').run(now - 24 * hour)
    db.prepare(
      'UPDATE activity SET question=NULL,session=NULL,focus=NULL WHERE at<=? AND session IS NOT NULL',
    ).run(now - 8 * hour)
  }
  expire()
  const timer = setInterval(() => {
    try {
      expire()
    } catch {
      console.warn('Session cleanup failed')
    }
  }, 60000)
  timer.unref()
  return {
    close: () => {
      clearInterval(timer)
      db.close()
    },
    ready: () => db.prepare('SELECT used FROM quota WHERE id=1').get()?.used < maxRequests,
    admit(ip, sessionId) {
      const now = clock()
      const visitor = hash('visitor:', ip)
      const session = sessionId ? hash('session:', sessionId) : null
      expire()
      const { day, minute } = db
        .prepare('SELECT COUNT(*) AS day, SUM(at>?) AS minute FROM activity WHERE visitor=?')
        .get(now - 60000, visitor)
      if (minute >= (evaluation ? maxRequests : 10) || day >= (evaluation ? maxRequests : 50))
        return null
      if (!db.prepare('UPDATE quota SET used=used+1 WHERE id=1 AND used<?').run(maxRequests).changes)
        return { exhausted: true }
      const id = db
        .prepare('INSERT INTO activity(visitor,session,at) VALUES(?,?,?)')
        .run(visitor, session, now).lastInsertRowid
      const turns = db
        .prepare(
          'SELECT question,focus FROM activity WHERE session=? AND question IS NOT NULL ORDER BY id DESC LIMIT 4',
        )
        .all(session)
      const references = JSON.parse(turns[0]?.focus ?? '[]')
      const history = turns.reverse().map((row) => row.question)
      return {
        history,
        references,
        remember(question, focus = []) {
          if (session)
            db.prepare('UPDATE activity SET question=?,focus=? WHERE id=?').run(
              question.slice(0, 600),
              focus.length ? JSON.stringify(focus) : null,
              id,
            )
        },
      }
    },
  }
}
