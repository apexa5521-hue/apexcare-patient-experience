'use strict';

// Who is online: every signed-in request marks the user as seen (at most once a minute per user),
// and the page pings while it is open. Seen within the last 3 minutes = online.

const ONLINE_MS = 3 * 60 * 1000;
const TOUCH_MS = 60 * 1000;
const lastTouch = new Map();

function touch(req, _res, next) {
  const u = req.user;
  if (u && u.id && req.ctx && req.ctx.db) {
    const now = Date.now();
    if ((lastTouch.get(u.id) || 0) < now - TOUCH_MS) {
      lastTouch.set(u.id, now);
      // Best effort: presence never blocks or fails a request.
      Promise.resolve(req.ctx.db.from('app_users').update({ last_seen_at: new Date(now).toISOString() }).eq('id', u.id))
        .then(r => { if (r && r.error) lastTouch.delete(u.id); }, () => lastTouch.delete(u.id));
    }
  }
  next();
}

const isOnline = ts => !!ts && Date.now() - new Date(ts).getTime() < ONLINE_MS;

module.exports = { touch, isOnline, ONLINE_MS };
