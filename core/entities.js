import { normalizeEmail, normalizePhone, stableId } from "./normalize.js";

export function buildEntity({type, value, source, sourceType = "current", context = "", confidence = 0.8, meta = {}}) {
  let normalized = value?.trim?.() || "";
  if (type === "email") normalized = normalizeEmail(value);
  if (type === "phone") normalized = normalizePhone(value);
  return {
    id: stableId(type, normalized, source),
    type,
    raw: value,
    normalized,
    source,
    sourceType,
    context: context.replace(/\s+/g, " ").trim().slice(0, 260),
    confidence,
    meta,
    firstSeen: meta.timestamp || null,
    lastSeen: meta.timestamp || null,
    observations: 1
  };
}

export function mergeEntities(items = []) {
  const map = new Map();
  for (const item of items) {
    if (!item?.normalized) continue;
    const key = `${item.type}|${item.normalized}`;
    const prev = map.get(key);
    const sources = [...new Set([item.source, ...(item.sources || [])].filter(Boolean))];
    if (!prev) {
      map.set(key, {...item, sources});
      continue;
    }
    prev.observations += item.observations || 1;
    prev.confidence = Math.max(prev.confidence, item.confidence || 0);
    prev.sources = [...new Set([...prev.sources, ...sources])];
    if (item.firstSeen && (!prev.firstSeen || item.firstSeen < prev.firstSeen)) prev.firstSeen = item.firstSeen;
    if (item.lastSeen && (!prev.lastSeen || item.lastSeen > prev.lastSeen)) prev.lastSeen = item.lastSeen;
    if (prev.sourceType !== item.sourceType) prev.sourceType = "persistent";
    if (!prev.context && item.context) prev.context = item.context;
  }
  return [...map.values()];
}
