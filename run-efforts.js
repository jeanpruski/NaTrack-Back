"use strict";

// Strava fournit le semi en mètres entiers. NaTrack utilise sa distance officielle.
const targets = new Map([[5000, 5000], [10000, 10000], [21097, 21097.5], [21098, 21097.5], [42195, 42195]]);

function extractRunEfforts(activity, distance) {
  const times = {};
  if (!Array.isArray(activity.best_efforts)) return null;
  for (const effort of activity.best_efforts) {
    const target = targets.get(effort?.distance);
    const seconds = effort?.elapsed_time;
    if (!target || distance < Math.floor(target) || !Number.isSafeInteger(seconds) || seconds <= 0) continue;
    if (activity.elapsed_time > 0 && seconds > activity.elapsed_time) continue;
    if (!times[target] || seconds < times[target]) times[target] = seconds;
  }
  return Object.keys(times).length ? JSON.stringify(times) : null;
}

module.exports = { extractRunEfforts };
