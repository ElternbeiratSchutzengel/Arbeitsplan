/**
 * Admin-Bereich
 * =============
 * Erstvergabe, Login, Sitzung, Veranstaltung, Stände, Schichten, Gruppen,
 * Bedarfsmatrix, Datenprüfung, Export, Passwortwechsel und Resets.
 *
 * Wichtig: Der Admin-Schutz ist ausschließlich ein UI-Schutz. Salt und Hash
 * liegen öffentlich lesbar in der Realtime Database. Es gibt keine
 * serverseitige Authentifizierung und keine Rate-Limits.
 */

import {
  backendMode,
  initError,
  db,
  ref,
  onValue,
  get,
  set,
  update,
  remove,
  push
} from "./firebase.js";

import {
  COLORS,
  ICON_LABELS,
  ICON_NAMES,
  formatEventDate,
  formatDateTime,
  formatTimeRange,
  groupForStand,
  sortByOrder,
  applyTone,
  icon,
  uiIcon,
  qs,
  qsa,
  createEl,
  clearElement,
  setFieldError,
  isAdminSessionValid,
  readAdminSession,
  startAdminSession,
  touchAdminSession,
  clearAdminSession,
  showToast,
  confirmAction,
  initConfirmDialog,
  setButtonBusy,
  scrollIntoViewSoft
} from "./ui.js";

import {
  normalizeWhitespace,
  validateText,
  validateEventDate,
  validateShiftTimes,
  isValidTime,
  shiftsOverlap,
  validatePasswordPair,
  validateDemand,
  hasValidAdminCredentials,
  isUniqueName
} from "./validation.js";

/* --------------------------------------------------------------------------
   Konstanten und Zustand
   -------------------------------------------------------------------------- */

const SECTIONS = new Set([
  "uebersicht",
  "veranstaltung",
  "staende",
  "schichten",
  "gruppen",
  "bedarf",
  "protokoll",
  "export",
  "sicherung",
  "passwort",
  "zuruecksetzen"
]);

const COLOR_KEYS = Object.keys(COLORS);
const DATA_PATHS = ["groups", "shifts", "stands", "demand", "assignments"];
const CONFIG_FILE_FORMAT = "helferplan-config";
const CONFIG_FILE_VERSION = 1;
const MAX_CONFIG_FILE_BYTES = 5 * 1024 * 1024;
const LOG_PAGE_SIZE = 50;
const UNSAFE_DATABASE_KEY = /[.#$\[\]\/\u0000-\u001F\u007F]/;
const RESERVED_DATABASE_KEYS = new Set(["__proto__", "prototype", "constructor"]);

const LOG_ACTION_META = {
  create: { label: "Angelegt", tone: "emerald", icon: "plus", past: "angelegt" },
  update: { label: "Geändert", tone: "sky", icon: "pencil", past: "geändert" },
  delete: { label: "Gelöscht", tone: "rose", icon: "trash", past: "gelöscht" },
  reset: { label: "Zurückgesetzt", tone: "amber", icon: "refresh", past: "zurückgesetzt" }
};

const LOG_ENTITY_META = {
  assignment: { label: "Helfer-Eintrag", plural: "Helfer-Einträge" },
  stand: { label: "Stand", plural: "Stände" },
  shift: { label: "Schicht", plural: "Schichten" },
  group: { label: "Gruppe", plural: "Gruppen" },
  demand: { label: "Bedarf", plural: "Bedarf" },
  config: { label: "Konfiguration", plural: "Konfiguration" }
};

const LOG_ACTOR_META = {
  admin: { label: "Admin", tone: "indigo" },
  helper: { label: "Helfer", tone: "slate" }
};

const LOG_SOURCE_LABELS = {
  ui: "Oberfläche",
  import: "Import",
  system: "System"
};

const LOG_CONFIG_EVENTS = {
  event: "Veranstaltungsdaten",
  adminHash: "Admin-Passwort",
  assignments: "Helfer-Einträge",
  configuration: "Konfiguration",
  integrity_check: "Datenbereinigung",
  import_configuration: "Konfigurationsimport"
};

const LOG_FIELD_DEFINITIONS = {
  stand: [
    ["name", "Name"],
    ["icon", "Icon"],
    ["color", "Farbe"],
    ["groupId", "Gruppe"],
    ["order", "Reihenfolge"]
  ],
  shift: [
    ["name", "Name"],
    ["start", "Startzeit"],
    ["end", "Endzeit"],
    ["order", "Reihenfolge"]
  ],
  group: [
    ["name", "Name"],
    ["color", "Farbe"],
    ["order", "Reihenfolge"]
  ],
  assignment: [["name", "Name"]],
  demand: [["demand", "Bedarf"]],
  event: [
    ["clubName", "Vereinsname"],
    ["eventName", "Veranstaltungsname"],
    ["eventDate", "Datum"],
    ["eventLocation", "Ort"],
    ["tagline", "Tagline"]
  ],
  import_configuration: [
    ["stands", "Stände"],
    ["shifts", "Schichten"],
    ["groups", "Gruppen"]
  ],
  integrity_check: [
    ["assignments", "Bereinigte Helfer-Einträge"],
    ["demand", "Bereinigte Bedarfseinträge"],
    ["groupRefs", "Bereinigte Gruppenverweise"]
  ]
};

const logTimeFormatter = new Intl.DateTimeFormat("de-DE", {
  hour: "2-digit",
  minute: "2-digit",
  timeZone: "Europe/Berlin"
});

const logDayFormatter = new Intl.DateTimeFormat("de-DE", {
  weekday: "long",
  day: "numeric",
  month: "long",
  year: "numeric",
  timeZone: "Europe/Berlin"
});

const logDateKeyFormatter = new Intl.DateTimeFormat("sv-SE", {
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  timeZone: "Europe/Berlin"
});

const logDetailFormatter = new Intl.DateTimeFormat("de-DE", {
  dateStyle: "medium",
  timeStyle: "short",
  timeZone: "Europe/Berlin"
});

const state = {
  config: {},
  configLoaded: false,
  inAdmin: false,
  authMode: null,
  authExpired: false,
  groups: {},
  shifts: {},
  stands: {},
  demand: {},
  assignments: {},
  audit_log: {},
  logsLoaded: false,
  logsError: "",
  logFilters: {
    search: "",
    action: "",
    entity: "",
    actor: "",
    shiftId: "",
    standId: "",
    dateFrom: "",
    dateTo: ""
  },
  logVisibleCount: LOG_PAGE_SIZE,
  logPreparedCache: null,
  logSearchTimer: null,
  loaded: new Set(),
  dataUnsubs: new Map(),
  configUnsub: null,
  renderScheduled: false,
  section: "uebersicht",
  eventDirty: false,
  eventBaseline: null,
  demandDraft: {},
  demandEdited: {},
  demandDirty: false,
  demandShowErrors: false,
  editingStand: null,
  editingShift: null,
  editingGroup: null,
  writeWarning: "",
  lastSessionTouch: 0,
  sessionTimer: null,
  listenerAbort: new AbortController(),
  configImportDraft: null,
  configImportFileName: "",
  configImportBusy: false,
  configImportLoadToken: 0
};

const $ = (id) => document.getElementById(id);

function setHidden(element, hidden) {
  if (element) element.hidden = Boolean(hidden);
}

function isObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

// Die RTDB liefert dicht belegte Slot-Schlüssel (0, 1, 2 …) als Array zurück.
function isSlotCollection(value) {
  return Boolean(value) && typeof value === "object";
}

function numberOr(value, fallback = 0) {
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
}

function dataReady() {
  return state.configLoaded && DATA_PATHS.every((path) => state.loaded.has(path));
}

function isFilledAssignmentRecord(record) {
  return isObject(record) && typeof record.name === "string" && record.name.trim().length > 0;
}

function totalAssignmentCount() {
  let total = 0;
  for (const stands of Object.values(state.assignments ?? {})) {
    if (!isObject(stands)) continue;
    for (const slots of Object.values(stands)) {
      if (!isSlotCollection(slots)) continue;
      for (const record of Object.values(slots)) {
        if (isFilledAssignmentRecord(record)) total += 1;
      }
    }
  }
  return total;
}

/* --------------------------------------------------------------------------
   Kryptografie
   -------------------------------------------------------------------------- */

function bytesToHex(bytes) {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function randomSalt() {
  if (!globalThis.crypto?.getRandomValues) {
    throw new Error("Der Browser stellt keine sichere Zufallsquelle bereit.");
  }
  const bytes = new Uint8Array(16);
  globalThis.crypto.getRandomValues(bytes);
  return bytesToHex(bytes);
}

async function sha256Hex(text) {
  if (!globalThis.crypto?.subtle) {
    throw new Error(
      "Die sichere Passwortprüfung benötigt HTTPS oder localhost. Bitte öffnen Sie die Seite über eine sichere Verbindung."
    );
  }
  const data = new TextEncoder().encode(text);
  const digest = await globalThis.crypto.subtle.digest("SHA-256", data);
  return bytesToHex(new Uint8Array(digest));
}

async function hashPassword(salt, password) {
  return sha256Hex(`${salt}${password}`);
}

function equalHex(first, second) {
  const a = String(first ?? "").toLowerCase();
  const b = String(second ?? "").toLowerCase();
  if (a.length !== b.length) return false;
  let result = 0;
  for (let index = 0; index < a.length; index += 1) {
    result |= a.charCodeAt(index) ^ b.charCodeAt(index);
  }
  return result === 0;
}

/* --------------------------------------------------------------------------
   Datenhelfer
   -------------------------------------------------------------------------- */

function getDemandValue(shiftId, standId) {
  const value = numberOr(state.demand?.[shiftId]?.[standId], 0);
  return Number.isInteger(value) && value >= 0 && value <= 20 ? value : 0;
}

function totalDemandForStand(standId) {
  let total = 0;
  for (const shiftId of Object.keys(state.shifts ?? {})) {
    total += getDemandValue(shiftId, standId);
  }
  return total;
}

function assignmentSlots(shiftId, standId) {
  const slots = state.assignments?.[shiftId]?.[standId];
  return isSlotCollection(slots) ? slots : {};
}

function countShiftAssignments(shiftId) {
  const stands = state.assignments?.[shiftId];
  if (!isObject(stands)) return 0;
  return Object.values(stands).reduce((sum, slots) => {
    if (!isSlotCollection(slots)) return sum;
    return sum + Object.values(slots).filter(isFilledAssignmentRecord).length;
  }, 0);
}

function validSlotEntries(shiftId, standId) {
  const demand = getDemandValue(shiftId, standId);
  const slots = assignmentSlots(shiftId, standId);
  return Object.entries(slots)
    .filter(
      ([index, record]) =>
        Number.isInteger(Number(index)) &&
        Number(index) >= 0 &&
        Number(index) < demand &&
        isFilledAssignmentRecord(record)
    )
    .sort(([a], [b]) => Number(a) - Number(b))
    .map(([index, record]) => ({
      index: Number(index),
      record,
      name: isObject(record) && typeof record.name === "string" ? record.name : ""
    }));
}

function statsForData() {
  let total = 0;
  let filled = 0;

  for (const shiftId of Object.keys(state.shifts ?? {})) {
    for (const standId of Object.keys(state.stands ?? {})) {
      const demand = getDemandValue(shiftId, standId);
      total += demand;
      filled += validSlotEntries(shiftId, standId).length;
    }
  }

  return { total, filled, missing: Math.max(0, total - filled) };
}

function sortedGroups() {
  return sortByOrder(state.groups);
}

function sortedShifts() {
  return sortByOrder(state.shifts);
}

function sortedStands() {
  return sortByOrder(state.stands);
}

function groupBadge(stand, { className = "group-badge" } = {}) {
  const group = groupForStand(state.groups, stand);
  const badge = createEl("span", className, group?.name ?? "Ohne Gruppe");
  if (group) {
    applyTone(badge, group.color);
  } else {
    badge.classList.add("group-badge--none");
  }
  return badge;
}

/* --------------------------------------------------------------------------
   Audit-Log
   -------------------------------------------------------------------------- */

async function writeAudit({
  action,
  entity,
  entityId = null,
  shiftId = null,
  standId = null,
  slotIndex = null,
  oldValue = null,
  newValue = null,
  source = "ui"
}) {
  const entry = {
    ts: Date.now(),
    action,
    entity,
    entityId: entityId === null ? "" : String(entityId),
    actor: "admin",
    source
  };

  if (shiftId !== null) entry.shiftId = shiftId;
  if (standId !== null) entry.standId = standId;
  if (slotIndex !== null) entry.slotIndex = slotIndex;
  if (oldValue !== null) entry.oldValue = oldValue;
  if (newValue !== null) entry.newValue = newValue;

  try {
    await push(ref(db, "audit_log"), entry);
  } catch (error) {
    // Best effort: Das Audit-Log darf die eigentliche Aktion nicht blockieren.
    console.warn("Audit-Log-Eintrag konnte nicht geschrieben werden.", error);
  }
}

/* --------------------------------------------------------------------------
   Protokoll: Aufbereitung, Filter und Darstellung
   -------------------------------------------------------------------------- */

function logObjectName(value) {
  return isObject(value) && typeof value.name === "string" ? value.name.trim() : "";
}

function logPathParts(entry) {
  return String(entry?.entityId ?? "").split("/");
}

function logEntryShiftId(entry) {
  if (entry?.shiftId) return String(entry.shiftId);
  if (entry?.entity === "shift") return String(entry.entityId ?? "");
  if (entry?.entity === "assignment" || entry?.entity === "demand") {
    return String(logPathParts(entry)[0] ?? "");
  }
  return "";
}

function logEntryStandId(entry) {
  if (entry?.standId) return String(entry.standId);
  if (entry?.entity === "stand") return String(entry.entityId ?? "");
  if (entry?.entity === "assignment" || entry?.entity === "demand") {
    return String(logPathParts(entry)[1] ?? "");
  }
  return "";
}

function logEntrySlotIndex(entry) {
  const direct = Number(entry?.slotIndex);
  if (Number.isInteger(direct) && direct >= 0) return direct;
  if (entry?.entity !== "assignment") return null;
  const parsed = Number(logPathParts(entry)[2]);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : null;
}

function buildLogNameHistory(entity) {
  const history = new Map();

  for (const entry of Object.values(state.audit_log ?? {})) {
    if (!isObject(entry) || entry.entity !== entity) continue;
    const id = String(entry.entityId ?? "");
    const ts = numberOr(entry.ts, 0);
    if (!id) continue;

    const points = history.get(id) ?? [];
    const oldName = logObjectName(entry.oldValue);
    const newName = logObjectName(entry.newValue);
    if (oldName) points.push({ ts: ts - 1, name: oldName });
    if (newName) points.push({ ts, name: newName });
    history.set(id, points);
  }

  for (const points of history.values()) {
    points.sort((a, b) => a.ts - b.ts);
  }

  return history;
}

function logNameAt(history, id, ts, fallback = "") {
  const key = String(id ?? "");
  if (!key) return fallback;
  const points = history.get(key) ?? [];
  let name = "";
  for (const point of points) {
    if (point.ts > ts) break;
    name = point.name;
  }
  // Vor dem ersten bekannten Namenspunkt gilt der älteste bekannte Name –
  // insbesondere bei gelöschten Einträgen besser als der aktuelle Name.
  return name || points[0]?.name || fallback;
}

function buildLogSelectOptions(collection, history, includeDeleted = true) {
  const options = new Map();

  for (const [id, item] of Object.entries(collection ?? {})) {
    options.set(String(id), {
      value: String(id),
      label: String(item?.name ?? "Ohne Namen"),
      order: numberOr(item?.order, 0),
      current: true
    });
  }

  if (includeDeleted) {
    for (const [id, points] of history) {
      if (options.has(id) || points.length === 0) continue;
      options.set(id, {
        value: id,
        label: `${points[points.length - 1].name} (gelöscht)`,
        order: Number.MAX_SAFE_INTEGER,
        current: false
      });
    }
  }

  return [...options.values()].sort((a, b) => {
    if (a.current !== b.current) return a.current ? -1 : 1;
    if (a.current && a.order !== b.order) return a.order - b.order;
    return a.label.localeCompare(b.label, "de");
  });
}

function setLogSelectOptions(select, options, allLabel, currentValue) {
  if (!select) return;
  const signature = `${allLabel}|${options.map((option) => `${option.value}:${option.label}`).join("|")}`;
  if (select.dataset.optionsSignature !== signature) {
    clearElement(select);
    const all = createEl("option", "", allLabel);
    all.value = "";
    select.append(all);
    for (const option of options) {
      const element = createEl("option", "", option.label);
      element.value = option.value;
      select.append(element);
    }
    select.dataset.optionsSignature = signature;
  }

  const available = new Set(options.map((option) => option.value));
  select.value = currentValue && (currentValue === "" || available.has(currentValue)) ? currentValue : "";
}

function updateLogFilterOptions(history) {
  setLogSelectOptions(
    $("log-shift-filter"),
    buildLogSelectOptions(state.shifts, history.shift, state.loaded.has("shifts")),
    "Alle Schichten",
    state.logFilters.shiftId
  );
  setLogSelectOptions(
    $("log-stand-filter"),
    buildLogSelectOptions(state.stands, history.stand, state.loaded.has("stands")),
    "Alle Stände",
    state.logFilters.standId
  );

  state.logFilters.shiftId = $("log-shift-filter")?.value ?? "";
  state.logFilters.standId = $("log-stand-filter")?.value ?? "";
}

function logConfigEventLabel(entry) {
  const id = String(entry?.entityId ?? "");
  return LOG_CONFIG_EVENTS[id] ?? "";
}

function logDefinitionFor(entry) {
  if (entry?.entity === "config") {
    const id = String(entry.entityId ?? "");
    if (LOG_FIELD_DEFINITIONS[id]) return LOG_FIELD_DEFINITIONS[id];
    return [];
  }
  return LOG_FIELD_DEFINITIONS[entry?.entity] ?? [];
}

function logValuesEqual(first, second) {
  if (first === second) return true;
  if (first == null && second == null) return true;
  try {
    return JSON.stringify(first) === JSON.stringify(second);
  } catch {
    return false;
  }
}

function humanizeLogValue(value) {
  if (value === null || value === undefined || value === "") return "–";
  if (typeof value === "boolean") return value ? "Ja" : "Nein";
  if (Array.isArray(value)) return value.map((item) => humanizeLogValue(item)).join(", ");
  if (isObject(value)) {
    return Object.entries(value)
      .map(([key, item]) => `${humanizeLogKey(key)}: ${humanizeLogValue(item)}`)
      .join(" · ");
  }
  return String(value);
}

function humanizeLogKey(key) {
  const text = String(key ?? "")
    .replace(/([a-zäöüß])([A-ZÄÖÜ])/g, "$1 $2")
    .replace(/[_-]+/g, " ")
    .trim();
  return text ? text[0].toLocaleUpperCase("de") + text.slice(1) : "Wert";
}

function formatLogValue(field, value, history, ts) {
  if (field === "groupId") {
    if (!value) return "Ohne Gruppe";
    const name = logNameAt(history.group, value, ts, state.groups?.[value]?.name ?? "");
    return name || "Gelöschte Gruppe";
  }
  if (value === null || value === undefined || value === "") return "–";
  if (field === "color") return COLORS[value]?.label ?? String(value);
  if (field === "icon") return ICON_LABELS[value] ?? String(value);
  if (field === "order") {
    const number = Number(value);
    return Number.isFinite(number) ? String(number + 1) : String(value);
  }
  if (field === "eventDate") {
    const formatted = formatEventDate(value, { withWeekday: false });
    return formatted || String(value);
  }
  if (field === "start" || field === "end") return `${value} Uhr`;
  if (field === "demand") {
    const number = Number(value);
    return Number.isFinite(number) ? `${number} Helfer` : String(value);
  }
  return humanizeLogValue(value);
}

function buildLogChangeRows(entry, history, ts) {
  const definitions = logDefinitionFor(entry);
  const oldValue = isObject(entry.oldValue) ? entry.oldValue : {};
  const newValue = isObject(entry.newValue) ? entry.newValue : {};
  const hasOldObject = isObject(entry.oldValue);
  const hasNewObject = isObject(entry.newValue);
  const compareBoth = entry.action === "update" && hasOldObject && hasNewObject;
  const rows = [];
  const seen = new Set();

  const addRow = (field, label) => {
    seen.add(field);
    const hasOld = compareBoth || Object.prototype.hasOwnProperty.call(oldValue, field);
    const hasNew = compareBoth || Object.prototype.hasOwnProperty.call(newValue, field);
    if (!hasOld && !hasNew) return;

    const oldRaw = hasOld ? oldValue[field] ?? null : null;
    const newRaw = hasNew ? newValue[field] ?? null : null;
    if (compareBoth && logValuesEqual(oldRaw, newRaw)) return;

    rows.push({
      label,
      from: hasOld ? formatLogValue(field, oldRaw, history, ts) : null,
      to: hasNew ? formatLogValue(field, newRaw, history, ts) : null
    });
  };

  for (const [field, label] of definitions) {
    addRow(field, label);
  }

  // Unbekannte Felder verständlich mit ausgeben, statt sie stillschweigend zu verlieren.
  const extraKeys = new Set([
    ...Object.keys(oldValue),
    ...Object.keys(newValue)
  ]);
  for (const key of extraKeys) {
    if (seen.has(key) || key === "createdAt" || key === "updatedAt") continue;
    addRow(key, humanizeLogKey(key));
  }

  return rows;
}

function summarizeLogRows(rows) {
  if (rows.length === 0) return "";
  const labels = rows.map((row) => row.label);
  const visible = labels.slice(0, 3).join(", ");
  return labels.length > 3 ? `${visible} und ${labels.length - 3} weitere` : visible;
}

function buildLogEntryView(entry, history, ts) {
  const actionMeta = LOG_ACTION_META[entry.action] ?? {
    label: String(entry.action ?? "Ereignis"),
    tone: "slate",
    icon: "info",
    past: "protokolliert"
  };
  const entityMeta = LOG_ENTITY_META[entry.entity] ?? {
    label: "Ereignis",
    plural: "Ereignisse"
  };
  const actorMeta = LOG_ACTOR_META[entry.actor] ?? { label: String(entry.actor ?? "Unbekannt"), tone: "slate" };
  const shiftId = logEntryShiftId(entry);
  const standId = logEntryStandId(entry);
  const slotIndex = logEntrySlotIndex(entry);
  const shiftName = shiftId
    ? logNameAt(history.shift, shiftId, ts, state.shifts?.[shiftId]?.name ?? "")
    : "";
  const standName = standId
    ? logNameAt(history.stand, standId, ts, state.stands?.[standId]?.name ?? "")
    : "";
  const shiftDeleted = Boolean(shiftId && state.loaded.has("shifts") && !state.shifts?.[shiftId]);
  const standDeleted = Boolean(standId && state.loaded.has("stands") && !state.stands?.[standId]);
  const shiftLabel = shiftName ? `${shiftName}${shiftDeleted ? " (gelöscht)" : ""}` : "";
  const standLabel = standName ? `${standName}${standDeleted ? " (gelöscht)" : ""}` : "";
  const oldValue = isObject(entry.oldValue) ? entry.oldValue : {};
  const newValue = isObject(entry.newValue) ? entry.newValue : {};
  const oldName = logObjectName(entry.oldValue);
  const newName = logObjectName(entry.newValue);
  const rows = buildLogChangeRows(entry, history, ts);
  const changedLabels = summarizeLogRows(rows);

  let title = "Protokoll-Eintrag";
  let context = "";
  let note = "";
  let includeLocation = false;

  if (entry.entity === "assignment") {
    includeLocation = true;
    if (entry.action === "create") {
      title = newName ? `„${newName}“ eingetragen` : "Helfer-Eintrag angelegt";
    } else if (entry.action === "delete") {
      title = oldName ? `„${oldName}“ entfernt` : "Helfer-Eintrag entfernt";
    } else if (newName) {
      title = `„${newName}“ geändert`;
    } else {
      title = "Helfer-Eintrag geändert";
    }
  } else if (entry.entity === "stand") {
    const name = newName || oldName || standName || "Unbekannter Stand";
    title = `Stand „${name}“ ${actionMeta.past}`;
    const groupId = newValue.groupId ?? oldValue.groupId ?? "";
    const groupName = groupId
      ? logNameAt(history.group, groupId, ts, state.groups?.[groupId]?.name ?? "") || "Gelöschte Gruppe"
      : "";
    if (entry.action === "update" && changedLabels) {
      context = `Geändert: ${changedLabels}`;
    } else if (groupName) {
      context = `Gruppe: ${groupName}`;
    } else {
      context = "Ohne Gruppe";
    }
  } else if (entry.entity === "shift") {
    const name = newName || oldName || shiftName || "Unbekannte Schicht";
    title = `Schicht „${name}“ ${actionMeta.past}`;
    const start = newValue.start ?? oldValue.start ?? "";
    const end = newValue.end ?? oldValue.end ?? "";
    const times = formatTimeRange(start, end) || "Ohne Uhrzeit";
    context =
      entry.action === "update" && changedLabels
        ? `${times} · Geändert: ${changedLabels}`
        : times;
  } else if (entry.entity === "group") {
    const name = newName || oldName || "Unbekannte Gruppe";
    title = `Gruppe „${name}“ ${actionMeta.past}`;
    const color = newValue.color ?? oldValue.color ?? "";
    if (entry.action === "update" && changedLabels) {
      context = `Geändert: ${changedLabels}`;
    } else if (color) {
      context = `Farbe: ${COLORS[color]?.label ?? color}`;
    }
  } else if (entry.entity === "demand") {
    const oldDemand = oldValue.demand == null ? NaN : Number(oldValue.demand);
    const newDemand = newValue.demand == null ? NaN : Number(newValue.demand);
    title = `Bedarf für „${standLabel || "Unbekannten Stand"}“ ${actionMeta.past}`;
    const demandText =
      Number.isFinite(oldDemand) && Number.isFinite(newDemand)
        ? `${oldDemand} → ${newDemand} Helfer`
        : changedLabels || "Bedarf angepasst";
    context = [shiftLabel || "Unbekannte Schicht", demandText].filter(Boolean).join(" · ");
  } else if (entry.entity === "config") {
    const eventId = String(entry.entityId ?? "");
    if (eventId === "event") {
      title = `Veranstaltungsdaten ${actionMeta.past}`;
      context = changedLabels ? `Geändert: ${changedLabels}` : "";
    } else if (eventId === "adminHash") {
      title = "Admin-Passwort geändert";
      context = "Passwortdaten werden nicht protokolliert";
      note = "Aus Sicherheitsgründen enthält der Eintrag weder alten noch neuen Hash oder Salt.";
    } else if (eventId === "assignments") {
      title = "Helfer-Einträge zurückgesetzt";
      context = "Alle Helfer-Einträge wurden gelöscht";
      note = "Die Konfiguration mit Ständen, Schichten, Gruppen und Bedarf blieb erhalten.";
    } else if (eventId === "configuration") {
      title = "Konfiguration zurückgesetzt";
      context = "Stände, Schichten, Gruppen, Bedarf und Helfer-Einträge wurden gelöscht";
      note = "Veranstaltungsdaten, Admin-Passwort und Protokoll blieben erhalten.";
    } else if (eventId === "integrity_check") {
      const removed = ["assignments", "demand", "groupRefs"].reduce(
        (sum, key) => sum + numberOr(oldValue[key], 0),
        0
      );
      title = "Datenbereinigung ausgeführt";
      context = `${removed} ${removed === 1 ? "ungültiger Eintrag wurde" : "ungültige Einträge wurden"} entfernt`;
      note = "Ungültige oder verwaiste Verweise wurden aus den Event-Daten entfernt.";
    } else if (eventId === "import_configuration") {
      title = "Konfiguration importiert";
      const counts = [
        newValue.stands !== undefined ? `${newValue.stands} Stände` : "",
        newValue.shifts !== undefined ? `${newValue.shifts} Schichten` : "",
        newValue.groups !== undefined ? `${newValue.groups} Gruppen` : ""
      ].filter(Boolean);
      context = counts.join(" · ") || "Konfigurationsdatei übernommen";
      note = "Helfer-Einträge blieben erhalten, sofern sie zur neuen Konfiguration passten.";
    } else {
      title = `Konfiguration ${actionMeta.past}`;
      context = changedLabels ? `Geändert: ${changedLabels}` : logConfigEventLabel(entry);
    }
  }

  if (includeLocation) {
    const location = [
      standLabel || "Unbekannter Stand",
      shiftLabel || "Unbekannte Schicht",
      slotIndex !== null ? `Platz ${slotIndex + 1}` : ""
    ].filter(Boolean);
    context = [location.join(" · "), context].filter(Boolean).join(" · ");
  }

  if (rows.length === 0 && !note && (isObject(entry.oldValue) || isObject(entry.newValue))) {
    note = "Es wurden keine inhaltlichen Änderungen gespeichert.";
  }

  const haystack = [
    title,
    context,
    note,
    actionMeta.label,
    entityMeta.label,
    actorMeta.label,
    LOG_SOURCE_LABELS[entry.source] ?? "",
    ...rows.map((row) => `${row.label} ${row.from ?? ""} ${row.to ?? ""}`)
  ]
    .join(" ")
    .toLocaleLowerCase("de");

  return {
    ts,
    action: String(entry.action ?? ""),
    entity: String(entry.entity ?? ""),
    actor: String(entry.actor ?? ""),
    actionMeta,
    entityMeta,
    actorMeta,
    actorLabel: actorMeta.label,
    sourceLabel: LOG_SOURCE_LABELS[entry.source] ?? "",
    shiftId,
    standId,
    slotIndex,
    title,
    context,
    note,
    rows,
    haystack
  };
}

function logDateKey(ts) {
  return logDateKeyFormatter.format(new Date(ts));
}

function previousLogDateKey(dateKey) {
  const [year, month, day] = String(dateKey).split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  date.setUTCDate(date.getUTCDate() - 1);
  return date.toISOString().slice(0, 10);
}

function prepareLogEntries() {
  if (state.logPreparedCache?.source === state.audit_log) {
    return state.logPreparedCache.result;
  }

  const history = {
    shift: buildLogNameHistory("shift"),
    stand: buildLogNameHistory("stand"),
    group: buildLogNameHistory("group")
  };

  const entries = Object.entries(state.audit_log ?? {})
    .map(([id, entry]) => ({ id, entry: isObject(entry) ? entry : null }))
    .filter(({ entry }) => {
      if (!entry) return false;
      const ts = Number(entry.ts);
      return Number.isFinite(ts) && ts > 0 && !Number.isNaN(new Date(ts).getTime());
    })
    .sort((a, b) => Number(b.entry.ts) - Number(a.entry.ts) || String(b.id).localeCompare(String(a.id), "de"))
    .map(({ id, entry }) => {
      const ts = numberOr(entry.ts, 0);
      return {
        id,
        ts,
        dateKey: logDateKey(ts),
        view: buildLogEntryView(entry, history, ts)
      };
    });

  const result = { history, entries };
  state.logPreparedCache = { source: state.audit_log, result };
  return result;
}

function logFiltersActive() {
  return Object.values(state.logFilters).some((value) => String(value ?? "").trim() !== "");
}

function filterLogEntries(entries) {
  const filters = state.logFilters;
  const search = String(filters.search ?? "").trim().toLocaleLowerCase("de");
  const from = String(filters.dateFrom ?? "");
  const to = String(filters.dateTo ?? "");
  const invalidRange = Boolean(from && to && from > to);

  const filtered = entries.filter((item) => {
    if (filters.action && item.view.action !== filters.action) return false;
    if (filters.entity && item.view.entity !== filters.entity) return false;
    if (filters.actor && item.view.actor !== filters.actor) return false;
    if (filters.shiftId && item.view.shiftId !== filters.shiftId) return false;
    if (filters.standId && item.view.standId !== filters.standId) return false;
    if (from && item.dateKey < from) return false;
    if (to && item.dateKey > to) return false;
    if (search && !item.view.haystack.includes(search)) return false;
    return true;
  });

  return { filtered, invalidRange };
}

function logDayLabel(dateKey, sampleTs) {
  const todayKey = logDateKey(Date.now());
  const yesterdayKey = previousLogDateKey(todayKey);
  if (dateKey === todayKey) return "Heute";
  if (dateKey === yesterdayKey) return "Gestern";
  return logDayFormatter.format(new Date(sampleTs));
}

function buildLogDetails(view) {
  const body = createEl("div", "log-entry-details");

  if (view.rows.length > 0) {
    const list = createEl("dl", "log-changes");
    for (const row of view.rows) {
      const item = createEl("div", "log-change");
      item.append(createEl("dt", "", row.label));
      const value = createEl("dd");

      if (row.from !== null && row.to !== null) {
        value.append(createEl("span", "log-change-old", row.from));
        const arrow = createEl("span", "log-change-arrow", "→");
        arrow.setAttribute("aria-hidden", "true");
        value.append(arrow);
        value.append(createEl("span", "sr-only", " wird zu "));
        value.append(createEl("span", "log-change-new", row.to));
      } else if (row.to !== null) {
        value.append(createEl("span", "log-change-tag", "neu"));
        value.append(createEl("span", "log-change-new", row.to));
      } else if (row.from !== null) {
        value.append(createEl("span", "log-change-tag", "vorher"));
        value.append(createEl("span", "log-change-old", row.from));
      }

      item.append(value);
      list.append(item);
    }
    body.append(list);
  }

  if (view.note) {
    body.append(createEl("p", "log-entry-note", view.note));
  }

  const meta = [`Erfasst: ${logDetailFormatter.format(new Date(view.ts))}`];
  if (view.sourceLabel) meta.push(`Quelle: ${view.sourceLabel}`);
  if (view.entityMeta?.label) meta.push(`Bereich: ${view.entityMeta.label}`);
  body.append(createEl("p", "log-entry-detail-meta", meta.join(" · ")));

  return body;
}

function createLogEntry(view) {
  const item = createEl("li", "log-item");
  const details = createEl("details", "log-entry");
  const summary = createEl("summary", "log-entry-summary");

  const timestamp = new Date(view.ts);
  const validTime = !Number.isNaN(timestamp.getTime());
  const time = createEl("time", "log-entry-time", validTime ? logTimeFormatter.format(timestamp) : "–");
  if (validTime) time.dateTime = timestamp.toISOString();

  const iconBox = createEl("span", "log-entry-icon");
  applyTone(iconBox, view.actionMeta.tone);
  iconBox.append(uiIcon(view.actionMeta.icon, "icon icon-sm"));

  const main = createEl("div", "log-entry-main");
  main.append(createEl("p", "log-entry-title", view.title));
  if (view.context) main.append(createEl("p", "log-entry-context", view.context));

  const badges = createEl("span", "log-entry-badges");
  const actionBadge = createEl("span", "log-badge", view.actionMeta.label);
  applyTone(actionBadge, view.actionMeta.tone);
  const actorBadge = createEl("span", "log-badge log-badge--muted", view.actorLabel);
  badges.append(actionBadge, actorBadge);
  if (view.sourceLabel && view.sourceLabel !== LOG_SOURCE_LABELS.ui) {
    badges.append(createEl("span", "log-badge log-badge--muted", view.sourceLabel));
  }

  const chevron = createEl("span", "log-entry-chevron");
  chevron.append(uiIcon("chevron", "icon icon-xs"));

  summary.append(time, iconBox, main, badges, chevron);
  details.append(summary, buildLogDetails(view));
  item.append(details);
  return item;
}

function renderLogList(entries) {
  const list = $("log-list");
  if (!list) return;
  clearElement(list);

  const days = new Map();
  for (const entry of entries) {
    const day = days.get(entry.dateKey) ?? { key: entry.dateKey, sampleTs: entry.ts, entries: [] };
    day.entries.push(entry);
    days.set(entry.dateKey, day);
  }

  for (const day of days.values()) {
    const section = createEl("section", "log-day");
    const heading = createEl("h3", "log-day-title");
    heading.id = `log-day-${day.key}`;
    heading.append(document.createTextNode(logDayLabel(day.key, day.sampleTs)));
    heading.append(createEl("span", "log-day-count", String(day.entries.length)));
    section.setAttribute("aria-labelledby", heading.id);

    const items = createEl("ol", "log-entry-list");
    for (const entry of day.entries) {
      items.append(createLogEntry(entry.view));
    }

    section.append(heading, items);
    list.append(section);
  }
}

function setControlValue(id, value) {
  const control = $(id);
  if (!control) return;
  const next = String(value ?? "");
  if (control.value !== next) control.value = next;
}

function renderLogsSection() {
  const errorBox = $("log-load-error");
  const errorText = $("log-load-error-text");
  if (errorBox) errorBox.hidden = !state.logsError;
  if (errorText) errorText.textContent = state.logsError;

  const live = $("log-live");
  const liveLabel = $("log-live-label");
  if (live && liveLabel) {
    const offline = Boolean(state.logsError);
    live.classList.toggle("log-live--offline", offline);
    live.setAttribute(
      "aria-label",
      offline ? "Echtzeit-Aktualisierung nicht verfügbar" : "Echtzeit-Aktualisierung aktiv"
    );
    liveLabel.textContent = offline ? "Getrennt" : "Live";
  }

  const { history, entries } = prepareLogEntries();
  updateLogFilterOptions(history);

  const filters = state.logFilters;
  setControlValue("log-action-filter", filters.action);
  setControlValue("log-entity-filter", filters.entity);
  setControlValue("log-actor-filter", filters.actor);
  setControlValue("log-date-from", filters.dateFrom);
  setControlValue("log-date-to", filters.dateTo);

  const { filtered, invalidRange } = filterLogEntries(entries);
  const active = logFiltersActive();
  const reset = $("log-filter-reset");
  if (reset) reset.disabled = !active;

  const visible = filtered.slice(0, state.logVisibleCount);
  renderLogList(visible);

  const total = entries.length;
  const todayKey = logDateKey(Date.now());
  const todayCount = entries.filter((entry) => entry.dateKey === todayKey).length;
  const overview = $("log-overview");
  if (overview) {
    if (state.logsError) {
      overview.textContent = total > 0 ? "Protokoll nicht aktuell." : "Protokoll nicht verfügbar.";
    } else if (!state.logsLoaded) {
      overview.textContent = "Protokoll wird geladen …";
    } else if (total === 0) {
      overview.textContent = "Noch keine Änderungen protokolliert.";
    } else {
      overview.textContent = `${total} ${total === 1 ? "Eintrag" : "Einträge"} insgesamt · ${todayCount} heute`;
    }
  }

  const count = $("log-result-count");
  if (count) {
    if (state.logsError) {
      count.textContent =
        total > 0
          ? `${total} ${total === 1 ? "zuletzt geladener Eintrag" : "zuletzt geladene Einträge"} – keine Live-Aktualisierung.`
          : "Keine Protokolldaten verfügbar.";
    } else if (!state.logsLoaded) {
      count.textContent = "Protokoll wird geladen …";
    } else if (invalidRange) {
      count.textContent = "Der gewählte Zeitraum ist ungültig: „Von“ liegt nach „Bis“.";
    } else if (total === 0) {
      count.textContent = "Noch keine Einträge vorhanden.";
    } else if (active) {
      const suffix =
        visible.length < filtered.length
          ? ` Es werden die neuesten ${visible.length} angezeigt.`
          : "";
      count.textContent = `${filtered.length} von ${total} Einträgen entsprechen den Filtern.${suffix}`;
    } else {
      const suffix =
        visible.length < filtered.length
          ? ` Es werden die neuesten ${visible.length} angezeigt.`
          : "";
      count.textContent = `${total} ${total === 1 ? "Eintrag" : "Einträge"}, neueste zuerst.${suffix}`;
    }
  }

  const empty = $("log-empty");
  const emptyText = $("log-empty-text");
  if (empty && emptyText) {
    let message = "";
    if (!state.logsLoaded || state.logsError) {
      message = "";
    } else if (invalidRange) {
      message = "Bitte wählen Sie einen gültigen Zeitraum: „Von“ darf nicht nach „Bis“ liegen.";
    } else if (total === 0) {
      message = "Sobald jemand einen Helfer-Eintrag oder die Konfiguration ändert, erscheint die Änderung hier.";
    } else if (filtered.length === 0) {
      message = "Keine Einträge passen zu den gewählten Filtern. Setzen Sie die Filter zurück, um wieder alle Änderungen zu sehen.";
    }
    emptyText.textContent = message;
    empty.hidden = !message;
  }

  const moreWrap = $("log-more-wrap");
  const moreButton = $("log-more");
  if (moreWrap && moreButton) {
    const remaining = Math.max(0, filtered.length - visible.length);
    moreWrap.hidden = remaining === 0;
    moreButton.textContent = `Weitere ${Math.min(LOG_PAGE_SIZE, remaining)} ${remaining === 1 ? "Eintrag" : "Einträge"} laden`;
  }
}

function resetLogFilters() {
  if (state.logSearchTimer) {
    window.clearTimeout(state.logSearchTimer);
    state.logSearchTimer = null;
  }
  state.logFilters = {
    search: "",
    action: "",
    entity: "",
    actor: "",
    shiftId: "",
    standId: "",
    dateFrom: "",
    dateTo: ""
  };
  state.logVisibleCount = LOG_PAGE_SIZE;
  setControlValue("log-search", "");
  setControlValue("log-action-filter", "");
  setControlValue("log-entity-filter", "");
  setControlValue("log-actor-filter", "");
  setControlValue("log-shift-filter", "");
  setControlValue("log-stand-filter", "");
  setControlValue("log-date-from", "");
  setControlValue("log-date-to", "");
  renderLogsSection();
}

/* --------------------------------------------------------------------------
   Fehleranzeige
   -------------------------------------------------------------------------- */

function renderWriteWarning() {
  const box = $("dashboard-write-warning");
  const text = $("dashboard-write-warning-text");
  if (!box || !text) return;
  if (!state.writeWarning) {
    box.hidden = true;
    text.textContent = "";
    return;
  }
  text.textContent = state.writeWarning;
  box.hidden = false;
}

function markWriteSuccess() {
  if (!state.writeWarning) return;
  state.writeWarning = "";
  renderWriteWarning();
}

function reportWriteError(error, message = "Speichern fehlgeschlagen. Bitte versuchen Sie es erneut.") {
  console.error(message, error);
  state.writeWarning = `${message} Die Daten können unvollständig sein; nutzen Sie die Datenprüfung auf der Übersicht.`;
  renderWriteWarning();
  showToast(message, "error");
}

/* --------------------------------------------------------------------------
   Start, Konfiguration und Sitzung
   -------------------------------------------------------------------------- */

function hideLoading() {
  setHidden($("admin-loading"), true);
}

function showFatalError(message, detail = "") {
  hideLoading();
  setHidden($("auth-screen"), true);
  setHidden($("admin-app"), true);

  const loading = $("admin-loading");
  if (loading) {
    loading.hidden = false;
    clearElement(loading);
    const alert = createEl("div", "alert alert-error");
    alert.append(uiIcon("alert", "icon icon-sm"));
    const content = createEl("div");
    content.append(createEl("strong", "", message));
    if (detail) content.append(createEl("p", "", detail));
    alert.append(content);
    loading.append(alert);
  }
}

function updateAdminLabels() {
  const eventLabel = $("admin-event-label");
  if (eventLabel) {
    eventLabel.textContent = String(state.config.eventName || "Admin").trim() || "Admin";
  }
  document.title = state.inAdmin
    ? `${sectionTitle(state.section)} – Admin – Helferplan`
    : "Admin-Bereich – Helferplan";
}

function setForgotPasswordOpen(open) {
  const button = $("forgot-password");
  if (button) button.setAttribute("aria-expanded", open ? "true" : "false");
  setHidden($("forgot-password-info"), !open);
}

function showAuth(mode, { expired = false } = {}) {
  state.authMode = mode;
  state.authExpired = expired;
  hideLoading();
  setHidden($("admin-app"), true);
  setHidden($("auth-screen"), false);

  const title = $("auth-title");
  const intro = $("auth-intro");
  const setupForm = $("setup-form");
  const loginForm = $("login-form");
  const sessionMessage = $("auth-session-message");
  const loginError = $("login-error");

  if (mode === "setup") {
    if (title) title.textContent = "Admin einrichten";
    if (intro) {
      intro.textContent =
        "Für diesen Helferplan ist noch kein Admin-Passwort hinterlegt. Legen Sie jetzt ein starkes Passwort fest.";
    }
    setHidden(setupForm, false);
    setHidden(loginForm, true);
    setHidden(sessionMessage, true);
    const password = $("setup-password");
    const repeat = $("setup-repeat");
    if (password) password.value = "";
    if (repeat) repeat.value = "";
    setFieldError($("setup-password"), $("setup-password-error"), "");
    setFieldError($("setup-repeat"), $("setup-repeat-error"), "");
  } else {
    if (title) title.textContent = "Anmelden";
    if (intro) intro.textContent = "Bitte geben Sie das Admin-Passwort ein.";
    setHidden(loginForm, false);
    setHidden(setupForm, true);
    setHidden(sessionMessage, !expired);
    setForgotPasswordOpen(false);
    const password = $("login-password");
    if (password) password.value = "";
    setFieldError($("login-password"), $("login-password-error"), "");
    if (loginError) {
      loginError.hidden = true;
      loginError.textContent = "";
    }
  }

  updateAdminLabels();
  window.setTimeout(() => {
    const target = mode === "setup" ? $("setup-password") : $("login-password");
    target?.focus({ preventScroll: true });
  }, 40);
}

function handleConfigValue(value) {
  const previousValid = hasValidAdminCredentials(state.config);
  state.config = isObject(value) ? value : {};
  state.configLoaded = true;

  const credentialsValid = hasValidAdminCredentials(state.config);
  updateAdminLabels();

  if (state.inAdmin) {
    if (!credentialsValid) {
      // Der Zugang wurde extern entfernt (z. B. vollständiger Reset).
      stopDataSubscriptions();
      clearAdminSession();
      state.inAdmin = false;
      showAuth("setup");
      return;
    }
    populateEventForm(false);
    scheduleRender();
    return;
  }

  if (credentialsValid) {
    if (isAdminSessionValid()) {
      enterAdmin();
      return;
    }
    const hadSession = Boolean(readAdminSession());
    showAuth("login", { expired: state.authExpired || hadSession });
    return;
  }

  if (previousValid) {
    showToast("Der Admin-Zugang wurde entfernt. Bitte richten Sie ein neues Passwort ein.", "info");
  }
  showAuth("setup");
}

function handleConfigError(error) {
  console.error("Konfiguration konnte nicht gelesen werden.", error);
  showFatalError(
    "Die Konfiguration konnte nicht geladen werden.",
    "Bitte laden Sie die Seite neu und versuchen Sie es erneut."
  );
}

function subscribeConfig() {
  if (state.configUnsub) return;
  state.configUnsub = onValue(
    ref(db, "config"),
    (snapshot) => handleConfigValue(snapshot.val()),
    handleConfigError
  );
}

function startDataSubscriptions() {
  if (state.dataUnsubs.size > 0) return;

  for (const path of DATA_PATHS) {
    const unsubscribe = onValue(
      ref(db, path),
      (snapshot) => {
        const value = snapshot.val();
        state[path] = isObject(value) ? value : {};
        state.loaded.add(path);
        if (path === "shifts" || path === "stands" || path === "demand") {
          syncDemandDraft();
        }
        scheduleRender();
      },
      (error) => {
        console.error(`Daten konnten nicht gelesen werden: ${path}`, error);
        state.writeWarning =
          "Ein Teil der Daten konnte nicht geladen werden. Bitte laden Sie die Seite neu.";
        renderWriteWarning();
      }
    );
    state.dataUnsubs.set(path, unsubscribe);
  }
}

function subscribeAuditLog() {
  if (state.dataUnsubs.has("audit_log")) return;

  const unsubscribeLogs = onValue(
    ref(db, "audit_log"),
    (snapshot) => {
      const value = snapshot.val();
      state.audit_log = isObject(value) ? value : {};
      state.logsLoaded = true;
      state.logsError = "";
      if (state.section === "protokoll") scheduleRender();
    },
    (error) => {
      console.error("Protokoll konnte nicht gelesen werden.", error);
      state.logsLoaded = true;
      state.logsError =
        "Das Protokoll konnte nicht geladen werden. Prüfen Sie die Verbindung und veröffentlichen Sie die aktualisierten Datenbankregeln.";
      if (state.section === "protokoll") scheduleRender();
    }
  );
  state.dataUnsubs.set("audit_log", unsubscribeLogs);
}

function stopDataSubscriptions() {
  for (const unsubscribe of state.dataUnsubs.values()) {
    try {
      unsubscribe();
    } catch (error) {
      console.warn("Daten-Listener konnte nicht beendet werden.", error);
    }
  }
  state.dataUnsubs.clear();

  state.groups = {};
  state.shifts = {};
  state.stands = {};
  state.demand = {};
  state.assignments = {};
  state.audit_log = {};
  state.logPreparedCache = null;
  state.logsLoaded = false;
  state.logsError = "";
  state.logVisibleCount = LOG_PAGE_SIZE;
  state.loaded.clear();
  state.demandDraft = {};
  state.demandEdited = {};
  state.demandDirty = false;
  state.configImportLoadToken += 1;
  state.configImportDraft = null;
  state.configImportFileName = "";
  state.configImportBusy = false;
  const importInput = $("config-import-file");
  if (importInput) importInput.value = "";
  clearConfigImportError();
}

function enterAdmin() {
  if (state.inAdmin) return;
  if (!isAdminSessionValid()) {
    showAuth("login", { expired: true });
    return;
  }

  state.inAdmin = true;
  state.authExpired = false;
  state.lastSessionTouch = Date.now();
  hideLoading();
  setHidden($("auth-screen"), true);
  setHidden($("admin-app"), false);
  startDataSubscriptions();
  updateAdminLabels();

  const hash = normalizeSection(window.location.hash.replace(/^#/, ""));
  activateSection(hash || "uebersicht", { focus: false, updateHash: false });
  renderAll();
}

function expireAdminSession() {
  if (!state.inAdmin) return;
  clearAdminSession();
  stopDataSubscriptions();
  state.inAdmin = false;
  showAuth("login", { expired: true });
  showToast("Ihre Sitzung ist abgelaufen. Bitte melden Sie sich erneut an.", "info");
}

function checkAdminSession() {
  if (!state.inAdmin) return;
  if (!isAdminSessionValid()) {
    expireAdminSession();
  }
}

function handleAdminActivity() {
  if (!state.inAdmin) return;
  if (!isAdminSessionValid()) {
    expireAdminSession();
    return;
  }
  const now = Date.now();
  if (now - state.lastSessionTouch > 15000) {
    touchAdminSession();
    state.lastSessionTouch = now;
  }
}

function logoutAdmin() {
  clearAdminSession();
  stopDataSubscriptions();
  state.inAdmin = false;
  window.location.assign("index.html");
}

function startSessionWatchers() {
  if (state.sessionTimer) return;
  state.sessionTimer = window.setInterval(checkAdminSession, 20000);

  const options = { signal: state.listenerAbort.signal, capture: true };
  document.addEventListener("pointerdown", handleAdminActivity, options);
  document.addEventListener("keydown", handleAdminActivity, options);
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) checkAdminSession();
  });
}

function normalizeSection(value) {
  const name = String(value ?? "").trim();
  return SECTIONS.has(name) ? name : "";
}

function sectionTitle(name) {
  return {
    uebersicht: "Übersicht",
    veranstaltung: "Veranstaltung",
    staende: "Stände",
    schichten: "Schichten",
    gruppen: "Gruppen",
    bedarf: "Bedarf",
    protokoll: "Protokoll",
    export: "Drucken",
    sicherung: "Sicherung",
    passwort: "Passwort ändern",
    zuruecksetzen: "Zurücksetzen"
  }[name] ?? "Übersicht";
}

/* --------------------------------------------------------------------------
   Navigation
   -------------------------------------------------------------------------- */

function activateSection(name, { focus = true, updateHash = true } = {}) {
  const section = normalizeSection(name) || "uebersicht";
  state.section = section;

  for (const button of qsa("#admin-nav [data-section]")) {
    const active = button.dataset.section === section;
    button.classList.toggle("is-active", active);
    if (active) button.setAttribute("aria-current", "page");
    else button.removeAttribute("aria-current");
  }

  for (const panel of qsa("[data-panel]")) {
    panel.hidden = panel.dataset.panel !== section;
  }

  if (updateHash) {
    const target = `#${section}`;
    if (window.location.hash !== target) {
      window.history.replaceState(null, "", target);
    }
  }

  if (section === "veranstaltung") {
    populateEventForm(false);
    updateEventPreview();
  } else if (section === "bedarf") {
    syncDemandDraft();
    renderDemand();
  } else if (section === "protokoll") {
    subscribeAuditLog();
    state.logFilters.search = $("log-search")?.value ?? state.logFilters.search;
    renderLogsSection();
  } else if (section === "export") {
    renderExportSummary();
  } else if (section === "sicherung") {
    renderConfigExportSummary();
    renderConfigImportState();
  }

  updateAdminLabels();

  if (focus) {
    const panel = qs(`[data-panel="${section}"]`);
    const heading = panel?.querySelector("h1");
    if (heading) {
      heading.setAttribute("tabindex", "-1");
      heading.focus({ preventScroll: true });
    }
    window.scrollTo({ top: 0, behavior: "auto" });
  }
}

/* --------------------------------------------------------------------------
   Anmeldung, Erstvergabe und Passwort
   -------------------------------------------------------------------------- */

async function handleSetupSubmit(event) {
  event.preventDefault();
  if (state.authMode !== "setup") return;

  const passwordInput = $("setup-password");
  const repeatInput = $("setup-repeat");
  const result = validatePasswordPair(passwordInput?.value ?? "", repeatInput?.value ?? "");
  setFieldError(passwordInput, $("setup-password-error"), result.password?.error ?? "");
  setFieldError(repeatInput, $("setup-repeat-error"), result.repeat?.error ?? "");
  if (!result.valid) {
    (result.password?.valid ? repeatInput : passwordInput)?.focus();
    return;
  }

  const submit = $("setup-submit");
  setButtonBusy(submit, true, "Wird gespeichert …");

  try {
    const snapshot = await get(ref(db, "config"));
    if (hasValidAdminCredentials(snapshot.val())) {
      handleConfigValue(snapshot.val());
      showToast("Der Admin-Zugang wurde inzwischen eingerichtet. Bitte melden Sie sich an.", "info");
      return;
    }

    const salt = randomSalt();
    const hash = await hashPassword(salt, passwordInput.value);
    await update(ref(db, "config"), { adminSalt: salt, adminHash: hash });
    state.config = { ...state.config, adminSalt: salt, adminHash: hash };
    startAdminSession();
    await writeAudit({ action: "update", entity: "config", entityId: "adminHash" });
    markWriteSuccess();
    enterAdmin();
  } catch (error) {
    reportWriteError(
      error,
      "Das Admin-Passwort konnte nicht gespeichert werden. Bitte versuchen Sie es erneut."
    );
  } finally {
    setButtonBusy(submit, false);
  }
}

async function handleLoginSubmit(event) {
  event.preventDefault();
  if (state.authMode !== "login") return;

  const input = $("login-password");
  const errorBox = $("login-error");
  const password = input?.value ?? "";

  if (!password) {
    setFieldError(input, $("login-password-error"), "Bitte geben Sie das Passwort ein.");
    input?.focus();
    return;
  }

  if (!hasValidAdminCredentials(state.config)) {
    showAuth("setup");
    return;
  }

  const submit = $("login-submit");
  setButtonBusy(submit, true, "Wird geprüft …");
  setFieldError(input, $("login-password-error"), "");
  if (errorBox) {
    errorBox.hidden = true;
    errorBox.textContent = "";
  }

  try {
    const hash = await hashPassword(state.config.adminSalt, password);
    if (!equalHex(hash, state.config.adminHash)) {
      if (errorBox) {
        errorBox.textContent = "Passwort falsch.";
        errorBox.hidden = false;
      }
      setFieldError(input, $("login-password-error"), "Passwort falsch.");
      input?.select();
      return;
    }

    startAdminSession();
    enterAdmin();
  } catch (error) {
    console.error("Anmeldung fehlgeschlagen.", error);
    if (errorBox) {
      errorBox.textContent = error?.message || "Die Anmeldung ist fehlgeschlagen. Bitte versuchen Sie es erneut.";
      errorBox.hidden = false;
    }
  } finally {
    setButtonBusy(submit, false);
  }
}

async function handlePasswordSubmit(event) {
  event.preventDefault();

  const currentInput = $("password-current");
  const newInput = $("password-new");
  const repeatInput = $("password-repeat");
  const current = currentInput?.value ?? "";

  setFieldError(currentInput, $("password-current-error"), "");
  setFieldError(newInput, $("password-new-error"), "");
  setFieldError(repeatInput, $("password-repeat-error"), "");

  if (!current) {
    setFieldError(currentInput, $("password-current-error"), "Bitte geben Sie das aktuelle Passwort ein.");
    currentInput?.focus();
    return;
  }

  const pair = validatePasswordPair(newInput?.value ?? "", repeatInput?.value ?? "");
  setFieldError(newInput, $("password-new-error"), pair.password?.error ?? "");
  setFieldError(repeatInput, $("password-repeat-error"), pair.repeat?.error ?? "");
  if (!pair.valid) {
    (pair.password?.valid ? repeatInput : newInput)?.focus();
    return;
  }

  if (!hasValidAdminCredentials(state.config)) {
    showToast("Die Admin-Zugangsdaten sind nicht verfügbar. Bitte laden Sie die Seite neu.", "error");
    return;
  }

  const submit = $("password-save");
  setButtonBusy(submit, true, "Wird geändert …");

  try {
    const currentHash = await hashPassword(state.config.adminSalt, current);
    if (!equalHex(currentHash, state.config.adminHash)) {
      setFieldError(currentInput, $("password-current-error"), "Das aktuelle Passwort ist falsch.");
      currentInput?.focus();
      return;
    }

    const salt = randomSalt();
    const hash = await hashPassword(salt, newInput.value);
    await update(ref(db, "config"), { adminSalt: salt, adminHash: hash });
    state.config = { ...state.config, adminSalt: salt, adminHash: hash };
    await writeAudit({ action: "update", entity: "config", entityId: "adminHash" });
    markWriteSuccess();
    touchAdminSession();

    if (currentInput) currentInput.value = "";
    if (newInput) newInput.value = "";
    if (repeatInput) repeatInput.value = "";
  } catch (error) {
    reportWriteError(error, "Das Passwort konnte nicht geändert werden. Bitte versuchen Sie es erneut.");
  } finally {
    setButtonBusy(submit, false);
  }
}

/* --------------------------------------------------------------------------
   Veranstaltung
   -------------------------------------------------------------------------- */

const EVENT_FIELDS = [
  ["event-club", "clubName"],
  ["event-name", "eventName"],
  ["event-date", "eventDate"],
  ["event-location", "eventLocation"],
  ["event-tagline", "tagline"]
];

function readEventForm() {
  return {
    clubName: normalizeWhitespace($("event-club")?.value ?? ""),
    eventName: normalizeWhitespace($("event-name")?.value ?? ""),
    eventDate: String($("event-date")?.value ?? "").trim(),
    eventLocation: normalizeWhitespace($("event-location")?.value ?? ""),
    tagline: normalizeWhitespace($("event-tagline")?.value ?? "")
  };
}

function populateEventForm(force = false) {
  if (!state.configLoaded) return;
  if (!force && state.eventDirty) return;

  for (const [id, key] of EVENT_FIELDS) {
    const input = $(id);
    if (input) input.value = String(state.config?.[key] ?? "");
  }

  state.eventBaseline = readEventForm();
  state.eventDirty = false;
  updateEventDirtyBadge();
  updateEventPreview();

  for (const [id] of EVENT_FIELDS) {
    setFieldError($(id), $(`${id}-error`), "");
  }
}

function updateEventDirtyBadge() {
  const badge = $("event-dirty");
  if (badge) badge.hidden = !state.eventDirty;
}

function updateEventDirty() {
  if (!state.eventBaseline) return;
  const current = readEventForm();
  const dirty = Object.keys(current).some((key) => current[key] !== state.eventBaseline[key]);
  if (dirty === state.eventDirty) return;
  state.eventDirty = dirty;
  updateEventDirtyBadge();
}

function updateEventPreview() {
  const form = readEventForm();
  const eventName = form.eventName || "Veranstaltung";
  const clubName = form.clubName || "Verein";
  const eyebrow = $("event-preview-eyebrow");
  const title = $("event-preview-title");
  const date = $("event-preview-date");
  const location = $("event-preview-location");

  if (eyebrow) eyebrow.textContent = `${eventName} · ${clubName}`;
  if (title) title.textContent = form.tagline || eventName;
  if (date) date.textContent = formatEventDate(form.eventDate) || "Datum";
  if (location) location.textContent = form.eventLocation || "Ort";
}

async function handleEventSubmit(event) {
  event.preventDefault();

  const club = validateText($("event-club")?.value, { min: 1, max: 80, label: "Vereinsname" });
  const name = validateText($("event-name")?.value, { min: 1, max: 80, label: "Veranstaltungsname" });
  const date = validateEventDate($("event-date")?.value);
  const location = validateText($("event-location")?.value, {
    min: 1,
    max: 120,
    label: "Ort"
  });
  const tagline = validateText($("event-tagline")?.value, {
    min: 0,
    max: 160,
    label: "Tagline",
    optional: true
  });

  const checks = [
    [$("event-club"), $("event-club-error"), club],
    [$("event-name"), $("event-name-error"), name],
    [$("event-date"), $("event-date-error"), date],
    [$("event-location"), $("event-location-error"), location],
    [$("event-tagline"), $("event-tagline-error"), tagline]
  ];

  let firstInvalid = null;
  for (const [input, errorElement, result] of checks) {
    setFieldError(input, errorElement, result.error ?? "");
    if (!result.valid && !firstInvalid) firstInvalid = input;
  }
  if (firstInvalid) {
    firstInvalid.focus();
    return;
  }

  const values = {
    clubName: club.value,
    eventName: name.value,
    eventDate: date.value,
    eventLocation: location.value,
    tagline: tagline.value
  };

  const oldValue = state.eventBaseline ?? readEventForm();
  const submit = $("event-save");
  setButtonBusy(submit, true, "Wird gespeichert …");

  try {
    await update(ref(db, "config"), values);
    await writeAudit({
      action: "update",
      entity: "config",
      entityId: "event",
      oldValue,
      newValue: values
    });
    state.config = { ...state.config, ...values };
    state.eventBaseline = { ...values };
    state.eventDirty = false;
    updateEventDirtyBadge();
    updateEventPreview();
    markWriteSuccess();
  } catch (error) {
    reportWriteError(error, "Die Veranstaltungsdaten konnten nicht gespeichert werden.");
  } finally {
    setButtonBusy(submit, false);
  }
}

/* --------------------------------------------------------------------------
   Auswahl- und Reihenfolgehelfer
   -------------------------------------------------------------------------- */

function nextOrder(collection) {
  const entries = Object.values(collection ?? {});
  if (entries.length === 0) return 0;
  return Math.max(...entries.map((entry) => numberOr(entry?.order, 0))) + 1;
}

function renderGroupOptions() {
  const select = $("stand-group");
  if (!select) return;
  const previous = select.value;
  const groups = sortedGroups();
  const signature = groups.map(([id, group]) => `${id}:${group?.name ?? ""}`).join("|");

  if (select.dataset.optionsSignature !== signature) {
    clearElement(select);
    const none = createEl("option", "", "Ohne Gruppe");
    none.value = "";
    select.append(none);

    for (const [id, group] of groups) {
      const option = createEl("option", "", String(group?.name ?? "Gruppe"));
      option.value = id;
      select.append(option);
    }

    select.dataset.optionsSignature = signature;
  }

  select.value = previous && state.groups[previous] ? previous : "";
}

async function moveEntity(collection, id, direction) {
  const entries = sortByOrder(state[collection]);
  const index = entries.findIndex(([entryId]) => entryId === id);
  const target = index + direction;
  if (index < 0 || target < 0 || target >= entries.length) return;

  const ids = entries.map(([entryId]) => entryId);
  [ids[index], ids[target]] = [ids[target], ids[index]];

  const updates = {};
  ids.forEach((entryId, position) => {
    updates[`${entryId}/order`] = position;
  });

  try {
    await update(ref(db, collection), updates);
    const firstOld = numberOr(state[collection][id]?.order, index);
    const secondId = ids[index] === id ? ids[target] : ids[index];
    const secondOld = numberOr(state[collection][secondId]?.order, target);
    await Promise.all([
      writeAudit({
        action: "update",
        entity: collection === "stands" ? "stand" : collection === "shifts" ? "shift" : "group",
        entityId: id,
        oldValue: { order: firstOld },
        newValue: { order: ids.indexOf(id) }
      }),
      writeAudit({
        action: "update",
        entity: collection === "stands" ? "stand" : collection === "shifts" ? "shift" : "group",
        entityId: secondId,
        oldValue: { order: secondOld },
        newValue: { order: ids.indexOf(secondId) }
      })
    ]);
    markWriteSuccess();
  } catch (error) {
    reportWriteError(error, "Die Reihenfolge konnte nicht gespeichert werden.");
  }
}

/* --------------------------------------------------------------------------
   Stände
   -------------------------------------------------------------------------- */

function openStandEditor(id = null) {
  const form = $("stand-form");
  const stand = id ? state.stands[id] : null;
  if (id && !stand) return;

  state.editingStand = id;
  setHidden(form, false);

  const title = $("stand-form-title");
  if (title) title.textContent = id ? "Stand bearbeiten" : "Neuer Stand";
  const save = $("stand-save");
  if (save) save.textContent = id ? "Änderungen speichern" : "Stand speichern";

  const name = $("stand-name");
  const iconSelect = $("stand-icon");
  const colorSelect = $("stand-color");
  const groupSelect = $("stand-group");

  if (name) name.value = String(stand?.name ?? "");
  if (iconSelect) iconSelect.value = ICON_NAMES.has(stand?.icon) ? stand.icon : "flame";
  if (colorSelect) colorSelect.value = COLOR_KEYS.includes(stand?.color) ? stand.color : "sky";

  renderGroupOptions();
  if (groupSelect) {
    groupSelect.value = stand?.groupId && state.groups[stand.groupId] ? stand.groupId : "";
  }

  setFieldError(name, $("stand-name-error"), "");
  setFieldError(null, $("stand-form-error"), "");
  updateStandPreview();
  scrollIntoViewSoft(form);
  window.setTimeout(() => name?.focus({ preventScroll: true }), 40);
}

function closeStandEditor() {
  state.editingStand = null;
  setHidden($("stand-form"), true);
  setFieldError(null, $("stand-form-error"), "");
}

function updateStandPreview() {
  const name = normalizeWhitespace($("stand-name")?.value ?? "") || "Neuer Stand";
  const iconValue = $("stand-icon")?.value ?? "star";
  const colorValue = $("stand-color")?.value ?? "sky";
  const groupId = $("stand-group")?.value ?? "";

  const previewName = $("stand-preview-name");
  if (previewName) previewName.textContent = name;

  const previewIcon = $("stand-preview-icon");
  if (previewIcon) {
    clearElement(previewIcon);
    previewIcon.append(icon(iconValue, "icon icon-sm"));
    applyTone(previewIcon, colorValue);
  }

  const previewGroup = $("stand-preview-group");
  if (previewGroup) {
    const group = groupId ? state.groups[groupId] : null;
    previewGroup.textContent = group?.name ?? "Ohne Gruppe";
    previewGroup.className = "group-badge";
    if (group) {
      applyTone(previewGroup, group.color);
    } else {
      previewGroup.classList.add("group-badge--none");
    }
  }
}

async function handleStandSubmit(event) {
  event.preventDefault();

  const nameInput = $("stand-name");
  const name = validateText(nameInput?.value, { min: 2, max: 60, label: "Name" });
  const formError = $("stand-form-error");
  setFieldError(null, formError, "");

  if (!name.valid) {
    setFieldError(nameInput, $("stand-name-error"), name.error);
    nameInput?.focus();
    return;
  }

  const unique = isUniqueName(name.value, state.stands, {
    excludeId: state.editingStand,
    label: "Standname"
  });
  if (!unique.valid) {
    setFieldError(nameInput, $("stand-name-error"), unique.error);
    nameInput?.focus();
    return;
  }
  setFieldError(nameInput, $("stand-name-error"), "");

  const iconValue = $("stand-icon")?.value;
  const colorValue = $("stand-color")?.value;
  const groupValue = $("stand-group")?.value ?? "";
  const editedId = state.editingStand;
  const existing = editedId ? state.stands[editedId] : null;
  const id = editedId || push(ref(db, "stands")).key;

  const value = {
    name: name.value,
    icon: ICON_NAMES.has(iconValue) ? iconValue : "flame",
    color: COLOR_KEYS.includes(colorValue) ? colorValue : "sky",
    order: existing ? numberOr(existing.order, 0) : nextOrder(state.stands),
    groupId: groupValue && state.groups[groupValue] ? groupValue : null
  };

  const submit = $("stand-save");
  setButtonBusy(submit, true, "Wird gespeichert …");

  try {
    await set(ref(db, `stands/${id}`), value);
    await writeAudit({
      action: editedId ? "update" : "create",
      entity: "stand",
      entityId: id,
      oldValue: existing ?? null,
      newValue: value
    });
    markWriteSuccess();
    closeStandEditor();
  } catch (error) {
    reportWriteError(error, "Der Stand konnte nicht gespeichert werden.");
    setFieldError(null, formError, "Der Stand konnte nicht gespeichert werden. Bitte versuchen Sie es erneut.");
  } finally {
    setButtonBusy(submit, false);
  }
}

function renderStands() {
  const list = $("stands-list");
  if (!list) return;

  if (state.editingStand && !state.stands[state.editingStand]) {
    closeStandEditor();
  }

  clearElement(list);
  const entries = sortedStands();
  setHidden($("stands-empty"), entries.length > 0);

  entries.forEach(([id, stand], index) => {
    const item = createEl("li", "admin-list-item");
    item.dataset.id = id;

    const iconBox = createEl("span", "admin-list-icon");
    iconBox.append(icon(stand?.icon, "icon icon-sm"));
    applyTone(iconBox, stand?.color);

    const main = createEl("div", "admin-list-main");
    main.append(createEl("p", "admin-list-name", String(stand?.name ?? "Stand")));

    const meta = createEl("div", "admin-list-meta");
    meta.append(groupBadge(stand));
    meta.append(createEl("span", "", `Reihenfolge ${index + 1}`));
    if (totalDemandForStand(id) === 0) {
      meta.append(createEl("span", "badge badge--muted", "In keiner Schicht aktiv"));
    }
    main.append(meta);

    const actions = createEl("div", "admin-list-actions");
    const orderButtons = createEl("div", "order-buttons");

    const up = createEl("button", "icon-btn");
    up.type = "button";
    up.dataset.action = "up";
    up.dataset.id = id;
    up.disabled = index === 0;
    up.setAttribute("aria-label", `${stand?.name ?? "Stand"} nach oben verschieben`);
    up.append(uiIcon("arrow-up", "icon icon-sm"));

    const down = createEl("button", "icon-btn");
    down.type = "button";
    down.dataset.action = "down";
    down.dataset.id = id;
    down.disabled = index === entries.length - 1;
    down.setAttribute("aria-label", `${stand?.name ?? "Stand"} nach unten verschieben`);
    down.append(uiIcon("arrow-down", "icon icon-sm"));

    orderButtons.append(up, down);

    const edit = createEl("button", "icon-btn");
    edit.type = "button";
    edit.dataset.action = "edit";
    edit.dataset.id = id;
    edit.setAttribute("aria-label", `${stand?.name ?? "Stand"} bearbeiten`);
    edit.append(uiIcon("pencil", "icon icon-sm"));

    const del = createEl("button", "icon-btn icon-btn--danger");
    del.type = "button";
    del.dataset.action = "delete";
    del.dataset.id = id;
    del.setAttribute("aria-label", `${stand?.name ?? "Stand"} löschen`);
    del.append(uiIcon("trash", "icon icon-sm"));

    actions.append(orderButtons, edit, del);
    item.append(iconBox, main, actions);
    list.append(item);
  });
}

async function deleteStand(id) {
  const stand = state.stands[id];
  if (!stand) return;

  function buildCascade() {
    const demandPaths = [];
    let affectedShifts = 0;
    for (const shiftId of Object.keys(state.demand ?? {})) {
      if (isObject(state.demand[shiftId]) && id in state.demand[shiftId]) {
        demandPaths.push(`${shiftId}/${id}`);
        affectedShifts += 1;
      }
    }

    const assignmentPaths = [];
    let assignmentCount = 0;
    const assignmentAuditEntries = [];
    for (const shiftId of Object.keys(state.assignments ?? {})) {
      const slots = state.assignments?.[shiftId]?.[id];
      if (isSlotCollection(slots) && Object.keys(slots).length > 0) {
        assignmentPaths.push(`${shiftId}/${id}`);
        for (const [slotIndex, record] of Object.entries(slots)) {
          if (record === null || record === undefined) continue;
          assignmentCount += 1;
          const numericSlot = Number(slotIndex);
          assignmentAuditEntries.push({
            action: "delete",
            entity: "assignment",
            entityId: `${shiftId}/${id}/${slotIndex}`,
            shiftId,
            standId: id,
            slotIndex: Number.isInteger(numericSlot) ? numericSlot : null,
            oldValue: record,
            newValue: null
          });
        }
      }
    }

    return { demandPaths, affectedShifts, assignmentPaths, assignmentCount, assignmentAuditEntries };
  }

  const initialCascade = buildCascade();

  await confirmAction({
    title: "Stand löschen?",
    message: [
      `Der Stand „${stand.name ?? "Stand"}“ wird endgültig gelöscht.`,
      `Dabei werden der Bedarf in ${initialCascade.affectedShifts} ${initialCascade.affectedShifts === 1 ? "Schicht" : "Schichten"} und ${initialCascade.assignmentCount} ${initialCascade.assignmentCount === 1 ? "Helfer-Eintrag" : "Helfer-Einträge"} entfernt.`,
      "Die übrigen Stände, Schichten und Gruppen bleiben unverändert."
    ],
    confirmLabel: "Stand löschen",
    danger: true,
    onConfirm: async () => {
      try {
        const fresh = buildCascade();
        const updates = { [`stands/${id}`]: null };
        for (const path of fresh.demandPaths) updates[`demand/${path}`] = null;
        for (const path of fresh.assignmentPaths) updates[`assignments/${path}`] = null;
        await update(ref(db), updates);

        await writeAudit({
          action: "delete",
          entity: "stand",
          entityId: id,
          oldValue: stand,
          newValue: null
        });
        await Promise.all(fresh.assignmentAuditEntries.map((entry) => writeAudit(entry)));

        markWriteSuccess();
        if (state.editingStand === id) closeStandEditor();
      } catch (error) {
        reportWriteError(error, "Der Stand konnte nicht vollständig gelöscht werden.");
        throw new Error(
          "Der Stand konnte nicht vollständig gelöscht werden. Bitte versuchen Sie es erneut und nutzen Sie anschließend die Datenprüfung."
        );
      }
    }
  });
}

/* --------------------------------------------------------------------------
   Schichten
   -------------------------------------------------------------------------- */

function openShiftEditor(id = null) {
  const form = $("shift-form");
  const shift = id ? state.shifts[id] : null;
  if (id && !shift) return;

  state.editingShift = id;
  setHidden(form, false);

  const title = $("shift-form-title");
  if (title) title.textContent = id ? "Schicht bearbeiten" : "Neue Schicht";
  const save = $("shift-save");
  if (save) save.textContent = id ? "Änderungen speichern" : "Schicht speichern";

  const name = $("shift-name");
  if (name) name.value = String(shift?.name ?? "");
  if ($("shift-start")) $("shift-start").value = String(shift?.start ?? "");
  if ($("shift-end")) $("shift-end").value = String(shift?.end ?? "");

  for (const field of ["shift-name", "shift-start", "shift-end"]) {
    setFieldError($(field), $(`${field}-error`), "");
  }
  setFieldError(null, $("shift-form-error"), "");
  updateShiftOverlapWarning();
  scrollIntoViewSoft(form);
  window.setTimeout(() => name?.focus({ preventScroll: true }), 40);
}

function closeShiftEditor() {
  state.editingShift = null;
  setHidden($("shift-form"), true);
  setHidden($("shift-overlap-warning"), true);
  setFieldError(null, $("shift-form-error"), "");
}

function updateShiftOverlapWarning() {
  const warning = $("shift-overlap-warning");
  if (!warning) return;

  const start = $("shift-start")?.value ?? "";
  const end = $("shift-end")?.value ?? "";
  const timesValid = validateShiftTimes(start, end).valid;
  if (!timesValid) {
    warning.hidden = true;
    return;
  }

  const overlaps = sortedShifts().some(([id, shift]) => {
    if (id === state.editingShift) return false;
    return shiftsOverlap({ start, end }, shift);
  });

  warning.hidden = !overlaps;
}

async function handleShiftSubmit(event) {
  event.preventDefault();

  const nameInput = $("shift-name");
  const startInput = $("shift-start");
  const endInput = $("shift-end");
  const name = validateText(nameInput?.value, { min: 2, max: 60, label: "Name" });
  const startValue = String(startInput?.value ?? "").trim();
  const endValue = String(endInput?.value ?? "").trim();
  const hasTimes = Boolean(startValue || endValue);
  const times = hasTimes ? validateShiftTimes(startValue, endValue) : { valid: true, error: "" };

  let startError = "";
  let endError = "";
  if (!times.valid) {
    if (!startValue) startError = "Bitte geben Sie auch eine Startzeit an.";
    else if (!isValidTime(startValue)) {
      startError = "Bitte geben Sie eine gültige Startzeit im Format HH:MM an.";
    } else if (!endValue) endError = "Bitte geben Sie auch eine Endzeit an.";
    else if (!isValidTime(endValue)) {
      endError = "Bitte geben Sie eine gültige Endzeit im Format HH:MM an.";
    } else endError = times.error;
  }

  setFieldError(nameInput, $("shift-name-error"), name.valid ? "" : name.error);
  setFieldError(startInput, $("shift-start-error"), startError);
  setFieldError(endInput, $("shift-end-error"), endError);
  setFieldError(null, $("shift-form-error"), "");

  if (!name.valid || !times.valid) {
    (name.valid ? (startError ? startInput : endInput) : nameInput)?.focus();
    return;
  }

  const editedId = state.editingShift;
  const existing = editedId ? state.shifts[editedId] : null;
  const id = editedId || push(ref(db, "shifts")).key;
  const value = {
    name: name.value,
    start: startValue,
    end: endValue,
    order: existing ? numberOr(existing.order, 0) : nextOrder(state.shifts)
  };

  const submit = $("shift-save");
  setButtonBusy(submit, true, "Wird gespeichert …");

  try {
    await set(ref(db, `shifts/${id}`), value);
    await writeAudit({
      action: editedId ? "update" : "create",
      entity: "shift",
      entityId: id,
      oldValue: existing ?? null,
      newValue: value
    });
    markWriteSuccess();
    closeShiftEditor();
  } catch (error) {
    reportWriteError(error, "Die Schicht konnte nicht gespeichert werden.");
    setFieldError(null, $("shift-form-error"), "Die Schicht konnte nicht gespeichert werden. Bitte versuchen Sie es erneut.");
  } finally {
    setButtonBusy(submit, false);
  }
}

function renderShifts() {
  const list = $("shifts-list");
  if (!list) return;

  if (state.editingShift && !state.shifts[state.editingShift]) {
    closeShiftEditor();
  }

  clearElement(list);
  const entries = sortedShifts();
  setHidden($("shifts-empty"), entries.length > 0);

  entries.forEach(([id, shift], index) => {
    const item = createEl("li", "admin-list-item");
    item.dataset.id = id;

    const iconBox = createEl("span", "admin-list-icon");
    iconBox.append(uiIcon("clock", "icon icon-sm"));
    applyTone(iconBox, "sky");

    const main = createEl("div", "admin-list-main");
    main.append(createEl("p", "admin-list-name", String(shift?.name ?? "Schicht")));

    const meta = createEl("div", "admin-list-meta");
    const timeLabel = formatTimeRange(shift?.start, shift?.end);
    if (timeLabel) meta.append(createEl("span", "", timeLabel));
    meta.append(createEl("span", "", `Reihenfolge ${index + 1}`));
    main.append(meta);

    const actions = createEl("div", "admin-list-actions");
    const orderButtons = createEl("div", "order-buttons");

    const up = createEl("button", "icon-btn");
    up.type = "button";
    up.dataset.action = "up";
    up.dataset.id = id;
    up.disabled = index === 0;
    up.setAttribute("aria-label", `${shift?.name ?? "Schicht"} nach oben verschieben`);
    up.append(uiIcon("arrow-up", "icon icon-sm"));

    const down = createEl("button", "icon-btn");
    down.type = "button";
    down.dataset.action = "down";
    down.dataset.id = id;
    down.disabled = index === entries.length - 1;
    down.setAttribute("aria-label", `${shift?.name ?? "Schicht"} nach unten verschieben`);
    down.append(uiIcon("arrow-down", "icon icon-sm"));

    orderButtons.append(up, down);

    const edit = createEl("button", "icon-btn");
    edit.type = "button";
    edit.dataset.action = "edit";
    edit.dataset.id = id;
    edit.setAttribute("aria-label", `${shift?.name ?? "Schicht"} bearbeiten`);
    edit.append(uiIcon("pencil", "icon icon-sm"));

    const del = createEl("button", "icon-btn icon-btn--danger");
    del.type = "button";
    del.dataset.action = "delete";
    del.dataset.id = id;
    del.setAttribute("aria-label", `${shift?.name ?? "Schicht"} löschen`);
    del.append(uiIcon("trash", "icon icon-sm"));

    actions.append(orderButtons, edit, del);
    item.append(iconBox, main, actions);
    list.append(item);
  });
}

async function deleteShift(id) {
  const shift = state.shifts[id];
  if (!shift) return;
  const assignmentCount = countShiftAssignments(id);
  const hasDemand = Boolean(state.demand?.[id]);

  function buildAssignmentAuditEntries() {
    const entries = [];
    for (const [standId, slots] of Object.entries(state.assignments?.[id] ?? {})) {
      if (!isSlotCollection(slots)) continue;
      for (const [slotIndex, record] of Object.entries(slots)) {
        if (record === null || record === undefined) continue;
        const numericSlot = Number(slotIndex);
        entries.push({
          action: "delete",
          entity: "assignment",
          entityId: `${id}/${standId}/${slotIndex}`,
          shiftId: id,
          standId,
          slotIndex: Number.isInteger(numericSlot) ? numericSlot : null,
          oldValue: record,
          newValue: null
        });
      }
    }
    return entries;
  }

  await confirmAction({
    title: "Schicht löschen?",
    message: [
      `Die Schicht „${shift.name ?? "Schicht"}“ wird endgültig gelöscht.`,
      `Dabei werden ${assignmentCount} ${assignmentCount === 1 ? "Helfer-Eintrag" : "Helfer-Einträge"} entfernt${hasDemand ? " und der zugehörige Bedarf gelöscht" : ""}.`,
      "Die übrigen Schichten, Stände und Gruppen bleiben unverändert."
    ],
    confirmLabel: "Schicht löschen",
    danger: true,
    onConfirm: async () => {
      try {
        const freshAuditEntries = buildAssignmentAuditEntries();
        await update(ref(db), {
          [`shifts/${id}`]: null,
          [`demand/${id}`]: null,
          [`assignments/${id}`]: null
        });

        await writeAudit({
          action: "delete",
          entity: "shift",
          entityId: id,
          oldValue: shift,
          newValue: null
        });
        await Promise.all(freshAuditEntries.map((entry) => writeAudit(entry)));

        markWriteSuccess();
        if (state.editingShift === id) closeShiftEditor();
      } catch (error) {
        reportWriteError(error, "Die Schicht konnte nicht vollständig gelöscht werden.");
        throw new Error(
          "Die Schicht konnte nicht vollständig gelöscht werden. Bitte versuchen Sie es erneut und nutzen Sie anschließend die Datenprüfung."
        );
      }
    }
  });
}

/* --------------------------------------------------------------------------
   Gruppen
   -------------------------------------------------------------------------- */

function openGroupEditor(id = null) {
  const form = $("group-form");
  const group = id ? state.groups[id] : null;
  if (id && !group) return;

  state.editingGroup = id;
  setHidden(form, false);

  const title = $("group-form-title");
  if (title) title.textContent = id ? "Gruppe bearbeiten" : "Neue Gruppe";
  const save = $("group-save");
  if (save) save.textContent = id ? "Änderungen speichern" : "Gruppe speichern";

  const name = $("group-name");
  if (name) name.value = String(group?.name ?? "");
  const color = $("group-color");
  if (color) color.value = COLOR_KEYS.includes(group?.color) ? group.color : "amber";

  setFieldError(name, $("group-name-error"), "");
  setFieldError(null, $("group-form-error"), "");
  updateGroupPreview();
  scrollIntoViewSoft(form);
  window.setTimeout(() => name?.focus({ preventScroll: true }), 40);
}

function closeGroupEditor() {
  state.editingGroup = null;
  setHidden($("group-form"), true);
  setFieldError(null, $("group-form-error"), "");
}

function updateGroupPreview() {
  const preview = $("group-preview");
  if (!preview) return;
  const name = normalizeWhitespace($("group-name")?.value ?? "") || "Neue Gruppe";
  const color = $("group-color")?.value ?? "amber";
  preview.textContent = name;
  preview.className = "group-badge";
  applyTone(preview, color);
}

async function handleGroupSubmit(event) {
  event.preventDefault();

  const nameInput = $("group-name");
  const name = validateText(nameInput?.value, { min: 2, max: 40, label: "Name" });
  setFieldError(null, $("group-form-error"), "");

  if (!name.valid) {
    setFieldError(nameInput, $("group-name-error"), name.error);
    nameInput?.focus();
    return;
  }

  const unique = isUniqueName(name.value, state.groups, {
    excludeId: state.editingGroup,
    label: "Gruppenname"
  });
  if (!unique.valid) {
    setFieldError(nameInput, $("group-name-error"), unique.error);
    nameInput?.focus();
    return;
  }
  setFieldError(nameInput, $("group-name-error"), "");

  const colorValue = $("group-color")?.value;
  const editedId = state.editingGroup;
  const existing = editedId ? state.groups[editedId] : null;
  const id = editedId || push(ref(db, "groups")).key;
  const value = {
    name: name.value,
    color: COLOR_KEYS.includes(colorValue) ? colorValue : "amber",
    order: existing ? numberOr(existing.order, 0) : nextOrder(state.groups)
  };

  const submit = $("group-save");
  setButtonBusy(submit, true, "Wird gespeichert …");

  try {
    await set(ref(db, `groups/${id}`), value);
    await writeAudit({
      action: editedId ? "update" : "create",
      entity: "group",
      entityId: id,
      oldValue: existing ?? null,
      newValue: value
    });
    markWriteSuccess();
    closeGroupEditor();
  } catch (error) {
    reportWriteError(error, "Die Gruppe konnte nicht gespeichert werden.");
    setFieldError(null, $("group-form-error"), "Die Gruppe konnte nicht gespeichert werden. Bitte versuchen Sie es erneut.");
  } finally {
    setButtonBusy(submit, false);
  }
}

function renderGroups() {
  const list = $("groups-list");
  if (!list) return;

  if (state.editingGroup && !state.groups[state.editingGroup]) {
    closeGroupEditor();
  }

  clearElement(list);
  const entries = sortedGroups();
  setHidden($("groups-empty"), entries.length > 0);

  entries.forEach(([id, group], index) => {
    const item = createEl("li", "admin-list-item");
    item.dataset.id = id;

    const iconBox = createEl("span", "admin-list-icon");
    iconBox.append(uiIcon("users", "icon icon-sm"));
    applyTone(iconBox, group?.color);

    const main = createEl("div", "admin-list-main");
    main.append(createEl("p", "admin-list-name", String(group?.name ?? "Gruppe")));

    const meta = createEl("div", "admin-list-meta");
    const colorLabel = COLORS[group?.color]?.label ?? group?.color ?? "Grau";
    meta.append(createEl("span", "", `Farbe: ${colorLabel}`));
    meta.append(createEl("span", "", `Reihenfolge ${index + 1}`));
    const assignedStands = Object.values(state.stands).filter(
      (stand) => stand?.groupId === id
    ).length;
    if (assignedStands > 0) {
      meta.append(
        createEl(
          "span",
          "",
          `${assignedStands} ${assignedStands === 1 ? "Stand" : "Stände"}`
        )
      );
    }
    main.append(meta);

    const actions = createEl("div", "admin-list-actions");
    const orderButtons = createEl("div", "order-buttons");

    const up = createEl("button", "icon-btn");
    up.type = "button";
    up.dataset.action = "up";
    up.dataset.id = id;
    up.disabled = index === 0;
    up.setAttribute("aria-label", `${group?.name ?? "Gruppe"} nach oben verschieben`);
    up.append(uiIcon("arrow-up", "icon icon-sm"));

    const down = createEl("button", "icon-btn");
    down.type = "button";
    down.dataset.action = "down";
    down.dataset.id = id;
    down.disabled = index === entries.length - 1;
    down.setAttribute("aria-label", `${group?.name ?? "Gruppe"} nach unten verschieben`);
    down.append(uiIcon("arrow-down", "icon icon-sm"));

    orderButtons.append(up, down);

    const edit = createEl("button", "icon-btn");
    edit.type = "button";
    edit.dataset.action = "edit";
    edit.dataset.id = id;
    edit.setAttribute("aria-label", `${group?.name ?? "Gruppe"} bearbeiten`);
    edit.append(uiIcon("pencil", "icon icon-sm"));

    const del = createEl("button", "icon-btn icon-btn--danger");
    del.type = "button";
    del.dataset.action = "delete";
    del.dataset.id = id;
    del.setAttribute("aria-label", `${group?.name ?? "Gruppe"} löschen`);
    del.append(uiIcon("trash", "icon icon-sm"));

    actions.append(orderButtons, edit, del);
    item.append(iconBox, main, actions);
    list.append(item);
  });
}

async function deleteGroup(id) {
  const group = state.groups[id];
  if (!group) return;

  function buildAffectedStands() {
    return Object.entries(state.stands)
      .filter(([, stand]) => stand?.groupId === id)
      .map(([standId, stand]) => ({ standId, stand }));
  }

  const affectedStands = buildAffectedStands();

  await confirmAction({
    title: "Gruppe löschen?",
    message: [
      `Die Gruppe „${group.name ?? "Gruppe"}“ wird endgültig gelöscht.`,
      affectedStands.length > 0
        ? `${affectedStands.length} ${affectedStands.length === 1 ? "Stand wird" : "Stände werden"} auf „Ohne Gruppe“ gesetzt. Helfer-Einträge bleiben erhalten.`
        : "Der Gruppe sind keine Stände zugeordnet.",
      "Die übrigen Gruppen und alle Helfer-Einträge bleiben unverändert."
    ],
    confirmLabel: "Gruppe löschen",
    danger: true,
    onConfirm: async () => {
      try {
        const freshAffectedStands = buildAffectedStands();
        const updates = { [`groups/${id}`]: null };
        for (const { standId } of freshAffectedStands) {
          updates[`stands/${standId}/groupId`] = null;
        }
        await update(ref(db), updates);

        await writeAudit({
          action: "delete",
          entity: "group",
          entityId: id,
          oldValue: group,
          newValue: null
        });

        markWriteSuccess();
        if (state.editingGroup === id) closeGroupEditor();
      } catch (error) {
        reportWriteError(error, "Die Gruppe konnte nicht vollständig gelöscht werden.");
        throw new Error(
          "Die Gruppe konnte nicht vollständig gelöscht werden. Bitte versuchen Sie es erneut und nutzen Sie anschließend die Datenprüfung."
        );
      }
    }
  });
}

/* --------------------------------------------------------------------------
   Bedarfsmatrix
   -------------------------------------------------------------------------- */

function cloneData(value) {
  if (typeof structuredClone === "function") {
    try {
      return structuredClone(value);
    } catch {
      /* fallback */
    }
  }
  return JSON.parse(JSON.stringify(value ?? null));
}

function hasDemandMatrix() {
  return sortedShifts().length > 0 && sortedStands().length > 0;
}

function draftValue(shiftId, standId) {
  const value = state.demandDraft?.[shiftId]?.[standId];
  return value === undefined || value === null ? "0" : String(value);
}

function syncDemandDraft() {
  const previous = state.demandDraft ?? {};
  const previousEdited = state.demandEdited ?? {};
  const next = {};
  const nextEdited = {};

  for (const [shiftId] of sortedShifts()) {
    next[shiftId] = {};
    nextEdited[shiftId] = {};
    for (const [standId] of sortedStands()) {
      const saved = String(getDemandValue(shiftId, standId));
      const previousValue = previous?.[shiftId]?.[standId];
      const edited = state.demandDirty && Boolean(previousEdited?.[shiftId]?.[standId]);
      next[shiftId][standId] =
        edited && previousValue !== undefined ? String(previousValue) : saved;
      nextEdited[shiftId][standId] = edited;
    }
  }

  state.demandDraft = next;
  state.demandEdited = nextEdited;
  if (!state.demandDirty) state.demandShowErrors = false;
  updateDemandDirtyState();
}

function updateDemandDirtyState() {
  let dirty = false;
  for (const [shiftId, stands] of Object.entries(state.demandDraft ?? {})) {
    for (const [standId, raw] of Object.entries(stands ?? {})) {
      if (String(raw) !== String(getDemandValue(shiftId, standId))) {
        dirty = true;
        break;
      }
    }
    if (dirty) break;
  }
  state.demandDirty = dirty;
  updateDemandToolbar();
}

function updateDemandToolbar() {
  const save = $("demand-save");
  const badge = $("demand-dirty");
  const reset = $("demand-reset-all");
  const available = hasDemandMatrix() && Object.keys(state.shifts).length > 0;
  if (save) save.disabled = !available || !state.demandDirty;
  if (reset) reset.disabled = !available;
  if (badge) badge.hidden = !state.demandDirty;
}

function demandInputSelector(shiftId, standId) {
  return `[data-demand-input][data-shift-id="${CSS.escape(shiftId)}"][data-stand-id="${CSS.escape(standId)}"]`;
}

function updateDemandInputStyles() {
  for (const input of qsa("[data-demand-input]")) {
    const raw = input.value;
    const valid = validateDemand(raw).valid;
    const saved = String(getDemandValue(input.dataset.shiftId, input.dataset.standId));
    input.classList.toggle("is-dirty", raw !== saved);
    input.classList.toggle(
      "is-invalid",
      state.demandShowErrors ? !valid : raw !== "" && !valid
    );
  }
}

function createStandIcon(stand, className = "stand-icon") {
  const box = createEl("span", className);
  box.append(icon(stand?.icon, "icon icon-sm"));
  applyTone(box, stand?.color);
  return box;
}

function renderDemand() {
  const content = $("demand-content");
  const empty = $("demand-empty");
  const thead = $("demand-thead");
  const tbody = $("demand-tbody");
  const cards = $("demand-cards");
  if (!content || !empty || !thead || !tbody || !cards) return;

  const shifts = sortedShifts();
  const stands = sortedStands();
  const available = shifts.length > 0 && stands.length > 0;

  setHidden(empty, available);
  setHidden(content, !available);
  updateDemandToolbar();

  if (!available) {
    clearElement(thead);
    clearElement(tbody);
    clearElement(cards);
    const error = $("demand-error");
    if (error) {
      error.hidden = true;
      error.textContent = "";
    }
    return;
  }

  const activeDemandInput =
    document.activeElement?.dataset?.demandInput &&
    content.contains(document.activeElement)
      ? document.activeElement
      : null;
  const demandFocus = activeDemandInput
    ? {
        shiftId: activeDemandInput.dataset.shiftId,
        standId: activeDemandInput.dataset.standId,
        selectionStart:
          typeof activeDemandInput.selectionStart === "number"
            ? activeDemandInput.selectionStart
            : null
      }
    : null;

  clearElement(thead);
  clearElement(tbody);
  clearElement(cards);

  const headRow = createEl("tr");
  const corner = createEl("th", "", "Stand");
  corner.scope = "col";
  headRow.append(corner);

  for (const [, shift] of shifts) {
    const cell = createEl("th");
    cell.scope = "col";
    cell.append(document.createTextNode(String(shift?.name ?? "Schicht")));
    const timeLabel = formatTimeRange(shift?.start, shift?.end);
    if (timeLabel) cell.append(createEl("span", "", timeLabel));
    headRow.append(cell);
  }
  thead.append(headRow);

  for (const [standId, stand] of stands) {
    const row = createEl("tr");
    const labelCell = createEl("td");
    const label = createEl("div", "row-label");
    label.append(createStandIcon(stand));
    label.append(createEl("span", "", String(stand?.name ?? "Stand")));
    label.append(groupBadge(stand, { className: "group-badge" }));
    labelCell.append(label);
    row.append(labelCell);

    for (const [shiftId, shift] of shifts) {
      const cell = createEl("td");
      const input = createEl("input");
      input.type = "number";
      input.min = "0";
      input.max = "20";
      input.step = "1";
      input.inputMode = "numeric";
      input.value = draftValue(shiftId, standId);
      input.dataset.demandInput = "true";
      input.dataset.shiftId = shiftId;
      input.dataset.standId = standId;
      input.setAttribute(
        "aria-label",
        `Bedarf für ${stand?.name ?? "Stand"} in ${shift?.name ?? "Schicht"}`
      );
      cell.append(input);
      row.append(cell);
    }
    tbody.append(row);
  }

  for (const [shiftId, shift] of shifts) {
    const card = createEl("div", "demand-card");
    card.append(createEl("h3", "", String(shift?.name ?? "Schicht")));
    const timeLabel = formatTimeRange(shift?.start, shift?.end);
    if (timeLabel) card.append(createEl("p", "", timeLabel));

    for (const [standId, stand] of stands) {
      const row = createEl("label", "demand-row");
      const label = createEl("span", "demand-row-label");
      label.append(createStandIcon(stand));
      label.append(document.createTextNode(String(stand?.name ?? "Stand")));
      row.append(label);

      const input = createEl("input");
      input.type = "number";
      input.min = "0";
      input.max = "20";
      input.step = "1";
      input.inputMode = "numeric";
      input.value = draftValue(shiftId, standId);
      input.dataset.demandInput = "true";
      input.dataset.shiftId = shiftId;
      input.dataset.standId = standId;
      input.setAttribute(
        "aria-label",
        `Bedarf für ${stand?.name ?? "Stand"} in ${shift?.name ?? "Schicht"}`
      );
      row.append(input);
      card.append(row);
    }
    cards.append(card);
  }

  updateDemandInputStyles();

  if (demandFocus) {
    const candidates = qsa(demandInputSelector(demandFocus.shiftId, demandFocus.standId));
    const target = candidates.find((element) => element.offsetParent !== null) ?? candidates[0];
    if (target) {
      target.focus({ preventScroll: true });
      if (demandFocus.selectionStart !== null) {
        try {
          target.setSelectionRange(demandFocus.selectionStart, demandFocus.selectionStart);
        } catch {
          /* Auswahlposition ist optional. */
        }
      }
    }
  }
}

function handleDemandInput(event) {
  const input = event.target.closest("[data-demand-input]");
  if (!input) return;

  const { shiftId, standId } = input.dataset;
  if (!state.demandDraft[shiftId]) state.demandDraft[shiftId] = {};
  state.demandDraft[shiftId][standId] = input.value;
  if (!state.demandEdited?.[shiftId]) state.demandEdited[shiftId] = {};
  state.demandEdited[shiftId][standId] = true;

  for (const twin of qsa(demandInputSelector(shiftId, standId))) {
    if (twin !== input) twin.value = input.value;
  }

  const error = $("demand-error");
  if (error) {
    error.hidden = true;
    error.textContent = "";
  }
  state.demandShowErrors = false;

  updateDemandDirtyState();
  updateDemandInputStyles();
}

function resetDemandDraftToZero() {
  for (const input of qsa("[data-demand-input]")) {
    input.value = "0";
    const { shiftId, standId } = input.dataset;
    if (!state.demandDraft[shiftId]) state.demandDraft[shiftId] = {};
    state.demandDraft[shiftId][standId] = "0";
    if (!state.demandEdited?.[shiftId]) state.demandEdited[shiftId] = {};
    state.demandEdited[shiftId][standId] = true;
  }
  state.demandShowErrors = false;
  const error = $("demand-error");
  if (error) {
    error.hidden = true;
    error.textContent = "";
  }
  updateDemandDirtyState();
  updateDemandInputStyles();
}

function validateDemandDraft() {
  const values = {};
  let firstInvalid = null;
  let invalidCount = 0;

  state.demandShowErrors = true;

  for (const [shiftId, stands] of Object.entries(state.demandDraft ?? {})) {
    values[shiftId] = {};
    for (const [standId, raw] of Object.entries(stands ?? {})) {
      const result = validateDemand(raw);
      values[shiftId][standId] = result.valid ? result.value : 0;
      if (!result.valid) {
        invalidCount += 1;
        if (!firstInvalid) {
          const candidates = qsa(demandInputSelector(shiftId, standId));
          firstInvalid =
            candidates.find((element) => element.offsetParent !== null) ?? candidates[0] ?? null;
        }
      }
    }
  }

  updateDemandInputStyles();

  const error = $("demand-error");
  if (error) {
    if (invalidCount > 0) {
      error.textContent = `Bitte korrigieren Sie ${invalidCount === 1 ? "das markierte Feld" : `die ${invalidCount} markierten Felder`}. Der Bedarf muss eine ganze Zahl zwischen 0 und 20 sein.`;
      error.hidden = false;
    } else {
      error.hidden = true;
      error.textContent = "";
    }
  }

  if (firstInvalid) firstInvalid.focus();
  return { valid: invalidCount === 0, values };
}

function collectDemandReductions(values) {
  const reductions = [];

  for (const [shiftId, stands] of Object.entries(values ?? {})) {
    for (const [standId, newDemand] of Object.entries(stands ?? {})) {
      const oldDemand = getDemandValue(shiftId, standId);
      if (newDemand >= oldDemand) continue;

      const entries = Object.entries(assignmentSlots(shiftId, standId))
        .filter(([index, record]) => {
          if (record === null || record === undefined) return false;
          const slot = Number(index);
          return Number.isInteger(slot) && slot >= 0 && slot >= newDemand;
        })
        .map(([index, record]) => ({
          slotIndex: Number(index),
          record,
          name: isObject(record) && typeof record.name === "string" ? record.name : ""
        }))
        .sort((a, b) => a.slotIndex - b.slotIndex);

      if (entries.length > 0) {
        reductions.push({ shiftId, standId, oldDemand, newDemand, entries });
      }
    }
  }

  return reductions;
}

function demandReductionMessage(reductions) {
  const lines = [];
  let total = 0;

  for (const reduction of reductions) {
    const shift = state.shifts[reduction.shiftId];
    const stand = state.stands[reduction.standId];
    total += reduction.entries.length;
    const names = reduction.entries
      .slice(0, 4)
      .map((entry) => entry.name || "unbenannt")
      .join(", ");
    const more = reduction.entries.length > 4 ? ` und ${reduction.entries.length - 4} weitere` : "";
    lines.push(
      `${shift?.name ?? "Schicht"} · ${stand?.name ?? "Stand"}: ${reduction.entries.length} ${reduction.entries.length === 1 ? "Eintrag wird" : "Einträge werden"} gelöscht (${names}${more}).`
    );
  }

  return [
    `Durch die Verringerung des Bedarfs werden insgesamt ${total} ${total === 1 ? "Helfer-Eintrag" : "Helfer-Einträge"} gelöscht:`,
    ...lines,
    "Diese Einträge sind danach endgültig entfernt. Bitte prüfen Sie die betroffenen Plätze vor dem Speichern."
  ];
}

async function handleDemandSave() {
  if (state.demandDirty === false) return;

  const validation = validateDemandDraft();
  if (!validation.valid) return;

  const reductions = collectDemandReductions(validation.values);
  if (reductions.length > 0) {
    const confirmed = await confirmAction({
      title: "Bedarf reduzieren?",
      message: demandReductionMessage(reductions),
      confirmLabel: "Bedarf speichern",
      danger: true
    });
    if (!confirmed) return;
  }

  const freshReductions = collectDemandReductions(validation.values);

  const button = $("demand-save");
  setButtonBusy(button, true, "Wird gespeichert …");

  const demandUpdates = {};
  const assignmentUpdates = {};
  const auditEntries = [];

  for (const [shiftId, stands] of Object.entries(validation.values)) {
    for (const [standId, newDemand] of Object.entries(stands)) {
      demandUpdates[`${shiftId}/${standId}`] = newDemand;
      const oldDemand = getDemandValue(shiftId, standId);
      if (oldDemand !== newDemand) {
        auditEntries.push({
          action: "update",
          entity: "demand",
          entityId: `${shiftId}/${standId}`,
          shiftId,
          standId,
          oldValue: { demand: oldDemand },
          newValue: { demand: newDemand }
        });
      }
    }
  }

  for (const reduction of freshReductions) {
    for (const entry of reduction.entries) {
      assignmentUpdates[`${reduction.shiftId}/${reduction.standId}/${entry.slotIndex}`] = null;
      auditEntries.push({
        action: "delete",
        entity: "assignment",
        entityId: `${reduction.shiftId}/${reduction.standId}/${entry.slotIndex}`,
        shiftId: reduction.shiftId,
        standId: reduction.standId,
        slotIndex: entry.slotIndex,
        oldValue: entry.record,
        newValue: null
      });
    }
  }

  try {
    const rootUpdates = {};
    for (const [path, value] of Object.entries(demandUpdates)) {
      rootUpdates[`demand/${path}`] = value;
    }
    for (const path of Object.keys(assignmentUpdates)) {
      rootUpdates[`assignments/${path}`] = null;
    }
    await update(ref(db), rootUpdates);

    await Promise.all(auditEntries.map((entry) => writeAudit(entry)));

    const nextDemand = cloneData(state.demand) ?? {};
    for (const [shiftId, stands] of Object.entries(validation.values)) {
      nextDemand[shiftId] = { ...(isObject(nextDemand[shiftId]) ? nextDemand[shiftId] : {}), ...stands };
    }
    state.demand = nextDemand;

    if (Object.keys(assignmentUpdates).length > 0) {
      const nextAssignments = cloneData(state.assignments) ?? {};
      for (const path of Object.keys(assignmentUpdates)) {
        const [shiftId, standId, slotIndex] = path.split("/");
        if (nextAssignments?.[shiftId]?.[standId]) {
          delete nextAssignments[shiftId][standId][slotIndex];
        }
      }
      state.assignments = nextAssignments;
    }

    state.demandDirty = false;
    state.demandEdited = {};
    state.demandShowErrors = false;
    syncDemandDraft();
    renderDemand();
    markWriteSuccess();
  } catch (error) {
    reportWriteError(error, "Der Bedarf konnte nicht vollständig gespeichert werden.");
  } finally {
    setButtonBusy(button, false);
    updateDemandToolbar();
  }
}

/* --------------------------------------------------------------------------
   Übersicht und Datenprüfung
   -------------------------------------------------------------------------- */

function renderDashboard() {
  const stats = statsForData();
  const setText = (id, value) => {
    const element = $(id);
    if (element) element.textContent = String(value);
  };

  setText("stat-stands", Object.keys(state.stands).length);
  setText("stat-shifts", Object.keys(state.shifts).length);
  setText("stat-groups", Object.keys(state.groups).length);
  setText("stat-filled", stats.filled);
  setText("stat-free", stats.missing);

  const needsOnboarding =
    !state.configLoaded ||
    Object.keys(state.stands).length === 0 ||
    Object.keys(state.shifts).length === 0 ||
    !state.config.clubName ||
    !state.config.eventName ||
    !state.config.eventDate ||
    !state.config.eventLocation;
  setHidden($("dashboard-onboarding"), !needsOnboarding);

  const issues = collectIntegrityIssues();
  const warningPanel = $("dashboard-warnings");
  const warningText = $("dashboard-warning-text");

  if (issues.total === 0) {
    setHidden(warningPanel, true);
    if (warningText) warningText.textContent = "";
  } else {
    setHidden(warningPanel, false);
    if (warningText) {
      const parts = [];
      if (issues.assignmentPaths.length > 0) {
        parts.push(
          `${issues.assignmentPaths.length} verwaiste oder ungültige ${issues.assignmentPaths.length === 1 ? "Helfer-Eintrag" : "Helfer-Einträge"}`
        );
      }
      if (issues.demandPaths.length > 0) {
        parts.push(
          `${issues.demandPaths.length} ungültige ${issues.demandPaths.length === 1 ? "Bedarfseintrag" : "Bedarfseinträge"}`
        );
      }
      if (issues.standGroupPaths.length > 0) {
        parts.push(
          `${issues.standGroupPaths.length} ungültige ${issues.standGroupPaths.length === 1 ? "Gruppenverweis" : "Gruppenverweise"}`
        );
      }
      warningText.textContent = `${issues.total} ${issues.total === 1 ? "Auffälligkeit" : "Auffälligkeiten"} gefunden: ${parts.join(", ")}. Die Datenprüfung kann die betroffenen Einträge bereinigen.`;
    }
  }

  renderWriteWarning();
}

function collectIntegrityIssues() {
  if (!dataReady()) {
    return { assignmentPaths: [], demandPaths: [], standGroupPaths: [], total: 0 };
  }

  const assignmentPaths = [];
  const demandPaths = [];
  const standGroupPaths = [];

  for (const [shiftId, stands] of Object.entries(state.assignments ?? {})) {
    if (!state.shifts[shiftId]) {
      assignmentPaths.push(shiftId);
      continue;
    }
    if (!isObject(stands)) {
      assignmentPaths.push(shiftId);
      continue;
    }

    for (const [standId, slots] of Object.entries(stands)) {
      if (!state.stands[standId]) {
        assignmentPaths.push(`${shiftId}/${standId}`);
        continue;
      }
      if (!isSlotCollection(slots)) {
        assignmentPaths.push(`${shiftId}/${standId}`);
        continue;
      }
      const demand = getDemandValue(shiftId, standId);
      for (const [index, record] of Object.entries(slots)) {
        const slot = Number(index);
        const validRecord =
          isObject(record) &&
          typeof record.name === "string" &&
          record.name.trim().length >= 2 &&
          record.name.trim().length <= 60 &&
          Number.isFinite(Number(record.createdAt)) &&
          Number.isFinite(Number(record.updatedAt));
        if (!Number.isInteger(slot) || slot < 0 || slot >= demand || !validRecord) {
          assignmentPaths.push(`${shiftId}/${standId}/${index}`);
        }
      }
    }
  }

  for (const [shiftId, stands] of Object.entries(state.demand ?? {})) {
    if (!state.shifts[shiftId]) {
      demandPaths.push(shiftId);
      continue;
    }
    if (!isObject(stands)) {
      demandPaths.push(shiftId);
      continue;
    }
    for (const [standId, value] of Object.entries(stands)) {
      const number = Number(value);
      if (
        !state.stands[standId] ||
        !Number.isInteger(number) ||
        number < 0 ||
        number > 20
      ) {
        demandPaths.push(`${shiftId}/${standId}`);
      }
    }
  }

  for (const [standId, stand] of Object.entries(state.stands ?? {})) {
    if (stand?.groupId && !state.groups[stand.groupId]) {
      standGroupPaths.push(standId);
    }
  }

  return {
    assignmentPaths,
    demandPaths,
    standGroupPaths,
    total: assignmentPaths.length + demandPaths.length + standGroupPaths.length
  };
}

function describeIntegrityPath(path, type) {
  const parts = String(path).split("/");
  const shiftId = parts[0];
  const standId = parts[1];
  const slot = parts[2];
  const shift = state.shifts[shiftId];
  const stand = state.stands[standId];

  if (type === "standGroup") {
    return `Stand „${state.stands[path]?.name ?? path}“ verweist auf eine nicht vorhandene Gruppe.`;
  }

  if (type === "demand") {
    if (!standId) return `Bedarf für unbekannte Schicht „${shift?.name ?? shiftId}“.`;
    return `Bedarf für „${stand?.name ?? standId}“ in „${shift?.name ?? shiftId}“ ist ungültig oder verwaist.`;
  }

  if (!standId) return `Helfer-Einträge für unbekannte Schicht „${shift?.name ?? shiftId}“.`;
  if (slot === undefined) {
    return `Helfer-Einträge für unbekannten Stand „${stand?.name ?? standId}“ in „${shift?.name ?? shiftId}“.`;
  }
  return `Platz ${Number(slot) + 1} bei „${stand?.name ?? standId}“ in „${shift?.name ?? shiftId}“ ist ungültig oder außerhalb des Bedarfs.`;
}

async function runIntegrityCheck() {
  const issues = collectIntegrityIssues();
  if (issues.total === 0) return;

  const lines = [];
  const addLines = (paths, type) => {
    for (const path of paths.slice(0, 6)) {
      lines.push(describeIntegrityPath(path, type));
    }
    if (paths.length > 6) {
      lines.push(`… und ${paths.length - 6} weitere in dieser Kategorie.`);
    }
  };
  addLines(issues.assignmentPaths, "assignment");
  addLines(issues.demandPaths, "demand");
  addLines(issues.standGroupPaths, "standGroup");

  await confirmAction({
    title: "Daten prüfen und bereinigen?",
    message: [
      `Es wurden ${issues.total} ${issues.total === 1 ? "Auffälligkeit" : "Auffälligkeiten"} gefunden:`,
      ...lines,
      "Beim Bereinigen werden ausschließlich die betroffenen ungültigen Einträge entfernt. Gültige Helfer-Einträge bleiben erhalten.",
      "Bitte sichern Sie die Helferliste vorher bei Bedarf über „Helferliste als PDF“."
    ],
    confirmLabel: "Bereinigen",
    danger: true,
    onConfirm: async () => {
      try {
        const freshIssues = collectIntegrityIssues();
        const updates = {};
        for (const path of freshIssues.assignmentPaths) updates[`assignments/${path}`] = null;
        for (const path of freshIssues.demandPaths) updates[`demand/${path}`] = null;
        for (const path of freshIssues.standGroupPaths) updates[`stands/${path}/groupId`] = null;
        if (Object.keys(updates).length > 0) {
          await update(ref(db), updates);
        }

        await writeAudit({
          action: "reset",
          entity: "config",
          entityId: "integrity_check",
          oldValue: {
            assignments: freshIssues.assignmentPaths.length,
            demand: freshIssues.demandPaths.length,
            groupRefs: freshIssues.standGroupPaths.length
          },
          newValue: null
        });
        markWriteSuccess();
      } catch (error) {
        reportWriteError(error, "Die Daten konnten nicht vollständig bereinigt werden.");
        throw new Error(
          "Die Daten konnten nicht vollständig bereinigt werden. Bitte versuchen Sie es erneut."
        );
      }
    }
  });
}

/* --------------------------------------------------------------------------
   Export und Druck
   -------------------------------------------------------------------------- */

function collectExportRows() {
  const rows = [];

  for (const [shiftId, shift] of sortedShifts()) {
    for (const [standId, stand] of sortedStands()) {
      const demand = getDemandValue(shiftId, standId);
      if (demand <= 0) continue;
      const slots = assignmentSlots(shiftId, standId);
      const group = groupForStand(state.groups, stand);

      for (let slotIndex = 0; slotIndex < demand; slotIndex += 1) {
        const record = slots[String(slotIndex)];
        const name =
          isObject(record) && typeof record.name === "string" ? record.name.trim() : "";
        rows.push({
          shiftId,
          shiftName: String(shift?.name ?? "Schicht"),
          time: formatTimeRange(shift?.start, shift?.end),
          standId,
          standName: String(stand?.name ?? "Stand"),
          groupName: group?.name ?? "Ohne Gruppe",
          slot: slotIndex + 1,
          name,
          status: name ? "belegt" : "frei"
        });
      }
    }
  }

  return rows;
}

function renderExportSummary() {
  const summary = $("export-summary");
  if (!summary) return;

  if (!state.configLoaded) {
    summary.textContent = "Noch keine Daten geladen.";
    return;
  }

  const rows = collectExportRows();
  const filled = rows.filter((row) => row.status === "belegt").length;
  const free = rows.length - filled;
  const date = formatEventDate(state.config.eventDate);
  const parts = [
    `${sortedShifts().length} ${sortedShifts().length === 1 ? "Schicht" : "Schichten"}`,
    `${sortedStands().length} ${sortedStands().length === 1 ? "Stand" : "Stände"}`,
    `${rows.length} ${rows.length === 1 ? "Platz" : "Plätze"}`,
    `${filled} belegt`,
    `${free} frei`
  ];

  summary.textContent = parts.join(" · ");
  if (date) summary.append(document.createTextNode(` · ${date}`));
}

function downloadFile(content, filename, type) {
  const blob = new Blob([content], { type });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.rel = "noopener";
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function renderConfigExportSummary() {
  const summary = $("config-export-summary");
  const button = $("config-export-button");
  if (!summary) return;

  if (!dataReady()) {
    summary.textContent = "Daten werden geladen …";
    if (button) button.disabled = true;
    return;
  }

  const shifts = sortedShifts();
  const stands = sortedStands();
  const groups = sortedGroups();
  let slots = 0;
  for (const [shiftId] of shifts) {
    for (const [standId] of stands) {
      slots += getDemandValue(shiftId, standId);
    }
  }

  const date = formatEventDate(state.config.eventDate);
  const parts = [
    `Konfiguration für ${String(state.config.eventName || "die Veranstaltung")}`,
    ...(date ? [date] : []),
    `${stands.length} ${stands.length === 1 ? "Stand" : "Stände"}`,
    `${shifts.length} ${shifts.length === 1 ? "Schicht" : "Schichten"}`,
    `${groups.length} ${groups.length === 1 ? "Gruppe" : "Gruppen"}`,
    `${slots} ${slots === 1 ? "Platz" : "Plätze"}`
  ];
  summary.textContent = parts.join(" · ");
  if (button) button.disabled = false;
}

function fileSafeEventTitle(maxLength = 80) {
  return (
    String(state.config.eventName || "Helferplan")
      .trim()
      .replace(/[\\/:*?"<>|\u0000-\u001F\u007F]/g, "_")
      .replace(/\s+/g, " ")
      .replace(/_+/g, "_")
      .replace(/^[_.\s]+|[_.\s]+$/g, "")
      .slice(0, maxLength)
      .replace(/[_.\s]+$/g, "") || "Helferplan"
  );
}

function configExportFileName() {
  const eventDate = String(state.config.eventDate || "").trim();
  const datePart = /^\d{4}-\d{2}-\d{2}$/.test(eventDate)
    ? eventDate
    : new Date().toISOString().slice(0, 10);

  return `${datePart}_${fileSafeEventTitle()}.json`;
}

function exportConfiguration() {
  if (!dataReady()) {
    showToast("Die Daten werden noch geladen. Bitte versuchen Sie es gleich erneut.", "info");
    return;
  }

  const payload = {
    format: CONFIG_FILE_FORMAT,
    formatVersion: CONFIG_FILE_VERSION,
    exportedAt: new Date().toISOString(),
    event: {
      clubName: String(state.config.clubName ?? ""),
      eventName: String(state.config.eventName ?? ""),
      eventDate: String(state.config.eventDate ?? ""),
      eventLocation: String(state.config.eventLocation ?? ""),
      tagline: String(state.config.tagline ?? "")
    },
    groups: cloneData(state.groups) ?? {},
    shifts: cloneData(state.shifts) ?? {},
    stands: cloneData(state.stands) ?? {},
    demand: cloneData(state.demand) ?? {}
  };

  downloadFile(
    JSON.stringify(payload, null, 2),
    configExportFileName(),
    "application/json;charset=utf-8"
  );
}

/* --------------------------------------------------------------------------
   Konfiguration importieren
   -------------------------------------------------------------------------- */

function isSafeDatabaseKey(value) {
  return (
    typeof value === "string" &&
    value.length >= 1 &&
    value.length <= 200 &&
    !RESERVED_DATABASE_KEYS.has(value) &&
    !/^\d+$/.test(value) &&
    !UNSAFE_DATABASE_KEY.test(value)
  );
}

function hasOwn(object, key) {
  return Object.prototype.hasOwnProperty.call(object, key);
}

function normalizeImportedEvent(raw, errors) {
  if (!isObject(raw)) {
    errors.push("Die Datei enthält keine gültigen Veranstaltungsdaten.");
    return null;
  }

  const club = validateText(raw.clubName, { min: 1, max: 80, label: "Vereinsname" });
  const name = validateText(raw.eventName, { min: 1, max: 80, label: "Veranstaltungsname" });
  const date = validateEventDate(raw.eventDate);
  const location = validateText(raw.eventLocation, { min: 1, max: 120, label: "Ort" });
  const tagline = validateText(raw.tagline, {
    min: 0,
    max: 160,
    label: "Tagline",
    optional: true
  });

  if (!club.valid) errors.push(club.error);
  if (!name.valid) errors.push(name.error);
  if (!date.valid) errors.push(date.error);
  if (!location.valid) errors.push(location.error);
  if (!tagline.valid) errors.push(tagline.error);

  return {
    clubName: club.value,
    eventName: name.value,
    eventDate: date.value,
    eventLocation: location.value,
    tagline: tagline.value
  };
}

function normalizeImportedGroups(raw, errors) {
  const groups = {};
  if (raw === undefined || raw === null) return groups;
  if (!isObject(raw)) {
    errors.push("Der Bereich „Gruppen“ ist ungültig.");
    return groups;
  }

  for (const [id, group] of Object.entries(raw)) {
    if (!isSafeDatabaseKey(id)) {
      errors.push(`Ungültige Gruppen-ID „${String(id)}“.`);
      continue;
    }
    if (!isObject(group)) {
      errors.push(`Die Gruppe „${String(group?.name ?? id)}“ ist ungültig.`);
      continue;
    }

    const name = validateText(group.name, { min: 2, max: 40, label: "Gruppenname" });
    const color = String(group.color ?? "");
    const order = Number(group.order);
    let valid = true;

    if (!name.valid) {
      errors.push(name.error);
      valid = false;
    }
    if (!COLOR_KEYS.includes(color)) {
      errors.push(`Die Gruppe „${name.value || id}“ hat eine ungültige Farbe.`);
      valid = false;
    }
    if (!Number.isInteger(order) || order < 0) {
      errors.push(`Die Gruppe „${name.value || id}“ hat eine ungültige Reihenfolge.`);
      valid = false;
    }
    if (name.valid) {
      const unique = isUniqueName(name.value, groups, { label: "Gruppenname" });
      if (!unique.valid) {
        errors.push(unique.error);
        valid = false;
      }
    }

    if (valid) groups[id] = { name: name.value, color, order };
  }

  return groups;
}

function normalizeImportedShifts(raw, errors) {
  const shifts = {};
  if (raw === undefined || raw === null) return shifts;
  if (!isObject(raw)) {
    errors.push("Der Bereich „Schichten“ ist ungültig.");
    return shifts;
  }

  for (const [id, shift] of Object.entries(raw)) {
    if (!isSafeDatabaseKey(id)) {
      errors.push(`Ungültige Schicht-ID „${String(id)}“.`);
      continue;
    }
    if (!isObject(shift)) {
      errors.push(`Die Schicht „${String(shift?.name ?? id)}“ ist ungültig.`);
      continue;
    }

    const name = validateText(shift.name, { min: 2, max: 60, label: "Schichtname" });
    const start = String(shift.start ?? "");
    const end = String(shift.end ?? "");
    const times = validateShiftTimes(start, end);
    const order = Number(shift.order);
    let valid = true;

    if (!name.valid) {
      errors.push(name.error);
      valid = false;
    }
    if (!times.valid) {
      errors.push(`Die Schicht „${name.value || id}“ hat ungültige Zeiten. ${times.error}`);
      valid = false;
    }
    if (!Number.isInteger(order) || order < 0) {
      errors.push(`Die Schicht „${name.value || id}“ hat eine ungültige Reihenfolge.`);
      valid = false;
    }

    if (valid) shifts[id] = { name: name.value, start, end, order };
  }

  return shifts;
}

function normalizeImportedStands(raw, groups, errors) {
  const stands = {};
  if (raw === undefined || raw === null) return stands;
  if (!isObject(raw)) {
    errors.push("Der Bereich „Stände“ ist ungültig.");
    return stands;
  }

  for (const [id, stand] of Object.entries(raw)) {
    if (!isSafeDatabaseKey(id)) {
      errors.push(`Ungültige Stand-ID „${String(id)}“.`);
      continue;
    }
    if (!isObject(stand)) {
      errors.push(`Der Stand „${String(stand?.name ?? id)}“ ist ungültig.`);
      continue;
    }

    const name = validateText(stand.name, { min: 2, max: 60, label: "Standname" });
    const icon = String(stand.icon ?? "");
    const color = String(stand.color ?? "");
    const order = Number(stand.order);
    const rawGroupId = stand.groupId;
    let groupId = null;
    let valid = true;

    if (!name.valid) {
      errors.push(name.error);
      valid = false;
    }
    if (!ICON_NAMES.has(icon)) {
      errors.push(`Der Stand „${name.value || id}“ hat ein ungültiges Icon.`);
      valid = false;
    }
    if (!COLOR_KEYS.includes(color)) {
      errors.push(`Der Stand „${name.value || id}“ hat eine ungültige Farbe.`);
      valid = false;
    }
    if (!Number.isInteger(order) || order < 0) {
      errors.push(`Der Stand „${name.value || id}“ hat eine ungültige Reihenfolge.`);
      valid = false;
    }
    if (name.valid) {
      const unique = isUniqueName(name.value, stands, { label: "Standname" });
      if (!unique.valid) {
        errors.push(unique.error);
        valid = false;
      }
    }
    if (rawGroupId !== undefined && rawGroupId !== null && rawGroupId !== "") {
      if (typeof rawGroupId !== "string" || !hasOwn(groups, rawGroupId)) {
        errors.push(`Der Stand „${name.value || id}“ verweist auf eine unbekannte Gruppe.`);
        valid = false;
      } else {
        groupId = rawGroupId;
      }
    }

    if (valid) stands[id] = { name: name.value, icon, color, order, groupId };
  }

  return stands;
}

function normalizeImportedDemand(raw, shifts, stands, errors, warnings) {
  const demand = {};
  if (raw === undefined || raw === null) return demand;
  if (!isObject(raw)) {
    errors.push("Der Bereich „Bedarf“ ist ungültig.");
    return demand;
  }

  let ignored = 0;
  for (const [shiftId, standValues] of Object.entries(raw)) {
    if (!isSafeDatabaseKey(shiftId) || !hasOwn(shifts, shiftId) || !isObject(standValues)) {
      ignored += isObject(standValues) ? Object.keys(standValues).length : 1;
      continue;
    }

    const row = {};
    for (const [standId, rawValue] of Object.entries(standValues)) {
      if (!isSafeDatabaseKey(standId) || !hasOwn(stands, standId)) {
        ignored += 1;
        continue;
      }
      const result = validateDemand(rawValue);
      if (!result.valid) {
        errors.push(
          `Bedarf für „${stands[standId].name}“ in „${shifts[shiftId].name}“: ${result.error}`
        );
        continue;
      }
      row[standId] = result.value;
    }

    if (Object.keys(row).length > 0) demand[shiftId] = row;
  }

  if (ignored > 0) {
    warnings.push(
      `${ignored} ${ignored === 1 ? "Bedarfseintrag verweist" : "Bedarfseinträge verweisen"} auf unbekannte Stände oder Schichten und ${ignored === 1 ? "wird" : "werden"} ignoriert.`
    );
  }

  return demand;
}

function parseConfigFile(raw) {
  const errors = [];
  const warnings = [];

  if (!isObject(raw)) {
    return { valid: false, errors: ["Die Datei enthält kein gültiges JSON-Objekt."], warnings, data: null };
  }

  if (raw.format !== CONFIG_FILE_FORMAT) {
    return {
      valid: false,
      errors: ["Die Datei ist keine Helferplan-Konfiguration. Bitte wählen Sie eine Konfigurationsdatei im JSON-Format."],
      warnings,
      data: null
    };
  }

  const eventSource = isObject(raw.event) ? raw.event : isObject(raw.config) ? raw.config : null;
  if (!eventSource) {
    return {
      valid: false,
      errors: ["Die Datei enthält keine Veranstaltungsdaten und ist daher keine vollständige Helferplan-Konfiguration."],
      warnings,
      data: null
    };
  }

  const missingSections = ["groups", "shifts", "stands", "demand"].filter(
    (key) => !(key in raw)
  );
  if (missingSections.length > 0) {
    return {
      valid: false,
      errors: [
        "Die Konfigurationsdatei ist unvollständig. Bitte verwenden Sie eine Datei, die über „Konfiguration exportieren“ erstellt wurde."
      ],
      warnings,
      data: null
    };
  }

  const version = Number(raw.formatVersion ?? 0);
  if (Number.isFinite(version) && version > CONFIG_FILE_VERSION) {
    warnings.push("Die Datei stammt aus einer neueren Version. Der Import wird versucht; prüfen Sie anschließend die Daten.");
  }

  const event = normalizeImportedEvent(eventSource, errors);
  const groups = normalizeImportedGroups(raw.groups, errors);
  const shifts = normalizeImportedShifts(raw.shifts, errors);
  const stands = normalizeImportedStands(raw.stands, groups, errors);
  const demand = normalizeImportedDemand(raw.demand, shifts, stands, errors, warnings);

  if (isObject(raw.assignments) && Object.keys(raw.assignments).length > 0) {
    warnings.push(
      "Helfer-Einträge in der Datei werden nicht importiert. Vorhandene Helfer-Einträge bleiben erhalten, sofern sie zur importierten Konfiguration passen."
    );
  }

  if (errors.length > 0) {
    return { valid: false, errors, warnings, data: null };
  }

  let slots = 0;
  for (const [shiftId] of Object.entries(shifts)) {
    for (const [standId] of Object.entries(stands)) {
      slots += Number(demand?.[shiftId]?.[standId] ?? 0);
    }
  }

  const exportedAtMs = Date.parse(String(raw.exportedAt ?? ""));
  return {
    valid: true,
    errors,
    warnings,
    data: { event, groups, shifts, stands, demand },
    summary: {
      exportedAt: Number.isFinite(exportedAtMs) ? formatDateTime(exportedAtMs) : "",
      slots,
      standCount: Object.keys(stands).length,
      shiftCount: Object.keys(shifts).length,
      groupCount: Object.keys(groups).length
    }
  };
}

function collectImportAssignmentCleanup(draft) {
  const paths = [];
  const { shifts, stands, demand } = draft.data;

  for (const [shiftId, standMap] of Object.entries(state.assignments ?? {})) {
    if (!hasOwn(shifts, shiftId) || !isObject(standMap)) {
      paths.push(shiftId);
      continue;
    }

    for (const [standId, slots] of Object.entries(standMap)) {
      if (!hasOwn(stands, standId) || !isSlotCollection(slots)) {
        paths.push(`${shiftId}/${standId}`);
        continue;
      }

      const demandValue = numberOr(demand?.[shiftId]?.[standId], 0);
      for (const [slotIndex] of Object.entries(slots)) {
        const slot = Number(slotIndex);
        if (!Number.isInteger(slot) || slot < 0 || slot >= demandValue) {
          paths.push(`${shiftId}/${standId}/${slotIndex}`);
        }
      }
    }
  }

  return paths;
}

function removeLocalAssignmentPaths(paths) {
  for (const path of paths) {
    const [shiftId, standId, slotIndex] = path.split("/");
    if (!shiftId) continue;
    if (standId === undefined) {
      delete state.assignments[shiftId];
      continue;
    }
    if (slotIndex === undefined) {
      if (state.assignments[shiftId]) delete state.assignments[shiftId][standId];
      continue;
    }
    if (state.assignments?.[shiftId]?.[standId]) {
      delete state.assignments[shiftId][standId][slotIndex];
    }
  }
}

function showConfigImportError(message, details = []) {
  const box = $("config-import-error");
  if (!box) return;

  clearElement(box);
  const content = createEl("div");
  content.append(createEl("strong", "", message));
  if (details.length > 0) {
    const list = createEl("ul", "import-error-list");
    for (const detail of details.slice(0, 8)) {
      list.append(createEl("li", "", detail));
    }
    if (details.length > 8) {
      list.append(createEl("li", "", `… und ${details.length - 8} weitere Fehler.`));
    }
    content.append(list);
  }
  box.append(uiIcon("alert", "icon icon-sm"), content);
  box.hidden = false;
}

function clearConfigImportError() {
  const box = $("config-import-error");
  if (!box) return;
  box.hidden = true;
  clearElement(box);
}

function renderConfigImportState() {
  const preview = $("config-import-preview");
  const summary = $("config-import-summary");
  const warnings = $("config-import-warnings");
  const importButton = $("config-import-button");
  const clearButton = $("config-import-clear");
  const filename = $("config-import-filename");
  const draft = state.configImportDraft;

  if (filename) {
    filename.textContent = state.configImportFileName || "Keine Datei ausgewählt";
  }

  if (!draft) {
    setHidden(preview, true);
    if (summary) summary.textContent = "";
    if (warnings) {
      clearElement(warnings);
      warnings.hidden = true;
    }
    if (importButton) importButton.disabled = true;
    if (clearButton) clearButton.disabled = !state.configImportFileName;
    return;
  }

  setHidden(preview, false);
  const info = draft.summary ?? {};
  const event = draft.data.event;
  const parts = [
    `${event.eventName} · ${event.clubName}`,
    formatEventDate(event.eventDate) || event.eventDate,
    event.eventLocation,
    `${info.standCount ?? 0} ${info.standCount === 1 ? "Stand" : "Stände"}`,
    `${info.shiftCount ?? 0} ${info.shiftCount === 1 ? "Schicht" : "Schichten"}`,
    `${info.groupCount ?? 0} ${info.groupCount === 1 ? "Gruppe" : "Gruppen"}`,
    `${info.slots ?? 0} ${info.slots === 1 ? "Platz" : "Plätze"}`
  ];
  if (info.exportedAt) parts.push(`Exportiert am ${info.exportedAt}`);
  if (summary) summary.textContent = parts.join(" · ");

  const messages = [...draft.warnings];
  const cleanup = dataReady() ? collectImportAssignmentCleanup(draft) : [];
  const currentAssignments = totalAssignmentCount();
  if (dataReady() && currentAssignments > 0) {
    if (cleanup.length > 0) {
      messages.push(
        cleanup.length === 1
          ? `1 von ${currentAssignments} bestehenden Helfer-Einträgen wird beim Import entfernt, weil er nicht mehr zu Ständen, Schichten oder Bedarf passt.`
          : `${cleanup.length} von ${currentAssignments} bestehenden Helfer-Einträgen werden beim Import entfernt, weil sie nicht mehr zu Ständen, Schichten oder Bedarf passen.`
      );
    } else {
      messages.push(
        currentAssignments === 1
          ? "Der bestehende Helfer-Eintrag passt weiterhin zur importierten Konfiguration und bleibt erhalten."
          : `Alle ${currentAssignments} bestehenden Helfer-Einträge passen weiterhin zur importierten Konfiguration und bleiben erhalten.`
      );
    }
  }

  if (warnings) {
    clearElement(warnings);
    if (messages.length > 0) {
      for (const message of messages) {
        warnings.append(createEl("li", "", message));
      }
      warnings.hidden = false;
    } else {
      warnings.hidden = true;
    }
  }

  if (importButton) importButton.disabled = !dataReady() || state.configImportBusy;
  if (clearButton) clearButton.disabled = state.configImportBusy;
}

function clearConfigImportSelection({ resetInput = true } = {}) {
  state.configImportLoadToken += 1;
  state.configImportDraft = null;
  state.configImportFileName = "";
  state.configImportBusy = false;

  const input = $("config-import-file");
  if (resetInput && input) input.value = "";

  clearConfigImportError();
  renderConfigImportState();
}

async function handleConfigImportFile(event) {
  const file = event.target.files?.[0] ?? null;
  if (!file) {
    clearConfigImportSelection({ resetInput: false });
    return;
  }

  const token = state.configImportLoadToken + 1;
  state.configImportLoadToken = token;
  state.configImportDraft = null;
  state.configImportFileName = file.name;
  state.configImportBusy = false;
  clearConfigImportError();
  renderConfigImportState();

  if (file.size > MAX_CONFIG_FILE_BYTES) {
    showConfigImportError("Die Datei ist zu groß.", [
      "Bitte wählen Sie eine Konfigurationsdatei mit höchstens 5 MB."
    ]);
    renderConfigImportState();
    return;
  }

  let text = "";
  try {
    text = await file.text();
  } catch (error) {
    console.error("Konfigurationsdatei konnte nicht gelesen werden.", error);
    if (token === state.configImportLoadToken) {
      showConfigImportError("Die Datei konnte nicht gelesen werden.", [
        "Bitte wählen Sie die Datei erneut aus."
      ]);
      renderConfigImportState();
    }
    return;
  }

  if (token !== state.configImportLoadToken) return;

  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    showConfigImportError("Die Datei ist keine gültige JSON-Datei.", [
      "Bitte wählen Sie eine Konfigurationsdatei, die über „Konfiguration exportieren“ erstellt wurde.",
      "PDF-Dateien der Helferliste können nicht importiert werden."
    ]);
    renderConfigImportState();
    return;
  }

  const result = parseConfigFile(parsed);
  if (!result.valid) {
    showConfigImportError("Die Konfigurationsdatei ist ungültig.", result.errors);
    renderConfigImportState();
    return;
  }

  state.configImportDraft = result;
  renderConfigImportState();
}

async function handleConfigImport() {
  const draft = state.configImportDraft;
  if (!draft || state.configImportBusy) return;

  if (!dataReady()) {
    showToast("Die Daten werden noch geladen. Bitte versuchen Sie es gleich erneut.", "info");
    return;
  }

  const cleanup = collectImportAssignmentCleanup(draft);
  const currentAssignments = totalAssignmentCount();
  const event = draft.data.event;

  await confirmAction({
    title: "Konfiguration importieren?",
    message: [
      `Die aktuelle Konfiguration wird vollständig durch „${event.eventName}“ (${event.clubName}) ersetzt.`,
      `Enthalten sind ${draft.summary.standCount} ${draft.summary.standCount === 1 ? "Stand" : "Stände"}, ${draft.summary.shiftCount} ${draft.summary.shiftCount === 1 ? "Schicht" : "Schichten"}, ${draft.summary.groupCount} ${draft.summary.groupCount === 1 ? "Gruppe" : "Gruppen"} und ${draft.summary.slots} ${draft.summary.slots === 1 ? "Platz" : "Plätze"}.`,
      cleanup.length > 0
        ? `${cleanup.length} von ${currentAssignments} bestehenden Helfer-Einträgen passen nicht mehr zur neuen Konfiguration und werden entfernt.`
        : currentAssignments > 0
          ? `Alle ${currentAssignments} bestehenden Helfer-Einträge passen weiterhin zur neuen Konfiguration und bleiben erhalten.`
          : "Es sind keine Helfer-Einträge vorhanden.",
      "Admin-Passwort und Audit-Log bleiben unverändert. Der Import kann nicht rückgängig gemacht werden."
    ],
    confirmLabel: "Konfiguration importieren",
    danger: true,
    onConfirm: async () => {
      state.configImportBusy = true;
      renderConfigImportState();

      const freshCleanup = collectImportAssignmentCleanup(draft);
      const updates = {};
      for (const [key, value] of Object.entries(draft.data.event)) {
        updates[`config/${key}`] = value;
      }
      updates.groups = Object.keys(draft.data.groups).length > 0 ? cloneData(draft.data.groups) : null;
      updates.shifts = Object.keys(draft.data.shifts).length > 0 ? cloneData(draft.data.shifts) : null;
      updates.stands = Object.keys(draft.data.stands).length > 0 ? cloneData(draft.data.stands) : null;
      updates.demand = Object.keys(draft.data.demand).length > 0 ? cloneData(draft.data.demand) : null;
      for (const path of freshCleanup) {
        updates[`assignments/${path}`] = null;
      }

      try {
        const oldCounts = {
          stands: Object.keys(state.stands).length,
          shifts: Object.keys(state.shifts).length,
          groups: Object.keys(state.groups).length
        };

        await update(ref(db), updates);
        await writeAudit({
          action: "update",
          entity: "config",
          entityId: "import_configuration",
          oldValue: oldCounts,
          newValue: {
            stands: draft.summary.standCount,
            shifts: draft.summary.shiftCount,
            groups: draft.summary.groupCount
          },
          source: "import"
        });

        state.config = { ...state.config, ...draft.data.event };
        state.groups = cloneData(draft.data.groups);
        state.shifts = cloneData(draft.data.shifts);
        state.stands = cloneData(draft.data.stands);
        state.demand = cloneData(draft.data.demand);
        removeLocalAssignmentPaths(freshCleanup);
        state.demandDraft = {};
        state.demandEdited = {};
        state.demandDirty = false;
        state.demandShowErrors = false;
        state.eventDirty = false;
        closeStandEditor();
        closeShiftEditor();
        closeGroupEditor();
        populateEventForm(true);
        syncDemandDraft();
        markWriteSuccess();
        clearConfigImportSelection();
        renderAll();
      } catch (error) {
        state.configImportBusy = false;
        renderConfigImportState();
        reportWriteError(error, "Die Konfiguration konnte nicht importiert werden.");
        throw new Error(
          "Die Konfiguration konnte nicht importiert werden. Bitte prüfen Sie die Verbindung und versuchen Sie es erneut."
        );
      }
    }
  });
}

/* --------------------------------------------------------------------------
   PDF-Export der Helferliste
   -------------------------------------------------------------------------- */

function pdfConstructor() {
  return window.jspdf && typeof window.jspdf.jsPDF === "function" ? window.jspdf.jsPDF : null;
}

let pdfLoadPromise = null;

function loadVendorScript(src) {
  return new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.src = src;
    script.onload = () => resolve();
    script.onerror = () => reject(new Error(`Die Datei ${src} konnte nicht geladen werden.`));
    document.head.append(script);
  });
}

async function ensurePdfLoaded() {
  if (pdfConstructor()) return true;
  pdfLoadPromise ??= (async () => {
    await loadVendorScript("js/vendor/jspdf.umd.min.js");
    await loadVendorScript("js/vendor/jspdf.plugin.autotable.min.js");
  })();
  try {
    await pdfLoadPromise;
  } catch {
    pdfLoadPromise = null;
  }
  return Boolean(pdfConstructor());
}

function helferListFileName() {
  const eventDate = String(state.config.eventDate || "").trim();
  const datePart = /^\d{4}-\d{2}-\d{2}$/.test(eventDate)
    ? eventDate
    : new Date().toISOString().slice(0, 10);
  return `${datePart}_${fileSafeEventTitle(60)}_Helferliste.pdf`;
}

function pdfTextWidth(doc, text, fontSize, fontStyle = "normal") {
  doc.setFont("helvetica", fontStyle);
  doc.setFontSize(fontSize);
  return doc.getTextWidth(text);
}

function helferListPdfTitle() {
  const eventName = String(state.config.eventName || "").trim() || "Helferplan";
  const dateLabel = formatEventDate(state.config.eventDate, { withWeekday: false });
  return dateLabel ? `${eventName}, ${dateLabel}` : eventName;
}

function longestTokenWidth(doc, values, fontSize, fontStyle = "normal") {
  let width = 0;
  for (const value of values) {
    for (const token of String(value ?? "").split(/\s+/)) {
      if (!token) continue;
      width = Math.max(width, pdfTextWidth(doc, token, fontSize, fontStyle));
    }
  }
  return width;
}

function buildHelferListTable() {
  const shifts = sortedShifts();
  const stands = sortedStands();

  const head = [
    [
      "Stand",
      ...shifts.map(([, shift]) => {
        const name = String(shift?.name ?? "Schicht");
        const timeLabel = formatTimeRange(shift?.start, shift?.end, { withUhr: false });
        return timeLabel ? `${name}\n${timeLabel}` : name;
      })
    ]
  ];

  const standLabels = [];
  const body = stands.map(([standId, stand]) => {
    const group = groupForStand(state.groups, stand);
    const standName = String(stand?.name ?? "Stand");
    const standLabel = group?.name ? `${standName}\n${group.name}` : standName;
    standLabels.push(standLabel);

    const row = [standLabel];
    for (const [shiftId] of shifts) {
      const demand = getDemandValue(shiftId, standId);
      if (demand <= 0) {
        row.push({
          content: "–",
          styles: {
            fillColor: [235, 238, 241],
            textColor: [110, 116, 122],
            halign: "center"
          }
        });
        continue;
      }

      const slots = assignmentSlots(shiftId, standId);
      const lines = [];
      let filled = 0;
      for (let slotIndex = 0; slotIndex < demand; slotIndex += 1) {
        const record = slots[String(slotIndex)];
        const name =
          isObject(record) && typeof record.name === "string" ? record.name.trim() : "";
        if (name) {
          filled += 1;
          lines.push(name);
        } else {
          lines.push("frei");
        }
      }

      const cell = { content: lines.join("\n") };
      if (filled === 0) {
        cell.styles = { textColor: [110, 116, 122], fontStyle: "italic" };
      }
      row.push(cell);
    }

    return row;
  });

  return { head, body, shifts, stands, standLabels };
}

function helferListPdfLayout(doc, table) {
  const pageWidth = doc.internal.pageSize.getWidth();
  const margin = 8;
  const tableWidth = pageWidth - margin * 2;
  const shiftCount = Math.max(1, table.shifts.length);

  // Grundgröße abhängig von der Spaltenzahl; wird unten an die Spaltenbreite angepasst.
  let fontSize =
    shiftCount <= 3 ? 10 : shiftCount <= 5 ? 9 : shiftCount <= 7 ? 8 : shiftCount <= 10 ? 7 : 6.4;

  const standWidthAt = (size) => {
    const widest = longestTokenWidth(doc, table.standLabels, size, "bold");
    return Math.min(Math.max(28, widest + size * 0.7 + 2), tableWidth * 0.34);
  };

  let standWidth = standWidthAt(fontSize);
  let shiftWidth = (tableWidth - standWidth) / shiftCount;

  const shiftTexts = [...table.head[0].slice(1)];
  for (const row of table.body) {
    for (let index = 1; index < row.length; index += 1) {
      const cell = row[index];
      shiftTexts.push(typeof cell === "string" ? cell : cell.content);
    }
  }

  // Schrift verkleinern, bis das längste Wort in eine Schichtspalte passt.
  const widestShiftToken = Math.max(
    longestTokenWidth(doc, table.head[0].slice(1), fontSize, "bold"),
    longestTokenWidth(doc, shiftTexts, fontSize, "normal")
  );
  const availableShiftWidth = Math.max(6, shiftWidth - fontSize * 0.5);
  if (widestShiftToken > availableShiftWidth) {
    fontSize = Math.max(5.5, (fontSize * availableShiftWidth) / widestShiftToken);
  }

  // Stände-Spalte: nach Inhalt bemessen, aber genug Platz für alle Schichten lassen.
  standWidth = standWidthAt(fontSize);
  standWidth = Math.min(standWidth, Math.max(22, tableWidth - shiftCount * 14));
  standWidth = Math.max(22, standWidth);
  shiftWidth = (tableWidth - standWidth) / shiftCount;

  const padding = Math.max(1, Math.min(2.4, fontSize * 0.25));

  return { margin, tableWidth, fontSize, padding, standWidth, shiftWidth, shiftCount };
}

async function exportHelferListPdf() {
  if (!dataReady()) {
    showToast("Die Daten werden noch geladen. Bitte versuchen Sie es gleich erneut.", "info");
    return;
  }

  const JsPDF = (await ensurePdfLoaded()) ? pdfConstructor() : null;
  if (!JsPDF) {
    showToast("Der PDF-Export konnte nicht geladen werden. Bitte laden Sie die Seite neu.", "error");
    return;
  }

  const table = buildHelferListTable();
  if (table.stands.length === 0 || table.shifts.length === 0) {
    showToast(
      "Für den PDF-Export müssen mindestens ein Stand und eine Schicht vorhanden sein.",
      "info"
    );
    return;
  }

  try {
    const doc = new JsPDF({
      orientation: "landscape",
      unit: "mm",
      format: "a4",
      compress: true
    });

    const layout = helferListPdfLayout(doc, table);
    const title = helferListPdfTitle();
    const titleBaseSize = 14;
    const titleWidth = pdfTextWidth(doc, title, titleBaseSize, "bold");
    const titleFontSize =
      titleWidth > layout.tableWidth
        ? Math.max(9, (titleBaseSize * layout.tableWidth) / titleWidth)
        : titleBaseSize;
    const titleBaseline = layout.margin + titleFontSize * 0.3528;
    const tableStartY = titleBaseline + 4;

    const drawTitle = () => {
      doc.setFont("helvetica", "bold");
      doc.setFontSize(titleFontSize);
      doc.setTextColor(17, 32, 48);
      doc.text(title, layout.margin, titleBaseline);
    };

    const columnStyles = {
      0: { cellWidth: layout.standWidth, fontStyle: "bold", halign: "left" }
    };
    for (let index = 1; index <= layout.shiftCount; index += 1) {
      columnStyles[index] = { cellWidth: layout.shiftWidth, halign: "left" };
    }

    doc.setProperties({ title });

    doc.autoTable({
      head: table.head,
      body: table.body,
      startY: tableStartY,
      margin: {
        top: tableStartY,
        right: layout.margin,
        bottom: layout.margin,
        left: layout.margin
      },
      tableWidth: layout.tableWidth,
      theme: "grid",
      showHead: "everyPage",
      rowPageBreak: "avoid",
      styles: {
        font: "helvetica",
        fontSize: layout.fontSize,
        cellPadding: layout.padding,
        overflow: "linebreak",
        lineColor: [150, 156, 162],
        lineWidth: 0.1,
        textColor: [24, 32, 40],
        valign: "top"
      },
      headStyles: {
        fillColor: [232, 236, 240],
        textColor: [17, 32, 48],
        fontStyle: "bold",
        halign: "center",
        valign: "bottom",
        lineWidth: 0.1
      },
      columnStyles,
      didDrawPage() {
        drawTitle();
      },
      didParseCell(data) {
        if (data.section === "head" && data.column.index === 0) {
          data.cell.styles.halign = "left";
        }
      }
    });

    doc.save(helferListFileName());
  } catch (error) {
    console.error(error);
    showToast("Das PDF konnte nicht erstellt werden. Bitte versuchen Sie es erneut.", "error");
  }
}

/* --------------------------------------------------------------------------
   Zurücksetzen
   -------------------------------------------------------------------------- */

function resetLocalAfterEntries() {
  state.assignments = {};
  state.writeWarning = "";
  renderWriteWarning();
}

async function resetEntries() {
  const includeAudit = Boolean($("reset-entries-audit")?.checked);

  await confirmAction({
    title: "Einträge zurücksetzen?",
    message: [
      "Alle Helfer-Einträge werden endgültig gelöscht. Veranstaltung, Stände, Schichten, Gruppen und Bedarf bleiben erhalten.",
      includeAudit
        ? "Das Audit-Log wird ebenfalls vollständig gelöscht."
        : "Das Audit-Log bleibt erhalten; vor dem Löschen wird ein Reset-Eintrag geschrieben.",
      "Bitte laden Sie vorher bei Bedarf die Helferliste über „Helferliste als PDF“ herunter, falls Sie die aktuellen Einträge noch benötigen."
    ],
    confirmLabel: "Einträge zurücksetzen",
    danger: true,
    onConfirm: async () => {
      try {
        if (includeAudit) {
          await update(ref(db), { assignments: null, audit_log: null });
        } else {
          await remove(ref(db, "assignments"));
          await writeAudit({
            action: "reset",
            entity: "config",
            entityId: "assignments",
            oldValue: null,
            newValue: null
          });
        }

        resetLocalAfterEntries();
        markWriteSuccess();
      } catch (error) {
        reportWriteError(error, "Die Einträge konnten nicht vollständig zurückgesetzt werden.");
        throw new Error(
          "Die Einträge konnten nicht vollständig zurückgesetzt werden. Bitte versuchen Sie es erneut und nutzen Sie die Datenprüfung."
        );
      }
    }
  });
}

async function resetConfiguration() {
  await confirmAction({
    title: "Konfiguration zurücksetzen?",
    message: [
      "Helfer-Einträge, Bedarf, Stände, Schichten und Gruppen werden endgültig gelöscht.",
      "Veranstaltungsdaten, Admin-Passwort und Audit-Log bleiben erhalten.",
      "Bitte laden Sie vorher bei Bedarf die Helferliste über „Helferliste als PDF“ herunter, falls Sie die aktuelle Planung noch benötigen."
    ],
    confirmLabel: "Konfiguration zurücksetzen",
    danger: true,
    onConfirm: async () => {
      try {
        await update(ref(db), {
          assignments: null,
          demand: null,
          stands: null,
          shifts: null,
          groups: null
        });

        await writeAudit({
          action: "reset",
          entity: "config",
          entityId: "configuration",
          oldValue: null,
          newValue: null
        });

        closeStandEditor();
        closeShiftEditor();
        closeGroupEditor();
        state.assignments = {};
        state.demand = {};
        state.stands = {};
        state.shifts = {};
        state.groups = {};
        state.demandDraft = {};
        state.demandEdited = {};
        state.demandDirty = false;
        state.demandShowErrors = false;
        markWriteSuccess();
        renderAll();
      } catch (error) {
        reportWriteError(error, "Die Konfiguration konnte nicht vollständig zurückgesetzt werden.");
        throw new Error(
          "Die Konfiguration konnte nicht vollständig zurückgesetzt werden. Bitte versuchen Sie es erneut und nutzen Sie anschließend die Datenprüfung."
        );
      }
    }
  });
}

async function resetEverything() {
  await confirmAction({
    title: "Wirklich alles löschen?",
    message: [
      "Alle Event-Daten werden endgültig gelöscht: Veranstaltungsdaten, Admin-Passwort, Stände, Schichten, Gruppen, Bedarf, Helfer-Einträge und Audit-Log.",
      "Danach erscheint die Erstvergabe und Sie müssen ein neues Admin-Passwort festlegen.",
      "Diese Aktion kann nicht rückgängig gemacht werden. Bitte laden Sie vorher bei Bedarf die Helferliste über „Helferliste als PDF“ herunter."
    ],
    confirmLabel: "Alles löschen",
    danger: true,
    requireText: "ALLES LÖSCHEN",
    requireTextLabel: "Zur Bestätigung „ALLES LÖSCHEN“ eingeben",
    onConfirm: async () => {
      stopDataSubscriptions();
      clearAdminSession();
      state.inAdmin = false;
      state.config = {};
      state.configLoaded = false;
      state.groups = {};
      state.shifts = {};
      state.stands = {};
      state.demand = {};
      state.assignments = {};
      state.demandDraft = {};
      state.demandEdited = {};
      state.demandDirty = false;
      state.demandShowErrors = false;
      state.eventDirty = false;
      state.writeWarning = "";
      closeStandEditor();
      closeShiftEditor();
      closeGroupEditor();
      showAuth("setup");
      updateAdminLabels();

      const results = await Promise.allSettled([
        remove(ref(db, "config")),
        remove(ref(db, "groups")),
        remove(ref(db, "shifts")),
        remove(ref(db, "stands")),
        remove(ref(db, "demand")),
        remove(ref(db, "assignments")),
        remove(ref(db, "audit_log"))
      ]);

      const failed = results.filter((result) => result.status === "rejected");
      failed.forEach((result) => console.error("Löschen beim vollständigen Reset fehlgeschlagen.", result.reason));

      if (failed.length > 0) {
        showToast(
          "Einige Daten konnten nicht gelöscht werden. Bitte versuchen Sie es erneut.",
          "error"
        );
      }
    }
  });
}

/* --------------------------------------------------------------------------
   Rendern und Ereignisse
   -------------------------------------------------------------------------- */

function scheduleRender() {
  if (!state.inAdmin || state.renderScheduled) return;
  state.renderScheduled = true;
  window.requestAnimationFrame(() => {
    state.renderScheduled = false;
    if (state.inAdmin) renderAll();
  });
}

function renderAll() {
  if (!state.inAdmin) return;
  updateAdminLabels();
  renderDashboard();
  renderGroupOptions();
  renderStands();
  renderShifts();
  renderGroups();
  renderDemand();
  if (state.section === "protokoll") renderLogsSection();
  renderExportSummary();
  renderConfigExportSummary();
  renderConfigImportState();
}

function bindEvents() {
  const signal = state.listenerAbort.signal;

  for (const button of qsa("#admin-nav [data-section]")) {
    button.addEventListener("click", () => activateSection(button.dataset.section), { signal });
  }

  for (const button of qsa("[data-goto]")) {
    button.addEventListener("click", () => activateSection(button.dataset.goto), { signal });
  }

  $("admin-logout")?.addEventListener("click", logoutAdmin, { signal });
  $("admin-nav-logout")?.addEventListener("click", logoutAdmin, { signal });

  $("setup-form")?.addEventListener("submit", handleSetupSubmit, { signal });
  $("login-form")?.addEventListener("submit", handleLoginSubmit, { signal });
  $("forgot-password")?.addEventListener(
    "click",
    () => {
      const isOpen = $("forgot-password")?.getAttribute("aria-expanded") === "true";
      setForgotPasswordOpen(!isOpen);
    },
    { signal }
  );
  $("password-form")?.addEventListener("submit", handlePasswordSubmit, { signal });
  $("event-form")?.addEventListener("submit", handleEventSubmit, { signal });
  $("event-cancel")?.addEventListener("click", () => populateEventForm(true), { signal });

  for (const [id] of EVENT_FIELDS) {
    const input = $(id);
    input?.addEventListener(
      "input",
      () => {
        updateEventPreview();
        updateEventDirty();
        setFieldError(input, $(`${id}-error`), "");
      },
      { signal }
    );
  }

  for (const [inputId, errorId] of [
    ["setup-password", "setup-password-error"],
    ["setup-repeat", "setup-repeat-error"],
    ["login-password", "login-password-error"],
    ["password-current", "password-current-error"],
    ["password-new", "password-new-error"],
    ["password-repeat", "password-repeat-error"]
  ]) {
    const input = $(inputId);
    input?.addEventListener(
      "input",
      () => {
        setFieldError(input, $(errorId), "");
        if (inputId === "login-password") {
          const loginError = $("login-error");
          if (loginError) loginError.hidden = true;
        }
      },
      { signal }
    );
  }

  $("stand-add")?.addEventListener("click", () => openStandEditor(), { signal });
  $("stand-form")?.addEventListener("submit", handleStandSubmit, { signal });
  $("stand-form-close")?.addEventListener("click", closeStandEditor, { signal });
  $("stand-cancel")?.addEventListener("click", closeStandEditor, { signal });
  $("stand-name")?.addEventListener(
    "input",
    () => {
      updateStandPreview();
      setFieldError($("stand-name"), $("stand-name-error"), "");
    },
    { signal }
  );
  for (const id of ["stand-icon", "stand-color", "stand-group"]) {
    $(id)?.addEventListener("change", updateStandPreview, { signal });
  }

  $("stands-list")?.addEventListener(
    "click",
    (event) => {
      const button = event.target.closest("button[data-action]");
      if (!button) return;
      const id = button.dataset.id;
      if (button.dataset.action === "up") moveEntity("stands", id, -1);
      else if (button.dataset.action === "down") moveEntity("stands", id, 1);
      else if (button.dataset.action === "edit") openStandEditor(id);
      else if (button.dataset.action === "delete") deleteStand(id);
    },
    { signal }
  );

  $("shift-add")?.addEventListener("click", () => openShiftEditor(), { signal });
  $("shift-form")?.addEventListener("submit", handleShiftSubmit, { signal });
  $("shift-form-close")?.addEventListener("click", closeShiftEditor, { signal });
  $("shift-cancel")?.addEventListener("click", closeShiftEditor, { signal });
  for (const id of ["shift-name", "shift-start", "shift-end"]) {
    $(id)?.addEventListener(
      "input",
      () => {
        updateShiftOverlapWarning();
        setFieldError($(id), $(`${id}-error`), "");
      },
      { signal }
    );
  }

  $("shifts-list")?.addEventListener(
    "click",
    (event) => {
      const button = event.target.closest("button[data-action]");
      if (!button) return;
      const id = button.dataset.id;
      if (button.dataset.action === "up") moveEntity("shifts", id, -1);
      else if (button.dataset.action === "down") moveEntity("shifts", id, 1);
      else if (button.dataset.action === "edit") openShiftEditor(id);
      else if (button.dataset.action === "delete") deleteShift(id);
    },
    { signal }
  );

  $("group-add")?.addEventListener("click", () => openGroupEditor(), { signal });
  $("group-form")?.addEventListener("submit", handleGroupSubmit, { signal });
  $("group-form-close")?.addEventListener("click", closeGroupEditor, { signal });
  $("group-cancel")?.addEventListener("click", closeGroupEditor, { signal });
  $("group-name")?.addEventListener(
    "input",
    () => {
      updateGroupPreview();
      setFieldError($("group-name"), $("group-name-error"), "");
    },
    { signal }
  );
  $("group-color")?.addEventListener("change", updateGroupPreview, { signal });

  $("groups-list")?.addEventListener(
    "click",
    (event) => {
      const button = event.target.closest("button[data-action]");
      if (!button) return;
      const id = button.dataset.id;
      if (button.dataset.action === "up") moveEntity("groups", id, -1);
      else if (button.dataset.action === "down") moveEntity("groups", id, 1);
      else if (button.dataset.action === "edit") openGroupEditor(id);
      else if (button.dataset.action === "delete") deleteGroup(id);
    },
    { signal }
  );

  $("demand-content")?.addEventListener("input", handleDemandInput, { signal });
  $("demand-reset-all")?.addEventListener("click", resetDemandDraftToZero, { signal });
  $("demand-save")?.addEventListener("click", handleDemandSave, { signal });

  for (const [id, key] of [
    ["log-action-filter", "action"],
    ["log-entity-filter", "entity"],
    ["log-actor-filter", "actor"],
    ["log-shift-filter", "shiftId"],
    ["log-stand-filter", "standId"],
    ["log-date-from", "dateFrom"],
    ["log-date-to", "dateTo"]
  ]) {
    $(id)?.addEventListener(
      "change",
      () => {
        state.logFilters[key] = $(id)?.value ?? "";
        state.logVisibleCount = LOG_PAGE_SIZE;
        renderLogsSection();
      },
      { signal }
    );
  }

  $("log-search")?.addEventListener(
    "input",
    () => {
      if (state.logSearchTimer) window.clearTimeout(state.logSearchTimer);
      state.logSearchTimer = window.setTimeout(() => {
        state.logSearchTimer = null;
        state.logFilters.search = $("log-search")?.value ?? "";
        state.logVisibleCount = LOG_PAGE_SIZE;
        renderLogsSection();
      }, 180);
    },
    { signal }
  );

  $("log-filter-reset")?.addEventListener("click", resetLogFilters, { signal });
  $("log-more")?.addEventListener(
    "click",
    () => {
      state.logVisibleCount += LOG_PAGE_SIZE;
      renderLogsSection();
    },
    { signal }
  );

  $("run-integrity-check")?.addEventListener("click", runIntegrityCheck, { signal });
  $("pdf-button")?.addEventListener("click", exportHelferListPdf, { signal });

  $("config-export-button")?.addEventListener("click", exportConfiguration, { signal });
  $("config-import-choose")?.addEventListener(
    "click",
    () => $("config-import-file")?.click(),
    { signal }
  );
  $("config-import-file")?.addEventListener("change", handleConfigImportFile, { signal });
  $("config-import-clear")?.addEventListener("click", () => clearConfigImportSelection(), { signal });
  $("config-import-button")?.addEventListener("click", handleConfigImport, { signal });

  $("reset-entries-button")?.addEventListener("click", resetEntries, { signal });
  $("reset-config-button")?.addEventListener("click", resetConfiguration, { signal });
  $("reset-all-button")?.addEventListener("click", resetEverything, { signal });

  window.addEventListener(
    "hashchange",
    () => {
      if (!state.inAdmin) return;
      const section = normalizeSection(window.location.hash.replace(/^#/, ""));
      if (section) activateSection(section, { updateHash: false });
    },
    { signal }
  );

  window.addEventListener(
    "beforeunload",
    (event) => {
      if (!state.eventDirty && !state.demandDirty) return;
      event.preventDefault();
      event.returnValue = "";
    },
    { signal }
  );
}

function initAdmin() {
  initConfirmDialog();
  bindEvents();
  startSessionWatchers();

  if (backendMode === "error" || initError) {
    showFatalError(
      "Der Admin-Bereich konnte nicht geladen werden.",
      "Bitte laden Sie die Seite neu."
    );
    return;
  }

  subscribeConfig();

  window.setTimeout(() => {
    if (state.configLoaded || state.inAdmin) return;
    showFatalError(
      "Das Laden dauert zu lange.",
      "Bitte laden Sie die Seite neu."
    );
  }, 15000);
}

initAdmin();

