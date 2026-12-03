function pakistanDateKey(value) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Karachi' }).format(new Date(value));
}

/**
 * Defensive client-side date/weight filtering for the report. The API receives
 * the same filters, but this guard prevents an all-dates response from ever
 * leaking into a Today or Custom PDF if a stale query is returned.
 */
export function filterRecordsForExport(rows, filters = {}) {
  const { period = 'all', today = '', from = '', to = '', minGrams = '', maxGrams = '' } = filters;
  return (Array.isArray(rows) ? rows : []).filter((row) => {
    const day = pakistanDateKey(row.purchasedAt);
    if (period === 'today' && day !== today) return false;
    if (period === 'custom' && ((from && day < from) || (to && day > to))) return false;
    const grams = Number(row.grams) || 0;
    if (minGrams !== '' && grams < Number(minGrams)) return false;
    if (maxGrams !== '' && grams > Number(maxGrams)) return false;
    return true;
  });
}
