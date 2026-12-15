'use strict';

// The platform owner's page: the client's identity (name, platform name, policy number, weekend) and a
// look at how the platform is used. Separate from the client's own system-admin screens.

const express = require('express');
const { must, countOf, audit } = require('../db');
const { ROLE_LABELS, OWNER } = require('../access');
const { formatLocal } = require('../time');
const { isOnline } = require('../presence');
const { loadOrg, saveOrg } = require('../org');
const { OPEN_STATUSES } = require('../cases');

function ownerRoutes() {
  const r = express.Router();

  r.get('/overview', async (req, res) => {
    const { db, config } = req.ctx;
    const [org, users, experiences, cases, openCases, complaints] = await Promise.all([
      loadOrg(db, { ttlMs: 0 }),
      must(db.from('app_users').select('id,username,name,role,branch,active,last_login,last_seen_at')),
      countOf(db.from('experiences').select('id', { count: 'exact', head: true })),
      countOf(db.from('cases').select('id', { count: 'exact', head: true })),
      countOf(db.from('cases').select('id', { count: 'exact', head: true }).in('status', OPEN_STATUSES)),
      countOf(db.from('complaints').select('id', { count: 'exact', head: true }))
    ]);
    const active = users.filter(u => u.active);
    const byRole = Object.entries(active.reduce((m, u) => ({ ...m, [u.role]: (m[u.role] || 0) + 1 }), {}))
      .map(([role, n]) => ({ role, label: ROLE_LABELS[role] || role, n })).sort((a, b) => b.n - a.n);
    const admins = users.filter(u => u.role === 'admin' || u.role === OWNER).map(u => ({
      username: u.username, name: u.name, role: ROLE_LABELS[u.role], active: u.active,
      lastLogin: formatLocal(u.last_login, config.tz), lastSeen: formatLocal(u.last_seen_at, config.tz), online: isOnline(u.last_seen_at)
    }));
    res.json({
      ok: true, org,
      totals: { users: active.length, online: active.filter(u => isOnline(u.last_seen_at)).length, experiences, cases, openCases, complaints },
      byRole, admins
    });
  });

  r.put('/org', async (req, res) => {
    const org = await saveOrg(req.ctx.db, req.body);
    await audit(req.ctx.db, req.user.username, 'update_org', JSON.stringify(org).slice(0, 280));
    res.json({ ok: true, org });
  });

  return r;
}

module.exports = ownerRoutes;
