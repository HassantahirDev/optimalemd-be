/**
 * Emails for the 15-minute intro call. Plain, inline-styled HTML that renders in
 * every mail client. The guest-facing emails never name the physician.
 */

const esc = (s: string | null | undefined) =>
  String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

/** "Friday, December 5 at 2:20 PM CST" in the given IANA zone. */
export function formatWhen(startsAt: Date, timeZone: string): string {
  const safeZone = (() => {
    try {
      new Intl.DateTimeFormat('en-US', { timeZone });
      return timeZone;
    } catch {
      return 'America/Chicago';
    }
  })();
  const date = new Intl.DateTimeFormat('en-US', {
    timeZone: safeZone,
    weekday: 'long',
    month: 'long',
    day: 'numeric',
  }).format(startsAt);
  const time = new Intl.DateTimeFormat('en-US', {
    timeZone: safeZone,
    hour: 'numeric',
    minute: '2-digit',
    timeZoneName: 'short',
  }).format(startsAt);
  return `${date} at ${time}`;
}

const shell = (title: string, body: string) => `<!DOCTYPE html>
<html><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"><title>${esc(title)}</title></head>
<body style="margin:0;padding:24px 12px;background:#f4f4f5;font-family:Arial,Helvetica,sans-serif;color:#18181b;">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0"><tr><td align="center">
    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:560px;background:#ffffff;border-radius:12px;overflow:hidden;">
      <tr><td style="background:#0b0b0b;padding:20px 28px;color:#ffffff;font-size:20px;font-weight:bold;letter-spacing:.3px;">FormaMD</td></tr>
      <tr><td style="padding:28px;">${body}</td></tr>
      <tr><td style="padding:16px 28px;background:#fafafa;color:#71717a;font-size:12px;line-height:1.5;">
        Questions? Reply to this email or write to <a href="mailto:support@formamd.com" style="color:#b91c1c;">support@formamd.com</a>.<br>
        If you think you are having a medical emergency, call 911.
      </td></tr>
    </table>
  </td></tr></table>
</body></html>`;

const button = (href: string, label: string) =>
  `<a href="${esc(href)}" style="display:inline-block;background:#dc2626;color:#ffffff;text-decoration:none;font-weight:bold;padding:13px 22px;border-radius:8px;font-size:15px;">${esc(label)}</a>`;

export function guestConfirmationEmail(p: {
  firstName: string;
  startsAt: Date;
  timeZone: string;
  meetLink: string | null;
  amount: string;
}) {
  const when = formatWhen(p.startsAt, p.timeZone);
  const subject = `Your FormaMD intro call is booked: ${when}`;
  const meet = p.meetLink
    ? `<p style="margin:24px 0 8px;">${button(p.meetLink, 'Join with Google Meet')}</p>
       <p style="margin:0 0 20px;color:#71717a;font-size:13px;word-break:break-all;">Or open: ${esc(p.meetLink)}</p>`
    : `<p style="margin:20px 0;color:#71717a;">Your video link will be emailed to you before the call.</p>`;
  const html = shell(
    subject,
    `<h1 style="margin:0 0 12px;font-size:22px;">You're booked, ${esc(p.firstName)}.</h1>
     <p style="margin:0 0 4px;color:#3f3f46;">Your 15-minute intro call with a FormaMD physician is confirmed for:</p>
     <p style="margin:8px 0 0;font-size:18px;font-weight:bold;">${esc(when)}</p>
     ${meet}
     <h2 style="margin:8px 0 8px;font-size:16px;">What to expect</h2>
     <ul style="margin:0 0 16px;padding-left:20px;color:#3f3f46;line-height:1.6;">
       <li>A relaxed, 15-minute video conversation about your goals and symptoms.</li>
       <li>Your physician will explain which FormaMD program, if any, fits you and what the next steps would be.</li>
       <li>No labs or forms needed beforehand. Intro calls are for guidance only; prescriptions are not issued on this call.</li>
     </ul>
     <h2 style="margin:0 0 8px;font-size:16px;">Before the call</h2>
     <ul style="margin:0 0 16px;padding-left:20px;color:#3f3f46;line-height:1.6;">
       <li>Join from a quiet, private place on a phone or computer with a camera.</li>
       <li>Have a list of any medications you take and recent lab results, if you have them.</li>
     </ul>
     <p style="margin:0;color:#3f3f46;">Need to reschedule? Reply to this email at least 24 hours before your call.</p>
     <p style="margin:16px 0 0;color:#71717a;font-size:13px;">Payment received: $${esc(p.amount)}.</p>`,
  );
  const text = [
    `You're booked, ${p.firstName}.`,
    `Your 15-minute intro call with a FormaMD physician: ${when}.`,
    p.meetLink ? `Join with Google Meet: ${p.meetLink}` : 'Your video link will be emailed to you before the call.',
    '',
    'Intro calls are for guidance only; prescriptions are not issued on this call.',
    'Need to reschedule? Reply to this email at least 24 hours before your call.',
    `Payment received: $${p.amount}.`,
  ].join('\n');
  return { subject, html, text };
}

export function doctorNotificationEmail(p: {
  patientName: string;
  email: string;
  phone: string | null;
  state: string | null;
  dateOfBirth: Date | null;
  reason: string | null;
  startsAt: Date;
  meetLink: string | null;
  dashboardUrl: string;
}) {
  const when = formatWhen(p.startsAt, 'America/Chicago');
  const subject = `New intro call: ${p.patientName}, ${when}`;
  const dob = p.dateOfBirth ? p.dateOfBirth.toISOString().slice(0, 10) : '—';
  const row = (k: string, v: string) =>
    `<tr><td style="padding:6px 12px 6px 0;color:#71717a;white-space:nowrap;vertical-align:top;">${k}</td><td style="padding:6px 0;">${v}</td></tr>`;
  const html = shell(
    subject,
    `<p style="margin:0 0 10px;"><span style="display:inline-block;background:#ede9fe;color:#5b21b6;font-weight:bold;font-size:12px;padding:4px 10px;border-radius:999px;">INTRO CALL · 15 MIN · $15</span></p>
     <h1 style="margin:0 0 16px;font-size:20px;">${esc(p.patientName)}</h1>
     <table role="presentation" cellspacing="0" cellpadding="0" style="font-size:14px;margin:0 0 16px;">
       ${row('When', esc(when))}
       ${row('Email', esc(p.email))}
       ${row('Phone', esc(p.phone || '—'))}
       ${row('State', esc(p.state || '—'))}
       ${row('Date of birth', esc(dob))}
       ${row('Wants to discuss', esc(p.reason || '—'))}
     </table>
     <p style="margin:0 0 16px;color:#3f3f46;">This is a guest without an account. If they're a good fit, use <b>Send sign-up invite</b> in Intro Calls; when they sign up with the same email, this call stays on their record.</p>
     <p style="margin:0;">${p.meetLink ? button(p.meetLink, 'Open Google Meet') + '&nbsp;&nbsp;' : ''}<a href="${esc(p.dashboardUrl)}" style="color:#b91c1c;">Open Intro Calls</a></p>`,
  );
  const text = [
    `New intro call (15 min, $15): ${p.patientName}`,
    `When: ${when}`,
    `Email: ${p.email}`,
    `Phone: ${p.phone || '-'}`,
    `State: ${p.state || '-'}`,
    `Date of birth: ${dob}`,
    `Wants to discuss: ${p.reason || '-'}`,
    p.meetLink ? `Meet: ${p.meetLink}` : '',
    `Intro Calls: ${p.dashboardUrl}`,
  ].join('\n');
  return { subject, html, text };
}

export function signupInviteEmail(p: { firstName: string; signupUrl: string }) {
  const subject = 'Your next step with FormaMD';
  const html = shell(
    subject,
    `<h1 style="margin:0 0 12px;font-size:22px;">Great speaking with you, ${esc(p.firstName)}.</h1>
     <p style="margin:0 0 12px;color:#3f3f46;">As discussed on your intro call, the next step is to create your FormaMD account. It takes a few minutes, and we'll use the same email so your intro call stays on your record.</p>
     <p style="margin:0 0 16px;color:#3f3f46;">Once you're signed up, we'll arrange your lab work and a full consultation with your physician to build your personalized plan.</p>
     <p style="margin:24px 0;">${button(p.signupUrl, 'Create my account')}</p>
     <p style="margin:0;color:#71717a;font-size:13px;">Not ready yet? No problem. This link stays valid, so come back whenever you are.</p>`,
  );
  const text = [
    `Great speaking with you, ${p.firstName}.`,
    'The next step is to create your FormaMD account (use this same email so your intro call stays on your record):',
    p.signupUrl,
  ].join('\n');
  return { subject, html, text };
}
