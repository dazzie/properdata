export async function notifySlack(message: string): Promise<void> {
  const url = process.env.SLACK_WEBHOOK_URL;
  if (!url) return;

  try {
    await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: message }),
    });
  } catch {
    // Slack notification is best-effort — never break the caller
  }
}

export async function notifyDraftReady(opts: {
  subject: string;
  wordCount: number;
  weekEnding: string;
  sections: string[];
}): Promise<void> {
  const lines = [
    `*Weekly pulse draft ready* (week ending ${opts.weekEnding})`,
    `Subject: ${opts.subject}`,
    `Word count: ${opts.wordCount}`,
    `Sections: ${opts.sections.join(', ')}`,
    'Review in Drizzle Studio or the events table.',
  ];
  await notifySlack(lines.join('\n'));
}

/**
 * Email the operator through Resend. Returns false when email is not configured;
 * throws when a configured send fails, so the caller can retry.
 */
export async function emailOperator(opts: { subject: string; text: string }): Promise<boolean> {
  const { RESEND_API_KEY, RESEND_FROM_ADDRESS, DIGEST_EMAIL_TO } = process.env;
  if (!RESEND_API_KEY || !RESEND_FROM_ADDRESS || !DIGEST_EMAIL_TO) return false;

  const response = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${RESEND_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ from: RESEND_FROM_ADDRESS, to: [DIGEST_EMAIL_TO], ...opts }),
  });
  if (!response.ok) throw new Error(`Resend returned ${response.status}`);
  return true;
}
