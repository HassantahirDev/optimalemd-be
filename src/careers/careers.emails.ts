/**
 * Emails sent when someone applies: a notification to HR (with the CV attached)
 * and a receipt to the candidate. Everything the candidate typed is escaped
 * before it goes into the HTML.
 */

export const escapeHtml = (value: unknown): string =>
  String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

export interface ApplicationEmailData {
  applicationId: string;
  jobTitle: string;
  fullName: string;
  email: string;
  phone?: string | null;
  location?: string | null;
  linkedinUrl?: string | null;
  portfolioUrl?: string | null;
  healthcareExperience?: string | null;
  workSampleLinks: string[];
  screeningAnswers: { question: string; answer: string }[];
  expectedCompensation?: string | null;
  availability?: string | null;
  coverNote?: string | null;
  source?: string | null;
  fileNames: string[];
  adminUrl: string;
}

const row = (label: string, value?: string | null, href?: string) =>
  value
    ? `<tr><td style="padding:6px 12px 6px 0;color:#666;vertical-align:top;white-space:nowrap;">${escapeHtml(label)}</td><td style="padding:6px 0;color:#111;">${
        href
          ? `<a href="${escapeHtml(href)}" style="color:#d30b0b;">${escapeHtml(value)}</a>`
          : escapeHtml(value)
      }</td></tr>`
    : '';

const block = (title: string, body?: string | null) =>
  body
    ? `<h3 style="margin:24px 0 8px;font-size:15px;color:#111;">${escapeHtml(title)}</h3>
       <div style="background:#f6f6f6;border-radius:8px;padding:14px 16px;white-space:pre-wrap;line-height:1.55;color:#222;">${escapeHtml(body)}</div>`
    : '';

export function hrNotificationEmail(d: ApplicationEmailData) {
  const subject = `New application: ${d.jobTitle} – ${d.fullName}`;

  const links = d.workSampleLinks.length
    ? `<ul style="margin:0;padding-left:18px;">${d.workSampleLinks
        .map(
          (l) =>
            `<li><a href="${escapeHtml(l)}" style="color:#d30b0b;">${escapeHtml(l)}</a></li>`,
        )
        .join('')}</ul>`
    : '';

  const html = `
  <div style="font-family:Arial,Helvetica,sans-serif;max-width:640px;margin:0 auto;padding:24px;color:#111;">
    <p style="margin:0 0 4px;color:#d30b0b;font-size:12px;letter-spacing:1px;text-transform:uppercase;">New job application</p>
    <h2 style="margin:0 0 20px;font-size:22px;">${escapeHtml(d.fullName)} applied for ${escapeHtml(d.jobTitle)}</h2>

    <table style="border-collapse:collapse;font-size:14px;">
      ${row('Email', d.email, `mailto:${d.email}`)}
      ${row('Phone', d.phone)}
      ${row('Location', d.location)}
      ${row('LinkedIn', d.linkedinUrl, d.linkedinUrl ?? undefined)}
      ${row('Portfolio', d.portfolioUrl, d.portfolioUrl ?? undefined)}
      ${row('Fee / rate', d.expectedCompensation)}
      ${row('Timeline', d.availability)}
      ${row('Came from', d.source)}
    </table>

    ${block('Healthcare work', d.healthcareExperience)}
    ${links ? `<h3 style="margin:24px 0 8px;font-size:15px;">Work examples (links)</h3>${links}` : ''}
    ${d.screeningAnswers.map((a) => block(a.question, a.answer)).join('')}
    ${block('Cover note', d.coverNote)}

    ${
      d.fileNames.length
        ? `<h3 style="margin:24px 0 8px;font-size:15px;">Files</h3><p style="margin:0;color:#444;font-size:14px;">${d.fileNames
            .map(escapeHtml)
            .join(
              '<br/>',
            )}</p><p style="margin:6px 0 0;color:#888;font-size:12px;">The CV is attached. All files are in the admin dashboard.</p>`
        : ''
    }

    <p style="margin:28px 0 0;">
      <a href="${escapeHtml(d.adminUrl)}" style="display:inline-block;background:#d30b0b;color:#fff;text-decoration:none;padding:12px 20px;border-radius:8px;font-weight:bold;">Open in admin dashboard</a>
    </p>
    <p style="margin:20px 0 0;color:#888;font-size:12px;">Reply to this email to answer the candidate directly.</p>
  </div>`;

  const text = [
    `${d.fullName} applied for ${d.jobTitle}`,
    '',
    `Email: ${d.email}`,
    d.phone ? `Phone: ${d.phone}` : '',
    d.location ? `Location: ${d.location}` : '',
    d.linkedinUrl ? `LinkedIn: ${d.linkedinUrl}` : '',
    d.portfolioUrl ? `Portfolio: ${d.portfolioUrl}` : '',
    d.expectedCompensation ? `Fee / rate: ${d.expectedCompensation}` : '',
    d.availability ? `Timeline: ${d.availability}` : '',
    d.source ? `Came from: ${d.source}` : '',
    '',
    d.healthcareExperience
      ? `Healthcare work:\n${d.healthcareExperience}\n`
      : '',
    d.workSampleLinks.length
      ? `Work examples:\n${d.workSampleLinks.join('\n')}\n`
      : '',
    ...d.screeningAnswers.map((a) => `${a.question}\n${a.answer}\n`),
    d.coverNote ? `Cover note:\n${d.coverNote}\n` : '',
    d.fileNames.length ? `Files: ${d.fileNames.join(', ')}` : '',
    '',
    `Open in admin dashboard: ${d.adminUrl}`,
  ]
    .filter((line) => line !== '')
    .join('\n');

  return { subject, html, text };
}

export function applicantReceiptEmail(input: {
  firstName: string;
  jobTitle: string;
  hrEmail: string;
}) {
  const subject = `We received your application – ${input.jobTitle}`;
  const html = `
  <div style="font-family:Arial,Helvetica,sans-serif;max-width:600px;margin:0 auto;padding:24px;color:#111;line-height:1.6;">
    <h2 style="margin:0 0 16px;font-size:22px;">Thanks for applying, ${escapeHtml(input.firstName)}</h2>
    <p style="margin:0 0 16px;">We've received your application for <strong>${escapeHtml(input.jobTitle)}</strong> at FormaMD.</p>
    <h3 style="margin:24px 0 8px;font-size:16px;">What happens next</h3>
    <ol style="margin:0;padding-left:20px;">
      <li style="margin-bottom:6px;">Our team reviews every application, including your CV and work examples.</li>
      <li style="margin-bottom:6px;">If your experience is a match, we'll email you to set up an introductory call.</li>
      <li>If we decide to move forward, we'll agree the details with you before anything starts.</li>
    </ol>
    <p style="margin:24px 0 0;">Need to add something or update your application? Reply to this email or write to
      <a href="mailto:${escapeHtml(input.hrEmail)}" style="color:#d30b0b;">${escapeHtml(input.hrEmail)}</a>.</p>
    <p style="margin:24px 0 0;">FormaMD Hiring Team</p>
  </div>`;
  const text = [
    `Thanks for applying, ${input.firstName}`,
    '',
    `We've received your application for ${input.jobTitle} at FormaMD.`,
    '',
    'What happens next:',
    '1. Our team reviews every application, including your CV and work examples.',
    "2. If your experience is a match, we'll email you to set up an introductory call.",
    "3. If we decide to move forward, we'll agree the details with you before anything starts.",
    '',
    `Need to add something or update your application? Reply to this email or write to ${input.hrEmail}.`,
    '',
    'FormaMD Hiring Team',
  ].join('\n');
  return { subject, html, text };
}
