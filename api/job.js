// Vercel serverless function: the crew's "job complete" link.
// Same approach as approve.js: Firebase REST with the project's public web config,
// and it only ever touches the /jobs/{token} doc. Firestore rules restrict the rest.

const FIREBASE_PROJECT_ID = process.env.FIREBASE_PROJECT_ID;
const FIREBASE_API_KEY = process.env.FIREBASE_API_KEY;

const base = () =>
  `https://firestore.googleapis.com/v1/projects/${FIREBASE_PROJECT_ID}/databases/(default)/documents`;

const gv = (x) => (x ? (x.stringValue ?? x.integerValue ?? x.doubleValue ?? '') : '');
const usd = (n) => '$' + Number(n || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

// GET  /api/job?t=TOKEN              -> job details for the crew page (no price)
// POST /api/job  {t, action}         -> action 'complete'
export default async function handler(req, res) {
  if (!FIREBASE_PROJECT_ID || !FIREBASE_API_KEY) {
    return res.status(500).json({ error: 'Job links are not configured on the server.' });
  }

  const token = (req.query && req.query.t) || (req.body && req.body.t);
  if (!token || !/^[A-Za-z0-9_-]{16,80}$/.test(String(token))) {
    return res.status(400).json({ error: 'Invalid or missing job link code.' });
  }

  const docUrl = `${base()}/jobs/${encodeURIComponent(token)}?key=${FIREBASE_API_KEY}`;

  if (req.method === 'GET') {
    try {
      const r = await fetch(docUrl);
      if (!r.ok) return res.status(404).json({ error: 'This job link is not valid.' });
      const f = (await r.json()).fields || {};
      // deliberately leaves out the price and the customer's email: the crew page does not need them
      return res.status(200).json({
        customerName: gv(f.customerName),
        customerPhone: gv(f.customerPhone),
        property: gv(f.property),
        whenText: gv(f.whenText),
        hoursText: gv(f.hoursText),
        scopeText: gv(f.scopeText),
        status: gv(f.status) || 'scheduled',
        completedAt: gv(f.completedAt),
      });
    } catch (e) {
      return res.status(500).json({ error: 'Could not load the job.' });
    }
  }

  if (req.method === 'POST') {
    let body = req.body;
    if (typeof body === 'string') { try { body = JSON.parse(body); } catch (e) { body = {}; } }
    if (!body || body.action !== 'complete') {
      return res.status(400).json({ error: 'Invalid action.' });
    }
    try {
      const cur = await fetch(docUrl);
      if (!cur.ok) return res.status(404).json({ error: 'This job link is not valid.' });
      const curDoc = await cur.json();
      const f = curDoc.fields || {};
      const curStatus = gv(f.status) || 'scheduled';
      if (curStatus === 'completed') {
        return res.status(409).json({ error: 'This job was already marked complete.', status: curStatus });
      }
      if (curStatus !== 'scheduled') {
        return res.status(409).json({ error: 'This job is no longer on the schedule.', status: curStatus });
      }

      const completedAt = new Date().toISOString();
      const patchUrl = `${base()}/jobs/${encodeURIComponent(token)}?key=${FIREBASE_API_KEY}` +
        `&updateMask.fieldPaths=status&updateMask.fieldPaths=completedAt`;
      const pr = await fetch(patchUrl, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ fields: { status: { stringValue: 'completed' }, completedAt: { stringValue: completedAt } } }),
      });
      if (!pr.ok) {
        const err = await pr.json().catch(() => ({}));
        return res.status(500).json({ error: (err.error && err.error.message) || 'Could not mark the job complete.' });
      }

      // Tell the office to send the invoice. Best-effort: the crew's tap still counts if the email hiccups.
      let notified = false;
      try {
        const recipients = [];
        const ne = f.notifyEmails && f.notifyEmails.arrayValue && f.notifyEmails.arrayValue.values;
        if (Array.isArray(ne)) ne.forEach((v) => { if (v.stringValue) recipients.push(v.stringValue); });
        if (recipients.length && process.env.RESEND_API_KEY) {
          const name = gv(f.customerName) || 'Customer';
          const total = Number(gv(f.total) || 0);
          const when = new Date(completedAt).toLocaleString('en-US', { timeZone: 'America/Chicago', dateStyle: 'medium', timeStyle: 'short' });
          const text =
            'The crew marked this job complete. Time to send the invoice from Patriot (include the payment link).\n\n' +
            'Customer: ' + name + '\n' +
            (gv(f.customerEmail) ? 'Email: ' + gv(f.customerEmail) + '\n' : 'Email: (none on file)\n') +
            (gv(f.customerPhone) ? 'Phone: ' + gv(f.customerPhone) + '\n' : '') +
            (gv(f.property) ? 'Property: ' + gv(f.property) + '\n' : '') +
            (Number(gv(f.taxPct) || 0) > 0
              ? 'Subtotal: ' + usd(total) + '\n' +
                'Sales tax (' + Number(gv(f.taxPct)) + '%): ' + usd(gv(f.taxAmount)) + '\n' +
                'Invoice total: ' + usd(gv(f.totalWithTax)) + '\n\n'
              : 'Invoice amount: $' + Math.round(total).toLocaleString() + '\n\n') +
            (gv(f.scopeText) ? 'Work completed:\n' + gv(f.scopeText) + '\n\n' : '') +
            'Marked complete: ' + when + ' (Central)';
          const er = await fetch('https://api.resend.com/emails', {
            method: 'POST',
            headers: { 'Authorization': `Bearer ${process.env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ from: 'Tree Hombres <quotes@treehombres.com>', to: recipients, subject: 'Job complete - send invoice: ' + name, text }),
          });
          notified = er.ok;
        }
      } catch (e) { /* best-effort */ }

      return res.status(200).json({ ok: true, status: 'completed', notified });
    } catch (e) {
      return res.status(500).json({ error: 'Could not mark the job complete.' });
    }
  }

  return res.status(405).json({ error: 'Method not allowed' });
}
