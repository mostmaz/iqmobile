// Dates, written one way across the app.
//
// Western digits and day/month/year, spelled out here rather than through
// Intl: 'ar-IQ' renders Eastern digits on some Android builds and Western on
// others, and an operator comparing two posts should not have to translate.

const two = (n: number) => String(n).padStart(2, '0');

/** 28/12/2026 */
export function dateOf(ts: number): string {
  const d = new Date(ts);
  return `${two(d.getDate())}/${two(d.getMonth() + 1)}/${d.getFullYear()}`;
}

/** 28/12/2026 14:05 */
export function dateTimeOf(ts: number): string {
  const d = new Date(ts);
  return `${dateOf(ts)} ${two(d.getHours())}:${two(d.getMinutes())}`;
}

function days(n: number): string {
  if (n === 1) return 'قبل يوم';
  if (n === 2) return 'قبل يومين';
  return n <= 10 ? `قبل ${n} أيام` : `قبل ${n} يوم`;
}

/** «قبل 3 أيام» up to a month back, then the date itself. */
export function timeAgo(ts: number): string {
  const m = Math.floor((Date.now() - ts) / 60000);
  if (m < 1) return 'الآن';
  if (m < 60) return `قبل ${m} د`;
  const h = Math.floor(m / 60);
  if (h < 24) return `قبل ${h} س`;
  const d = Math.floor(h / 24);
  return d < 30 ? days(d) : dateOf(ts);
}

/** «نُشر 28/12/2026 · قبل يومين» — the line every post carries. */
export function postedLine(ts?: number | null): string {
  if (!ts) return 'تاريخ النشر غير معروف';
  const ago = timeAgo(ts);
  const date = dateOf(ts);
  return ago === date ? `نُشر ${date}` : `نُشر ${date} · ${ago}`;
}
