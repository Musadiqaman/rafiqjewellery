/**
 * Checks a recurring local-clock pause window. Supports windows that cross midnight.
 * The caller supplies the clock value already formatted in the required timezone.
 */
export function isWithinDailyWindow(currentTime, startTime, endTime) {
  if (!startTime || !endTime) return false;
  return startTime < endTime
    ? currentTime >= startTime && currentTime < endTime
    : currentTime >= startTime || currentTime < endTime;
}
