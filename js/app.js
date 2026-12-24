// Daily Diaries - app logic
// Data lives only in Cloud Firestore (users/{uid}/days/{date} and users/{uid}/tasks/{id}).
// Nothing is written to localStorage or sessionStorage.

import { initializeApp } from "https://www.gstatic.com/firebasejs/10.14.1/firebase-app.js";
import {
  getAuth, onAuthStateChanged, signInWithPopup, signInWithRedirect, GoogleAuthProvider,
  signOut, setPersistence, indexedDBLocalPersistence
} from "https://www.gstatic.com/firebasejs/10.14.1/firebase-auth.js";
import {
  initializeFirestore, memoryLocalCache,
  doc, collection, onSnapshot, setDoc, updateDoc, deleteDoc, addDoc, writeBatch, getDocs,
  serverTimestamp
} from "https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore.js";
import { firebaseConfig } from "./firebase-config.js";
import { QUOTES } from "./quotes.js";

/* ==========================================================================
   Constants
   ========================================================================== */

// The four priority buckets. Keys are kept from the earlier version so saved tasks still match.
const PRIORITIES = [
  { key: "urgent",   label: "High priority",              color: "#FDA4AF", hint: "Must do now" },
  { key: "normal",   label: "Medium priority",            color: "#FDE047", hint: "Should do soon" },
  { key: "okay",     label: "Low priority",               color: "#7DD3FC", hint: "Nice to do" },
  { key: "whenever", label: "Least priority",             color: "#52525B", hint: "When I have time" }
];
// Old saved values that map onto the four buckets above.
const LEGACY_PRIORITY = { none: "whenever" };
const normalizePriority = p => (p in LEGACY_PRIORITY ? LEGACY_PRIORITY[p] : (p ?? null));
// Fallback colour for tasks that are not yet in a bucket (not shown as a chip).
const UNSORTED = { key: null, label: "Not sorted", color: "#475569", hint: "Not prioritised yet" };
const PRIORITY_BY_KEY = Object.fromEntries(PRIORITIES.map(p => [p.key, p]));
// Short names for the one-line bucket summary on phones.
const SHORT_LABEL = { urgent: "High", normal: "Medium", okay: "Low", whenever: "Least" };

// Ratings are shown with a medal name first and the original day name second.
// Keys are unchanged, so existing saved ratings still match.
// Keys are unchanged from earlier versions, so saved ratings still match.
const RATINGS = [
  { key: "gold",    shape: "diamond", metal: "Diamond day",     title: "Standout day", desc: "I achieved something, made a difference, and this day stood out.", color: "#7DD3FC" },
  { key: "best",    shape: "gold",    metal: "Golden day",      title: "Best day",     desc: "I made good use of everything and I feel happy.",                   color: "#FDE047" },
  { key: "average", shape: "silver",  metal: "Silver day",      title: "Average day",  desc: "Some done, some not. Nothing spent, nothing bad.",                 color: "#CBD5E1" },
  { key: "wasted",  shape: "rust",    metal: "Rusty iron day",  title: "Wasted day",   desc: "A flop. The day was totally wasted.",                              color: "#C2410C" }
];

// The two entry lists. Each one is saved as an array on the day's page.
const ENTRY_KINDS = {
  // Affirmations are one saved list for every day (shared), not a list per day.
  affirmation: { field: "affirmationItems", shared: true, doc: "affirmations", legacy: () => [] },
  pray: { field: "prayItems", shared: true, doc: "pray", legacy: () => [] },
  why: { field: "whyItems", shared: true, doc: "why", legacy: () => [] },
  imprint: { field: "imprintItems", shared: true, doc: "imprint", legacy: () => [] },
  // The reflection questions: one saved list, kept when the day is cleared.
  question: { field: "questionItems", shared: true, doc: "questions", keepOnClear: true, legacy: () => DEFAULT_QUESTIONS.slice() },
  // Mistakes that cost me my life: one saved list for every day. Kept when the page is cleared, because it is a reminder.
  mistake: { field: "mistakeItems", shared: true, doc: "mistakes", keepOnClear: true, legacy: () => [] },
  // Today's priorities: one saved list, shown every day until it is changed. Kept when the page is cleared.
  priorities: { field: "priorityItems", shared: true, doc: "priorities", keepOnClear: true, legacy: () => [] },
  // Life Lessons: one saved list for every day. Kept when the page is cleared, like Mistakes.
  live: { field: "liveLessonItems", shared: true, doc: "liveLessons", keepOnClear: true, legacy: () => [] },
  // Today's goals: written for each day, like gratitude.
  goal: { field: "dailyGoalItems", legacy: () => [] },
  // Weekly wins: shown on Sundays only, written for that day, like Today's goals.
  win: { field: "weeklyWinItems", legacy: () => [] },
  gratitude: { field: "gratitudeItems", legacy: d => splitGratitude(d.gratitude || "") },
  release: { field: "frustrationItems", legacy: d => String(d.frustrations || "").split(/\r?\n/).map(s => s.trim()).filter(Boolean) }
};
// The reflection questions shown until the list is edited. Each one is saved as its own text.
const DEFAULT_QUESTIONS = [
  "Did I keep my promises to myself ?",
  "What could I have done better ?",
  "What must I face that I avoid ?",
  "Am I becoming who I want to be ?",
  "Did I make someone's day better ?",
  "Did I offer my work to Krishna ?",
  "What did I do toward a Diamond day ?",
  "Did I act from fear or from faith ?",
  "Did I say yes when I should say no ?",
  "What will future me thank me for ?",
  "What made Amma proud today ?",
  "What 15 min tomorrow moves my Why ?",
  "Who did I think of ? Did I reach out ?",
  "What am I pretending not to know ?",
  "Was I kind to myself today ?",
  "What did I get that I didn't earn ?",
  "What would I tell a friend now ?"
];
// items = saved entries; editing/draft = the open editor (saved only when the edit button is tapped again).
const entryState = {   // openFor: the day whose list is open (null = closed)
  gratitude: { items: [], editing: false, draft: [] },
  release: { items: [], editing: false, draft: [] },
  affirmation: { items: [], editing: false, draft: [] },
  pray: { items: [], editing: false, draft: [] },
  why: { items: [], editing: false, draft: [] },
  imprint: { items: [], editing: false, draft: [] },
  question: { items: [], editing: false, draft: [] },
  live: { items: [], editing: false, draft: [] },
  mistake: { items: [], editing: false, draft: [], rectified: false },
  priorities: { items: [], editing: false, draft: [] },
  win: { items: [], editing: false, draft: [] },
  goal: { items: [], editing: false, draft: [] }
};
const GRATITUDE_SPLIT = /(?=\bI\s*(?:['’]\s*m|\s+am)\s+grateful\b)/i;
// Diamond badge with a floating gem, a light sweep and twinkling sparkles (animated in styles.css).
const DIAMOND_SVG = `<svg class="badge-icon diamond" viewBox="0 0 64 64" aria-hidden="true"><defs><linearGradient id="dia-grad" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#F0FBFF"/><stop offset="0.5" stop-color="#7DD3FC"/><stop offset="1" stop-color="#38BDF8"/></linearGradient><clipPath id="dia-clip"><path d="M32 6 L56 26 L32 58 L8 26 Z"/></clipPath></defs><g class="gem"><path d="M32 6 L56 26 L32 58 L8 26 Z" fill="url(#dia-grad)"/><path d="M8 26 H56 M22 26 L32 6 L42 26 M22 26 L32 58 L42 26" fill="none" stroke="rgba(255,255,255,0.6)" stroke-width="1.4" stroke-linejoin="round"/><g clip-path="url(#dia-clip)"><rect class="shine" x="0" y="0" width="9" height="64" fill="rgba(255,255,255,0.85)"/></g></g><path class="spark s1" d="M54 4 L55.6 8.4 L60 10 L55.6 11.6 L54 16 L52.4 11.6 L48 10 L52.4 8.4 Z" fill="#ffffff"/><path class="spark s2" d="M10 2 L11.2 5.2 L14.4 6.4 L11.2 7.6 L10 10.8 L8.8 7.6 L5.6 6.4 L8.8 5.2 Z" fill="#ffffff"/><path class="spark s3" d="M58 44 L59 46.6 L61.6 47.6 L59 48.6 L58 51.2 L57 48.6 L54.4 47.6 L57 46.6 Z" fill="#E0F7FF"/></svg>`;
// Star-shaped badges for the Golden, Silver and Rusty iron days.
const BIG_STAR = "M32 4 L39.5 22.5 L59 24.5 L44 37.5 L48.5 57 L32 46.5 L15.5 57 L20 37.5 L5 24.5 L24.5 22.5 Z";
const SPARK_L = `<path class="spark s1" d="M54 4 L55.6 8.4 L60 10 L55.6 11.6 L54 16 L52.4 11.6 L48 10 L52.4 8.4 Z" fill="#FFFBEB"/>`;
const SPARK_R = `<path class="spark s2" d="M10 2 L11.2 5.2 L14.4 6.4 L11.2 7.6 L10 10.8 L8.8 7.6 L5.6 6.4 L8.8 5.2 Z" fill="#FFFBEB"/>`;
const GOLD_SVG = `<svg class="badge-icon gold" viewBox="0 0 64 64" aria-hidden="true"><defs><linearGradient id="gold-grad" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#FEF9C3"/><stop offset="0.45" stop-color="#FDE047"/><stop offset="1" stop-color="#CA8A04"/></linearGradient><radialGradient id="gold-radial"><stop offset="0" stop-color="#FDE047" stop-opacity="0.6"/><stop offset="1" stop-color="#FDE047" stop-opacity="0"/></radialGradient><clipPath id="gold-clip"><path d="${BIG_STAR}"/></clipPath></defs><circle class="glow" cx="32" cy="32" r="31" fill="url(#gold-radial)"/><g class="halo"><circle cx="32" cy="32" r="29" fill="none" stroke="#FDE047" stroke-width="1.2" stroke-dasharray="3 5"/></g><g class="body"><path d="${BIG_STAR}" fill="url(#gold-grad)" stroke="#EAB308" stroke-width="1.5" stroke-linejoin="round"/><g clip-path="url(#gold-clip)"><rect class="sheen" x="0" y="0" width="12" height="64" fill="rgba(255,255,255,0.85)"/></g></g>${SPARK_L}${SPARK_R}</svg>`;
// One crack line shared by the rusty star and the silver star, so the healing follows the same scratches exactly.
const CRACK_MAIN = "M36 6 L30 26 L38 40 L28 58";
const CRACK_BRANCHES = "M30 26 L19 31 L13 28 M38 40 L49 35 L57 38 M28 58 L22 51 L16 53 M36 6 L45 13 L52 10";
const CRACK_ALL = `${CRACK_MAIN} ${CRACK_BRANCHES}`;
const SILVER_SVG = `<svg class="badge-icon silver" viewBox="0 0 64 64" aria-hidden="true"><defs><linearGradient id="silver-grad" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#FFFFFF"/><stop offset="0.5" stop-color="#CBD5E1"/><stop offset="1" stop-color="#64748B"/></linearGradient><radialGradient id="heal-aura"><stop offset="0" stop-color="#A7F3D0" stop-opacity="0.55"/><stop offset="1" stop-color="#A7F3D0" stop-opacity="0"/></radialGradient><clipPath id="silver-clip"><path d="${BIG_STAR}"/></clipPath></defs><circle class="aura" cx="32" cy="32" r="31" fill="url(#heal-aura)"/><g class="body"><path d="${BIG_STAR}" fill="url(#silver-grad)" stroke="#94A3B8" stroke-width="1.5" stroke-linejoin="round"/><g clip-path="url(#silver-clip)"><rect class="sheen" x="0" y="0" width="10" height="64" fill="rgba(255,255,255,0.7)"/></g><g clip-path="url(#silver-clip)"><path class="scar" d="${CRACK_ALL}" fill="none" stroke="#64748B" stroke-width="0.6" stroke-linecap="round" stroke-linejoin="round"/><path class="heal seam-glow" pathLength="100" d="${CRACK_ALL}" fill="none" stroke="#6EE7B7" stroke-opacity="0.35" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/><path class="heal seam" pathLength="100" d="${CRACK_ALL}" fill="none" stroke="#F1F5F9" stroke-width="0.8" stroke-linecap="round" stroke-linejoin="round"/></g></g><circle class="glint" r="1.9" fill="#ECFDF5"><animateMotion dur="4.2s" repeatCount="indefinite" calcMode="linear" keyTimes="0;0.55;1" keyPoints="0;1;1" path="${CRACK_MAIN}"/></circle><g class="plus p1"><path d="M12 40 h4 M14 38 v4" stroke="#A7F3D0" stroke-width="1.6" stroke-linecap="round"/></g><g class="plus p2"><path d="M50 44 h4 M52 42 v4" stroke="#A7F3D0" stroke-width="1.6" stroke-linecap="round"/></g><g class="plus p3"><path d="M30 57 h3 M31.5 55.5 v3" stroke="#6EE7B7" stroke-width="1.4" stroke-linecap="round"/></g></svg>`;
const RUST_SVG = `<svg class="badge-icon rust" viewBox="0 0 64 64" aria-hidden="true"><defs><filter id="rust-grain" x="0" y="0" width="100%" height="100%"><feTurbulence type="fractalNoise" baseFrequency="0.85" numOctaves="2" seed="7" result="noise"/><feColorMatrix in="noise" type="matrix" values="0 0 0 0 0.35  0 0 0 0 0.12  0 0 0 0 0.03  0 0 0 -2.4 1.3" result="spots"/><feComposite in="spots" in2="SourceGraphic" operator="in" result="rustSpots"/><feMerge><feMergeNode in="SourceGraphic"/><feMergeNode in="rustSpots"/></feMerge></filter><linearGradient id="rust-grad" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#C2410C"/><stop offset="0.6" stop-color="#9A3412"/><stop offset="1" stop-color="#6B3A1F"/></linearGradient><clipPath id="rust-star"><path d="${BIG_STAR}"/></clipPath><clipPath id="rust-left"><polygon points="0,0 36,0 36,6 30,26 38,40 28,58 28,64 0,64"/></clipPath><clipPath id="rust-right"><polygon points="36,0 64,0 64,64 28,64 28,58 38,40 30,26 36,6"/></clipPath></defs><g class="body"><g class="shard shard-a"><path d="${BIG_STAR}" fill="url(#rust-grad)" stroke="#7C2D12" stroke-width="1.5" stroke-linejoin="round" filter="url(#rust-grain)" clip-path="url(#rust-left)"/></g><g class="shard shard-b"><path d="${BIG_STAR}" fill="url(#rust-grad)" stroke="#7C2D12" stroke-width="1.5" stroke-linejoin="round" filter="url(#rust-grain)" clip-path="url(#rust-right)"/></g><g clip-path="url(#rust-star)"><path class="crack" d="${CRACK_ALL}" fill="none" stroke="#1C0A02" stroke-width="1.8" stroke-linejoin="round" stroke-linecap="round"/></g></g><polygon class="flake f1" points="17,45 23,41 24,48" fill="#B45309"/><polygon class="flake f2" points="44,51 50,47 49,54" fill="#9A3412"/><polygon class="flake f3" points="30,56 35,53 34,59" fill="#B45309"/></svg>`;
const BADGE_SVG = { diamond: DIAMOND_SVG, gold: GOLD_SVG, silver: SILVER_SVG, rust: RUST_SVG };
const STAR_PATH ="M12 2.5l2.9 6.1 6.6.8-4.9 4.6 1.3 6.6L12 17.3 6.1 20.6l1.3-6.6-4.9-4.6 6.6-.8z";
const DOTS_SVG = `<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="9" cy="6" r="1.7"/><circle cx="15" cy="6" r="1.7"/><circle cx="9" cy="12" r="1.7"/><circle cx="15" cy="12" r="1.7"/><circle cx="9" cy="18" r="1.7"/><circle cx="15" cy="18" r="1.7"/></svg>`;
const TRASH_SVG = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13"/></svg>`;

/* ==========================================================================
   Firebase
   ========================================================================== */

const configured = firebaseConfig && !String(firebaseConfig.apiKey).startsWith("YOUR_");
let auth = null;
let db = null;

if (configured) {
  const app = initializeApp(firebaseConfig);
  auth = getAuth(app);
  // Keep the sign-in in IndexedDB (not localStorage).
  setPersistence(auth, indexedDBLocalPersistence).catch(() => {});
  // Firestore is the only place data is stored. The cache lives in memory
  // for this session only, so nothing is kept in the browser between visits.
  // Every device reads the same Firestore data, so all devices stay in sync.
  db = initializeFirestore(app, {
    localCache: memoryLocalCache()
  });
}

const dayRef = (uid, key) => doc(db, "users", uid, "days", key);
const tasksCol = uid => collection(db, "users", uid, "tasks");
const taskRef = (uid, id) => doc(db, "users", uid, "tasks", id);
const prefsRef = uid => doc(db, "users", uid, "settings", "blueprint");
// Saved lists: the built-in ones live in settings; a custom box keeps its list in its own box document.
const sharedRef = (uid, kind) => (ENTRY_KINDS[kind].customId
  ? doc(db, "users", uid, "boxes", ENTRY_KINDS[kind].customId)
  : doc(db, "users", uid, "settings", ENTRY_KINDS[kind].doc));

/* ==========================================================================
   Date and text helpers (function declarations are hoisted, so they are safe
   to call from the state block below)
   ========================================================================== */

function pad(n) { return String(n).padStart(2, "0"); }
function dateKey(d) { return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; }
function parseKey(k) { const [y, m, d] = k.split("-").map(Number); return new Date(y, m - 1, d); }
function addDays(k, n) { const d = parseKey(k); d.setDate(d.getDate() + n); return dateKey(d); }
function daysBetween(a, b) { return Math.round((parseKey(b) - parseKey(a)) / 864e5); }
function dayOfYear(k) { const d = parseKey(k); return Math.floor((d - new Date(d.getFullYear(), 0, 0)) / 864e5); }
function longDate(k) {
  return parseKey(k).toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" });
}
function shortDate(k) {
  return parseKey(k).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}
// Standard English for a task: one capital at the start, "I" as a capital, single spaces.
function capitalizeWords(s) {
  let t = s.replace(/\s+/g, " ").trim().replace(/[A-Za-z]+/g, w => SPOKEN_FIXES[w.toLowerCase()] ?? w);
  return t.replace(/^\p{Ll}/u, c => c.toUpperCase());
}
// Splits "I'm grateful to ... I'm grateful for ..." into separate entries.
function splitGratitude(text) {
  return text.split(GRATITUDE_SPLIT).map(s => s.replace(/\s+/g, " ").trim()).filter(Boolean);
}

/* ==========================================================================
   State
   ========================================================================== */

let user = null;
let today = dateKey(new Date());
let viewKey = today;
let dayData = {};
let tasks = [];
let dayUnsub = null;
let tasksUnsub = null;
let view = null;                // "dump" | "prioritize" | "buckets"; null until tasks load
let preparing = new Set();      // task ids being coloured in the prioritise step
let prepSession = new Set();    // every task sent to the prioritise step since the buckets were last shown
let dragging = false;
let pendingRender = false;
let taskSpeech = null;
let managerSpeech = null;
let activeMicStop = null;       // stops whichever microphone is currently on
let bucketIndex = 0;            // which priority bucket is shown (0-3)
let showAllBuckets = false;     // true: all four buckets visible at once
let bucketLock = false;         // true: the one-bucket / all-buckets choice is locked (double-click the button)
let prefsUnsub = null;          // listens to the saved bucket view + lock (users/{uid}/settings/blueprint)
const sharedUnsub = {};         // listens to each saved list (users/{uid}/settings/{affirmations|pray})
let dragEndedAt = 0;            // when the last task drag finished, so the click that follows it is ignored

/* ==========================================================================
   DOM refs
   ========================================================================== */

const $ = (sel, root = document) => root.querySelector(sel);
const els = {
  loading: $("#loading-screen"),
  auth: $("#auth-screen"),
  authError: $("#auth-error"),
  app: $("#app"),
  signin: $("#google-signin"),
  signout: $("#signout"),
  avatar: $("#user-avatar"),
  userInitial: $("#user-initial"),
  userMenuBtn: $("#user-menu-btn"),
  userMenuPop: $("#user-menu-pop"),
  prev: $("#prev-day"),
  next: $("#next-day"),
  jumpToday: $("#jump-today"),
  todayLabel: $("#today-label"),
  dateLong: $("#page-date-long"),
  page: $(".page"),
  noData: $("#no-data"),
  quoteText: $("#quote-text"),
  quoteAuthor: $("#quote-author"),
  saveStatus: $("#save-status"),
  submittedBadge: $("#submitted-badge"),
  entryInput: { gratitude: $("#gratitude-input"), release: $("#release-input"), affirmation: $("#affirm-input"), pray: $("#pray-input"), why: $("#why-input"), imprint: $("#imprint-input"), question: $("#question-input"), live: $("#live-input"), mistake: $("#mistake-input"), priorities: $("#priorities-input"), goal: $("#goal-input"), win: $("#wins-input") },
  entryList: { gratitude: $("#gratitude-list"), release: $("#release-list"), affirmation: $("#affirm-list"), pray: $("#pray-list"), why: $("#why-list"), imprint: $("#imprint-list"), question: $("#question-list"), live: $("#live-list"), mistake: $("#mistake-list"), priorities: $("#priorities-list"), goal: $("#goal-list"), win: $("#wins-list") },
  entryEdit: { gratitude: $("#gratitude-edit"), release: $("#release-edit"), affirmation: $("#affirm-edit"), pray: $("#pray-edit"), why: $("#why-edit"), imprint: $("#imprint-edit"), question: $("#reflection-edit"), live: $("#live-edit"), mistake: $("#mistake-edit"), priorities: $("#priorities-edit"), goal: $("#goal-edit"), win: $("#wins-edit") },
  boxGrid: $("#box-grid"),
  openAddBox: $("#open-add-box"),
  newBox: $("#new-box"),
  boxForm: $("#new-box-form"),
  boxTitle: $("#box-title"),
  boxSub: $("#box-sub"),
  boxError: $("#box-error"),
  viewDump: $("#view-dump"),
  viewPrioritize: $("#view-prioritize"),
  viewBuckets: $("#view-buckets"),
  taskForm: $("#task-form"),
  taskInput: $("#task-input"),
  dumpList: $("#dump-list"),
  dumpEmpty: $("#dump-empty"),
  dumpCount: $("#dump-count"),
  goPrioritize: $("#go-prioritize"),
  prioritizeList: $("#prioritize-list"),
  backDump: $("#back-dump"),
  showBuckets: $("#show-buckets"),
  addMore: $("#add-more"),
  buckets: $("#buckets"),
  bucketPrev: $("#bucket-prev"),
  bucketNext: $("#bucket-next"),
  bucketCurrent: $("#bucket-current"),
  bucketsEmpty: $("#buckets-empty"),
  completed: $("#completed-today"),
  completedCount: $("#completed-count"),
  completedList: $("#completed-list"),
  ratings: $("#ratings"),
  submitBtn: $("#submit-page"),
  clearBtn: $("#clear-page"),
  submitNote: $("#submit-note"),
  openManager: $("#open-manager"),
  toggleBuckets: $("#toggle-all-buckets"),
  lockBuckets: $("#lock-buckets"),
  backBuckets: $("#back-buckets"),
  unsortedNote: $("#unsorted-note"),
  blueprintCard: $("#blueprint-card"),
  pastNote: $("#past-note"),
  bucketSummary: $("#bucket-summary"),
  prioQuickSort: $("#prio-quick-sort"),
  managerQuickSort: $("#manager-quick-sort"),
  dayLockNote: $("#day-lock-note"),
  openPriorities: $("#open-priorities"),
  openReflection: $("#open-reflection"),
  openStars: $("#open-stars"),
  stars: $("#stars"),
  starsDone: $("#stars-done"),
  starsRated: $("#stars-rated"),
  calPrev: $("#cal-prev"),
  calNext: $("#cal-next"),
  calTitle: $("#cal-title"),
  calGrid: $("#cal-grid"),
  calLegend: $("#cal-legend"),
  manager: $("#manager"),
  managerList: $("#manager-list"),
  managerEmpty: $("#manager-empty"),
  managerCount: $("#manager-count"),
  winsCard: $("#wins-card"),
  winsDivider: $("#wins-divider"),
  openForgiveness: $("#open-forgiveness"),
  forgiveness: $("#forgiveness"),
  forgivenessList: $("#forgiveness-list"),
  forgivenessForm: $("#forgiveness-form"),
  forgivenessInput: $("#forgiveness-input"),
  forgivenessEmpty: $("#forgiveness-empty"),
  forgivenessCount: $("#forgiveness-count"),
  toast: $("#toast")
};

/* ==========================================================================
   UI helpers
   ========================================================================== */

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v === undefined || v === null || v === false) continue;
    if (k === "class") node.className = v;
    else if (k === "text") node.textContent = v;
    else if (k === "style") {
      for (const [sk, sv] of Object.entries(v)) {
        if (sk.startsWith("--")) node.style.setProperty(sk, sv); else node.style[sk] = sv;
      }
    } else if (k.startsWith("on")) node.addEventListener(k.slice(2), v);
    else node.setAttribute(k, v === true ? "" : String(v));
  }
  // Phone keyboards label the Enter key as "Enter" (not "Next"), so it saves the entry instead of jumping to the next box.
  if (tag === "input" || tag === "textarea") node.enterKeyHint = "enter";
  children.flat().forEach(c => { if (c !== null && c !== undefined) node.append(c); });
  return node;
}

let toastTimer = null;
function toast(msg, ms = 2600) {
  els.toast.textContent = msg;
  els.toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { els.toast.hidden = true; }, ms);
}

function setStatus(text, kind = "") {
  if (!els.saveStatus) return;   // the saving text is not shown on the page
  els.saveStatus.textContent = text;
  els.saveStatus.className = "save-status " + kind;
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

// A task starts on the day it was added for (createdOn), so a task for a future day stays hidden until then.
const startedBy = (t, key) => !t.createdOn || t.createdOn <= key;

function openTasks() {
  return tasks
    .filter(t => t.status !== "done" && startedBy(t, today))
    .sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
}
// Dump = added but not yet prioritised (no colour).
const dumpTasks = () => dayScopeTasks().filter(t => !t.priority);
const sortedTasks = () => openTasks().filter(t => !!t.priority);

// Past and future days show only the tasks added for that specific day, in a bucket, and not yet
// completed. Carried-over tasks never appear on any day except today. A future day with nothing added
// for it has empty buckets.
function tasksAddedOn(key) {
  return tasks
    .filter(t => t.priority && t.status !== "done" && t.createdOn === key)
    .sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
}
const isFutureView = () => viewKey > today;
const isPastView = () => viewKey !== today;   // any day other than today: the board shows that day's own tasks
const isReadOnlyDay = () => viewKey < today;  // earlier days are read only; future days work like today
const boardTasks = () => (isPastView() ? tasksAddedOn(viewKey) : sortedTasks());

// The task list the blueprint works on for the day on screen. Today: every open task that has started.
// A future day: only the open tasks added for that day, so its blueprint starts empty.
const dayScopeTasks = () => (isFutureView()
  ? tasks.filter(t => t.status !== "done" && t.createdOn === viewKey).sort((a, b) => (a.order ?? 0) - (b.order ?? 0))
  : openTasks());

function nextOrder() {
  const open = openTasks();
  return open.length ? Math.max(...open.map(t => t.order ?? 0)) + 1 : 0;
}

function svgFromString(markup) {
  const wrap = document.createElement("span");
  wrap.innerHTML = markup;
  return wrap.firstElementChild;
}

function checkSvg() {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  const p = document.createElementNS(ns, "path");
  p.setAttribute("d", "M5 12.5l4.5 4.5L19 7.5");
  svg.append(p);
  return svg;
}

function badgeIcon(r) {
  const holder = document.createElement("span");
  holder.innerHTML = BADGE_SVG[r.shape];
  return holder.firstElementChild;
}

function svgStar() {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("class", "star");
  svg.setAttribute("aria-hidden", "true");
  const path = document.createElementNS(ns, "path");
  path.setAttribute("d", STAR_PATH);
  svg.append(path);
  return svg;
}

/* ==========================================================================
   Auth
   ========================================================================== */

function showScreen(name) {
  els.loading.hidden = name !== "loading";
  els.auth.hidden = name !== "auth";
  els.app.hidden = name !== "app";
}

if (!configured) {
  showScreen("auth");
  els.signin.disabled = true;
  els.authError.hidden = false;
  els.authError.textContent = "Add your Firebase config in js/firebase-config.js to start.";
} else {
  onAuthStateChanged(auth, u => {
    if (u) {
      user = u;
      if (u.photoURL) {
        els.avatar.src = u.photoURL;
        els.avatar.hidden = false;
        els.userInitial.hidden = true;
      } else {
        // No photo: show the first letter of the name instead.
        els.avatar.hidden = true;
        els.userInitial.textContent = (u.displayName || u.email || "?").trim().charAt(0).toUpperCase();
        els.userInitial.hidden = false;
      }
      showScreen("app");
      startListeners();
      renderDate();
      renderQuote();
      // Rebuild the medals now the app is visible. Cards built while the app was hidden can show blank.
      els.ratings.innerHTML = "";
      renderRatings();
    } else {
      user = null;
      stopListeners();
      showScreen("auth");
    }
  });

  els.signin.addEventListener("click", async () => {
    els.authError.hidden = true;
    const provider = new GoogleAuthProvider();
    provider.setCustomParameters({ prompt: "select_account" });
    try {
      await signInWithPopup(auth, provider);
    } catch (err) {
      const code = err?.code || "";
      if (code === "auth/popup-blocked" || code === "auth/operation-not-supported-in-this-environment") {
        // Installed PWAs on phones often can't open popups; use a full-page redirect.
        await signInWithRedirect(auth, provider);
      } else if (code !== "auth/popup-closed-by-user" && code !== "auth/cancelled-popup-request") {
        els.authError.hidden = false;
        els.authError.textContent = "Sign-in failed: " + (err.message || code);
      }
    }
  });

  // Profile picture opens a small menu with Sign out. With a mouse, hovering over it opens the menu too.
  let menuByHover = false;   // true while the menu is open because the mouse is over it
  const setUserMenu = open => {
    els.userMenuPop.hidden = !open;
    els.userMenuBtn.setAttribute("aria-expanded", String(open));
    if (!open) menuByHover = false;
  };
  let menuHoverTimer = null;
  const menuWrap = els.userMenuBtn.closest(".user-menu");
  menuWrap.addEventListener("pointerenter", e => {
    if (e.pointerType !== "mouse") return;
    clearTimeout(menuHoverTimer);
    if (els.userMenuPop.hidden) { setUserMenu(true); menuByHover = true; }
  });
  menuWrap.addEventListener("pointerleave", e => {
    if (e.pointerType !== "mouse") return;
    // A short wait lets the pointer cross the gap between the icon and the menu.
    menuHoverTimer = setTimeout(() => { if (menuByHover) setUserMenu(false); }, 250);
  });
  els.userMenuBtn.addEventListener("click", e => {
    e.stopPropagation();
    // Clicking a menu that the hover opened keeps it open.
    if (!els.userMenuPop.hidden && menuByHover) { menuByHover = false; return; }
    setUserMenu(els.userMenuPop.hidden);
  });
  document.addEventListener("click", e => {
    if (!els.userMenuPop.hidden && !e.target.closest(".user-menu")) setUserMenu(false);
  });
  document.addEventListener("keydown", e => {
    if (e.key === "Escape") setUserMenu(false);
  });

  els.signout.addEventListener("click", async () => {
    setUserMenu(false);
    await flushSave();
    await signOut(auth);
  });
}

/* ==========================================================================
   Firestore listeners
   ========================================================================== */

function startListeners() {
  stopListeners();
  subscribeDay();
  tasksUnsub = onSnapshot(tasksCol(user.uid), snap => {
    tasks = snap.docs.map(d => {
      const data = d.data();
      return { id: d.id, ...data, priority: normalizePriority(data.priority) };
    });
    if (view === null) showView(sortedTasks().length ? "buckets" : "dump");
    refreshTasksUI();
  }, err => toast("Could not load tasks: " + err.message, 5000));
  // The one-bucket / all-buckets choice and its lock are saved, so every device shows the same view.
  prefsUnsub = onSnapshot(prefsRef(user.uid), snap => {
    const p = snap.data() || {};
    bucketLock = !!p.locked;
    applyBucketMode(!!p.showAll);
  }, () => {});
  // Affirmations and prayers are saved lists (not per day): every device shows the same lists.
  for (const kind of Object.keys(ENTRY_KINDS).filter(k => ENTRY_KINDS[k].shared)) {
    sharedUnsub[kind] = onSnapshot(sharedRef(user.uid, kind), snap => {
      const s = entryState[kind];
      if (s.editing) return;   // keep an open editor's draft
      const saved = snap.data()?.items;
      s.items = Array.isArray(saved) ? saved : ENTRY_KINDS[kind].legacy();
      if (kind === "mistake") {
        s.items = s.items.map(mistakeOf);
        s.rectified = !!snap.data()?.rectified;
      }
      renderEntries(kind);
      setEntryButton(kind);
    }, () => {});
  }
  startBoxes();
  startForgiveness();
  startGoalTimelines();
}

function stopListeners() {
  if (dayUnsub) dayUnsub();
  if (tasksUnsub) tasksUnsub();
  if (prefsUnsub) prefsUnsub();
  if (boxesUnsub) boxesUnsub();
  if (forgivenessUnsub) forgivenessUnsub();
  forgivenessUnsub = null;
  if (goalTimelinesUnsub) goalTimelinesUnsub();
  goalTimelinesUnsub = null;
  goalTimelines = [];
  fg.items = [];
  for (const kind of Object.keys(ENTRY_KINDS)) if (ENTRY_KINDS[kind].customId) removeCustomBox(kind);
  for (const kind of Object.keys(sharedUnsub)) {
    sharedUnsub[kind]();
    delete sharedUnsub[kind];
    entryState[kind].items = [];
  }
  dayUnsub = tasksUnsub = prefsUnsub = boxesUnsub = null;
  tasks = [];
  dayData = {};
  view = null;
}

function subscribeDay() {
  if (dayUnsub) dayUnsub();
  dayData = {};
  dayUnsub = onSnapshot(dayRef(user.uid, viewKey), snap => {
    dayData = snap.data() || {};
    applyDay();
  }, err => toast("Could not load this page: " + err.message, 5000));
}

// The reflection questions are a saved list (see ENTRY_KINDS.question), shown by syncEntries.
function applyDay() {
  syncEntries();
  renderRatings();
  renderSubmitState();
  renderQuote();
  renderCompleted();
}

/* ==========================================================================
   Saving (gratitude & letting-go text, autosave to Firestore)
   ========================================================================== */

// Commits any open entry editor, so nothing is lost when the page changes or closes.
// Each save captures its date synchronously, so this is safe to call just before the date changes.
function flushSave() {
  return Promise.all([...Object.keys(ENTRY_KINDS)
    .filter(kind => entryState[kind].editing)
    .map(kind => finishEntryEdit(kind))]);
}

// Leaving or hiding the app saves whatever is open: entry editors, and a task whose text is being edited.
// Blurring the box runs its own save.
function saveOpenEdits() {
  const active = document.activeElement;
  if (active?.classList?.contains("task-edit")) active.blur();
  flushSave();
}
window.addEventListener("pagehide", saveOpenEdits);
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "hidden") saveOpenEdits();
  if (document.visibilityState === "visible") rolloverIfNewDay();
});

/* ==========================================================================
   Entries: gratitude and letting go
   Speak or type, then press Enter or tap the mic again. The text is tidied
   up and added as an entry. The edit button opens the list for changes
   (edit text, delete lines); tapping it again saves.
   ========================================================================== */

// Common spelling and contraction slips, from speech or typing. Keys are lower case.
const SPOKEN_FIXES = {
  i: "I", im: "I'm", ive: "I've", id: "I'd", hes: "he's", shes: "she's", weve: "we've",
  youre: "you're", theyre: "they're", thats: "that's", whats: "what's", theres: "there's", heres: "here's", lets: "let's",
  dont: "don't", doesnt: "doesn't", didnt: "didn't", cant: "can't", wont: "won't", isnt: "isn't", arent: "aren't",
  wasnt: "wasn't", werent: "weren't", havent: "haven't", hasnt: "hasn't", couldnt: "couldn't", shouldnt: "shouldn't", wouldnt: "wouldn't",
  recieve: "receive", teh: "the", becuase: "because", becasue: "because", definately: "definitely", seperate: "separate",
  occured: "occurred", untill: "until", alot: "a lot", freind: "friend", beleive: "believe", wierd: "weird", acheive: "achieve",
  tommorow: "tomorrow", tomorow: "tomorrow", neccessary: "necessary", goverment: "government", familly: "family",
  happyness: "happiness", thier: "their", accomodate: "accommodate", embarass: "embarrass", grattitude: "gratitude",
  gratefull: "grateful", greatful: "grateful", thankyou: "thank you", thanku: "thank you", realy: "really", truely: "truly",
  wich: "which", peice: "piece", enviroment: "environment", finaly: "finally", suprise: "surprise", begining: "beginning",
  occassion: "occasion", recomend: "recommend", existance: "existence", sincerly: "sincerely"
};

// Rule-based tidy-up: removes filler sounds, fixes common slips, repeated words,
// spacing around punctuation, capital letters at sentence starts, and a final full stop.
function tidyText(raw) {
  let s = String(raw ?? "").replace(/\s+/g, " ").trim();
  if (!s) return "";
  s = s.replace(/\b(?:um+|uh+|erm+|hmm+)\b[,.]?\s*/gi, "");
  s = s.replace(/[A-Za-z]+/g, w => SPOKEN_FIXES[w.toLowerCase()] ?? w);
  s = s.replace(/\b([A-Za-z]+)(\s+\1\b)+/gi, "$1");
  s = s.replace(/\s+([,.!?;:])/g, "$1").replace(/([,.!?;:])(?=[A-Za-z])/g, "$1 ");
  s = s.replace(/(^|[.!?]\s+)([a-z])/g, (m, p, c) => p + c.toUpperCase());
  s = s.replace(/\s+/g, " ").trim();
  if (!/[.!?]$/.test(s)) s += ".";
  return s;
}

// Words that start a question, so a question ends with "?" even when it was typed or spoken without one.
const QUESTION_START = /^(did|do|does|am|is|are|was|were|will|would|can|could|should|shall|have|has|what|why|how|when|where|who|whom|which)\b/i;

// Standard English for a reflection question: sentence capital, "I" capitalised, spacing and a closing mark.
function tidyQuestion(raw) {
  let s = String(raw ?? "").replace(/\s+/g, " ").trim();
  if (!s) return "";
  s = s.replace(/[A-Za-z]+/g, w => SPOKEN_FIXES[w.toLowerCase()] ?? w);
  s = s.replace(/\s+([,.!?;:])/g, "$1").replace(/([,;:])(?=[A-Za-z])/g, "$1 ");
  s = s.replace(/^[a-z]/, c => c.toUpperCase());
  if (!/[.?!]$/.test(s)) s += QUESTION_START.test(s) ? "?" : ".";
  return s;
}

// Mistakes are saved as {text, opp}: the mistake and its opposite. Older mistakes were plain text.
const mistakeOf = x => (typeof x === "string" ? { text: x, opp: "" } : { text: String(x?.text ?? ""), opp: String(x?.opp ?? "") });
// The opposite is a short phrase: spaces tidied, first letter capital, no full stop added.
const tidyOpposite = raw => { const s = String(raw ?? "").replace(/\s+/g, " ").trim(); return s.charAt(0).toUpperCase() + s.slice(1); };
const cleanMistakes = list => list.map(m => { const text = tidyText(m.text); return text ? { text, opp: tidyOpposite(m.opp) } : null; }).filter(Boolean);

// Today's priorities: a dash on its own (typed, then Enter) adds a divider line to the list. It can be reordered like any priority.
const PRIORITY_LINE = "---";
const isDashOnly = raw => /^[-–—]+$/.test(String(raw ?? "").trim());
const isLineItem = (kind, text) => kind === "priorities" && isDashOnly(text);

// Turns raw entry text into saved entries. Gratitude may hold several "I'm grateful..." sentences.
function cleanEntries(kind, texts) {
  if (kind === "question") return texts.map(tidyQuestion).filter(Boolean);
  if (kind === "priorities") return texts.map(t => (isDashOnly(t) ? PRIORITY_LINE : tidyText(t))).filter(Boolean);
  return texts.flatMap(t => {
    const tidy = tidyText(t);
    if (!tidy) return [];
    return kind === "gratitude" ? splitGratitude(tidy) : [tidy];
  });
}

const MIC_SVG = `<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5 11a7 7 0 0 0 14 0M12 18v3"/></svg>`;
const PENCIL_SVG = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 20h4L19 9l-4-4L4 16v4z"/><path d="M13.5 6.5l4 4"/></svg>`;
const CHECK_SVG = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12.5l4.2 4.2L19 7"/></svg>`;

const currentEntries = kind => (entryState[kind].editing ? entryState[kind].draft : entryState[kind].items);

// Takes the saved entries from the day's page, unless an editor is open (its draft is kept).
function syncEntries() {
  for (const kind of Object.keys(ENTRY_KINDS)) {
    const s = entryState[kind];
    if (s.editing || ENTRY_KINDS[kind].shared) continue;
    const saved = dayData[ENTRY_KINDS[kind].field];
    s.items = Array.isArray(saved) ? saved : ENTRY_KINDS[kind].legacy(dayData);
  }
  renderAllEntries();
}

function renderAllEntries() {
  for (const kind of Object.keys(ENTRY_KINDS)) {
    renderEntries(kind);
    setEntryButton(kind);
  }
}

// One drag for every reorderable list. The dragged row follows the finger and the other rows slide aside
// (animated) to show where it will land. Positions are measured once, when the drag starts, so rows never
// flip back and forth. Letting go calls onDrop(order, rows): order lists the starting row numbers in their new order.
function startReorder(e, row, onDrop) {
  if (e.button > 0) return;
  e.preventDefault();
  const list = row.parentElement;
  const rows = [...list.children];
  const n = rows.length;
  const from = rows.indexOf(row);
  const tops = rows.map(r => r.offsetTop);
  const heights = rows.map(r => r.offsetHeight);
  const gap = n > 1 ? tops[1] - (tops[0] + heights[0]) : 0;
  const step = heights[from] + gap;   // how far the other rows slide when the dragged row passes them
  const pid = e.pointerId;
  // Document coordinates, so a page scroll moves the dragged row with the pointer.
  let lastY = e.clientY;
  const startY = e.clientY + window.scrollY;
  let target = from;
  let scrollFrame = 0;
  row.classList.add("entry-dragging");
  row.style.position = "relative";
  row.style.zIndex = "5";
  rows.forEach((r, k) => { if (k !== from) r.style.transition = "transform 160ms ease"; });

  const reset = () => rows.forEach(r => {
    r.style.transition = ""; r.style.transform = ""; r.style.position = ""; r.style.zIndex = "";
    r.classList.remove("entry-dragging");
  });
  const update = () => {
    const minDy = -tops[from];
    const maxDy = tops[n - 1] + heights[n - 1] - (tops[from] + heights[from]);
    const dy = Math.max(minDy, Math.min(maxDy, lastY + window.scrollY - startY));
    row.style.transform = `translateY(${dy}px)`;
    const mid = tops[from] + dy + heights[from] / 2;
    target = 0;
    for (let k = 0; k < n; k++) if (k !== from && tops[k] + heights[k] / 2 < mid) target++;
    for (let k = 0; k < n; k++) {
      if (k === from) continue;
      let shift = 0;
      if (from < k && k <= target) shift = -step;   // rows the dragged row has passed move up
      else if (target <= k && k < from) shift = step;   // rows it has moved above move down
      rows[k].style.transform = shift ? `translateY(${shift}px)` : "";
    }
  };
  const move = ev => {
    if (ev.pointerId !== pid) return;
    lastY = ev.clientY;
    update();
  };
  // Scroll the page while the dragged row is near the top (below the sticky bar) or the bottom of the screen.
  const EDGE = 90;
  const autoScroll = () => {
    const barBottom = document.querySelector(".topbar")?.getBoundingClientRect().bottom ?? 0;
    const top = barBottom + 8;
    const bottom = window.innerHeight - 8;
    let speed = 0;
    if (lastY < top + EDGE) speed = -Math.min(24, (top + EDGE - lastY) / 3 + 4);
    else if (lastY > bottom - EDGE) speed = Math.min(24, (lastY - (bottom - EDGE)) / 3 + 4);
    if (speed) { window.scrollBy(0, speed); update(); }
    scrollFrame = requestAnimationFrame(autoScroll);
  };
  scrollFrame = requestAnimationFrame(autoScroll);
  const finish = (ev, cancelled) => {
    if (ev.pointerId !== pid) return;
    cancelAnimationFrame(scrollFrame);
    window.removeEventListener("pointermove", move);
    window.removeEventListener("pointerup", end);
    window.removeEventListener("pointercancel", cancel);
    if (cancelled || target === from) { reset(); return; }
    const order = rows.map((_, k) => k).filter(k => k !== from);
    order.splice(target, 0, from);
    reset();
    onDrop(order, rows);
  };
  const end = ev => finish(ev, false);
  const cancel = ev => finish(ev, true);
  window.addEventListener("pointermove", move);
  window.addEventListener("pointerup", end);
  window.addEventListener("pointercancel", cancel);
}

// Drag an entry by its handle. Letting go puts the draft in the new order.
function startEntryDrag(e, row, kind) {
  startReorder(e, row, order => {
    const s = entryState[kind];
    if (!s.editing) return;
    s.draft = order.map(i => s.draft[i]);   // the text as typed, in the new order
    renderEntries(kind);
  });
}

// Soft hyphens let long words break at the end of a justified line, so the gaps between words stay even.
// Only what is shown gets them; the saved text never does. Until the hyphenator loads, text shows as typed.
let hyphenateEn = null;
Promise.resolve(window.Hyphenopoly?.hyphenators?.["en-us"])
  .then(fn => { hyphenateEn = typeof fn === "function" ? fn : null; renderAllEntries(); })
  .catch(() => {});
/* ==========================================================================
   Even justified lines (saved entries): Knuth-Plass line breaking
   The whole entry is broken into lines at once, the way professional typesetting does it. The method
   chooses the line ends and the hyphen points so that every line needs about the same stretch.
   Each line is justified by its spaces only, so letters are never spaced apart.
   Only the display changes; the saved text is never altered.
   ========================================================================== */
const KP_STRETCH = 0.5;         // a space may stretch by up to half its width...
const KP_SHRINK = 0.33;         // ...or shrink by a third of its width
const KP_HYPHEN_PENALTY = 200;  // cost of breaking a word with a hyphen (lower = more hyphens)
const KP_MAX_EXTRA = 1.5;       // most a space may grow (in space widths) before a line is left ragged, with natural spacing
const kpCtx = document.createElement("canvas").getContext("2d");
const capFirst = s => s.charAt(0).toUpperCase() + s.slice(1);

// The entry as pieces. Each piece is a part of a word; "after" says what comes next:
// "space" (between words), "hyph" (a hyphen point inside a word), or null (the end).
function entryPieces(text) {
  const pieces = [];
  text.split(/\s+/).filter(Boolean).forEach(word => {
    const segs = (hyphenateEn ? hyphenateEn(word) : word).split("­").filter(Boolean);
    segs.forEach((seg, i) => pieces.push({ t: i === 0 ? capFirst(seg) : seg, after: i < segs.length - 1 ? "hyph" : "space" }));
  });
  if (pieces.length) pieces[pieces.length - 1].after = null;
  return pieces;
}

// Chooses the line breaks with the least total unevenness (dynamic programming over every possible break).
// Returns the lines as { s, e, nat, spaces }: first piece, last piece, natural width, spaces inside.
function kpBreak(pieces, widths, sp, hyW, W) {
  const n = pieces.length;
  const pre = [0];
  for (let i = 0; i < n; i++) pre.push(pre[i] + widths[i] + (i < n - 1 && pieces[i].after === "space" ? sp : 0));
  const spaceCount = [0];
  for (let i = 0; i < n; i++) spaceCount.push(spaceCount[i] + (pieces[i].after === "space" ? 1 : 0));
  const natural = (s, e) => pre[e + 1] - pre[s]
    - (e < n - 1 && pieces[e].after === "space" ? sp : 0)
    + (e < n - 1 && pieces[e].after === "hyph" ? hyW : 0);

  const best = Array(n + 1).fill(Infinity);
  const from = Array(n + 1).fill(-1);
  best[0] = 0;
  for (let s = 0; s < n; s++) {
    if (best[s] === Infinity) continue;
    for (let e = s; e < n; e++) {
      const nat = natural(s, e);
      const spaces = spaceCount[e] - spaceCount[s];
      const diff = W - nat;
      const last = e === n - 1;
      let cost;
      if (last) {
        // The last line of an entry keeps its natural spacing, so it only has to fit.
        cost = diff >= -0.5 ? 0 : 1e6;
      } else if (diff >= 0) {
        if (!spaces) cost = 1e6;   // a lone word with room to spare looks bad
        else {
          // t = how far each space has to grow, in space widths. Small t: justified, cheap.
          // Large t: left ragged (natural spacing). A ragged line costs less the fuller it is, so words are not pushed down needlessly.
          const t = diff / spaces / sp;
          cost = t > KP_MAX_EXTRA
            ? (1 + 300 + 500 * diff / W) ** 2
            : (1 + 100 * t ** 3) ** 2;
        }
      } else {
        if (!spaces) cost = 1e6;   // one word longer than the line: it has to overflow
        else {
          const r = -diff / (spaces * sp * KP_SHRINK);
          if (r > 1) break;         // too wide even when squeezed; longer lines are worse
          cost = (1 + Math.min(1e4, 100 * r ** 3)) ** 2;
        }
      }
      if (!last && pieces[e].after === "hyph") cost += KP_HYPHEN_PENALTY ** 2;
      const total = best[s] + cost;
      if (total < best[e + 1]) { best[e + 1] = total; from[e + 1] = s; }
    }
  }
  if (best[n] === Infinity) return null;
  const lines = [];
  for (let k = n; k > 0; k = from[k]) {
    const s = from[k], e = k - 1;
    lines.unshift({ s, e, nat: natural(s, e), spaces: spaceCount[e] - spaceCount[s] });
  }
  return lines;
}

// Lays out one saved entry. Falls back to the plain text if it cannot be measured yet.
function layoutEntry(li) {
  const text = li.dataset.src;
  if (text === undefined) return;
  const cs = getComputedStyle(li);
  const W = li.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight) - 1;
  li.textContent = "";
  li.style.textAlign = "left";
  if (W <= 0) { li.textContent = text; return; }
  kpCtx.font = `${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;
  const measure = str => kpCtx.measureText(str).width;
  const pieces = entryPieces(text);
  if (!pieces.length) return;
  const widths = pieces.map(p => measure(p.t));
  const sp = measure(" ");
  const hyW = measure("-");
  const lines = kpBreak(pieces, widths, sp, hyW, W);
  if (!lines) { li.textContent = text; return; }
  lines.forEach((ln, idx) => {
    const last = idx === lines.length - 1;
    let str = "";
    for (let i = ln.s; i <= ln.e; i++) {
      str += pieces[i].t;
      if (i < ln.e && pieces[i].after === "space") str += " ";
    }
    if (!last && pieces[ln.e].after === "hyph") str += "-";
    // Each line's spare width goes into its spaces only (the letters keep their normal spacing).
    // Justified: the spare width goes into the spaces. Ragged (too loose, or the last line): natural spacing.
    const diff = W - ln.nat;
    const extra = last || !ln.spaces ? 0 : (diff < 0 || diff / ln.spaces <= KP_MAX_EXTRA * sp ? diff / ln.spaces : 0);
    const line = document.createElement("span");
    line.style.cssText = `display:block;white-space:nowrap;text-transform:none;word-spacing:${extra.toFixed(2)}px`;
    line.textContent = str;
    li.append(line);
  });
}

// ---- end of line layout ----
function queueLayout(list) {
  if (!layoutQueue.size) requestAnimationFrame(() => {
    layoutQueue.forEach(l => l.querySelectorAll(":scope > li[data-src]").forEach(layoutEntry));
    layoutQueue.clear();
  });
  layoutQueue.add(list);
}
const layoutQueue = new Set();
function relayoutAll() { document.querySelectorAll(".numbered-list > li[data-src]").forEach(layoutEntry); }
// Re-lay out when the page width changes (turning a phone, resizing a window) and once the font has loaded.
let layoutWidth = 0;
new ResizeObserver(entries => {
  const w = Math.round(entries[0].contentRect.width);
  if (w !== layoutWidth) { layoutWidth = w; relayoutAll(); }
}).observe(els.page);
document.fonts?.ready.then(relayoutAll);

// Phones: the side-by-side sections stack, so each one gets the dotted divider after it (the same one used between sections).
// Laptops keep the two columns, so the dividers are added on phone screens only.
const DOT_DIVIDER = '<div class="divider divider-dots pair-divider" aria-hidden="true">' +
  '<span class="cl"><i></i><i></i><i class="orb"></i><i></i><i></i></span>'.repeat(5) + '</div>';
const phoneMedia = window.matchMedia("(max-width: 899px)");
function syncPairDividers() {
  document.querySelectorAll(".pair-divider").forEach(d => d.remove());
  if (!phoneMedia.matches) return;
  // Every box in a grid that has another box after it gets a divider, unless one is already there.
  // Find every target first: inserting one divider moves the positions of the others.
  const targets = [...document.querySelectorAll(".pair-grid > .card")]
    .filter(card => card.nextElementSibling && !card.nextElementSibling.classList.contains("divider"));
  targets.forEach(node => node.insertAdjacentHTML("afterend", DOT_DIVIDER));
}
phoneMedia.addEventListener("change", syncPairDividers);
syncPairDividers();

// Gratitude and Let It Go start closed: a faded preview of the first entry. Pressing it opens the full list.
// The list opens when you log something in it, and closes again on another day or after a reload.
// Mistakes start closed the same way.
const COLLAPSIBLE_KINDS = new Set(["gratitude", "release", "mistake"]);
// Justified line by line (the same as Gratitude and Let It Go): Gratitude and Let It Go.
// Left-aligned: My Why, Affirmations, Pray, Imprint, Life Lessons, Mistakes, Today's priorities, Today's goals and the Reflection questions.
const LEFT_ALIGNED_KINDS = new Set(["why", "affirmation", "pray", "imprint", "live", "question", "mistake", "priorities", "goal", "win"]);
// Mistakes, when closed, show every entry as a one-line preview, clipped to the box's height on laptops.
const PREVIEW_ALL_KINDS = new Set(["mistake"]);
const JUSTIFIED_KINDS = new Set(Object.keys(ENTRY_KINDS).filter(k => !LEFT_ALIGNED_KINDS.has(k)));
// Returns the text with every "smart goal" or "smart code" (any capitals, any spacing) wrapped in a highlight.
// Only that phrase is wrapped; the rest of the text stays plain.
function highlightSmartCode(text) {
  const frag = document.createDocumentFragment();
  let last = 0;
  for (const m of String(text).matchAll(/smart\s+(goal|code)/gi)) {
    if (m.index > last) frag.append(text.slice(last, m.index));
    // "smart goal" opens its timeline when tapped. "smart code" is only highlighted.
    const isGoal = m[1].toLowerCase() === "goal";
    frag.append(el("mark", { class: "smart-code-hl" + (isGoal ? " smart-goal-link" : ""), text: m[0] }));
    last = m.index + m[0].length;
  }
  if (last < text.length) frag.append(text.slice(last));
  return frag;
}

function renderEntries(kind) {
  if (kind === "mistake") return renderMistakes();
  const s = entryState[kind];
  const list = els.entryList[kind];
  const items = currentEntries(kind);
  const open = s.openFor === viewKey;
  const collapsed = COLLAPSIBLE_KINDS.has(kind) && !s.editing && !open && items.length > 0;
  list.innerHTML = "";
  list.classList.remove("is-preview-all");
  (collapsed ? items.slice(0, 1) : items).forEach((text, i) => {
    if (!s.editing) {
    if (collapsed) {
      // A faded one-line preview. Clicking anywhere in the box opens the whole list (see the click handler below).
      list.append(el("li", { text, class: "is-preview" }));
      return;
    }
    // Today's priorities: "smart code" is highlighted, and a divider line is shown as a line. Other boxes keep plain text.
    const li = kind === "priorities"
      ? (isLineItem(kind, text) ? el("li", { class: "entry-line", "aria-label": "Divider line" }, el("span", { class: "line-bar" })) : el("li", {}, highlightSmartCode(text)))
      : el("li", { text });
    // Tapping "smart goal" opens this priority's goal timeline.
    if (kind === "priorities") li.querySelectorAll(".smart-goal-link").forEach(link => {
      link.tabIndex = 0;
      link.setAttribute("role", "button");
      link.title = "Open the timeline for this goal";
      link.addEventListener("click", () => openGoalTimeline(text));
      link.addEventListener("keydown", e => { if (e.key === "Enter") openGoalTimeline(text); });
    });
    // Entries are laid out line by line (justified).
    if (JUSTIFIED_KINDS.has(kind)) { li.dataset.src = text; list.append(li); queueLayout(list); return; }
    list.append(li);
    return;
  }
    // A wrapping box that grows to show the whole entry at a glance (Enter adds no new line).
    const isLine = isLineItem(kind, text);
    const input = isLine ? el("span", { class: "line-bar" }) : el("textarea", {
      class: "input entry-input", rows: 1, maxlength: 500, "aria-label": "Entry " + (i + 1),
      oninput: e => { s.draft[i] = e.target.value; fitEntryInput(e.target); },
      onkeydown: e => { if (e.key === "Enter") e.preventDefault(); }
    });
    if (!isLine) input.value = text;
    const del = el("button", {
      type: "button", class: "m-del", "aria-label": "Delete entry", title: "Delete",
      onclick: () => { s.draft.splice(i, 1); renderEntries(kind); }
    });
    del.innerHTML = TRASH_SVG;
    // Affirmations and prayers: drag the 3-dot handle to put them in any order.
    const handle = el("button", {
      type: "button", class: "m-handle", "aria-label": "Drag to reorder", title: "Drag to reorder"
    });
    handle.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="9" cy="6" r="1.7"/><circle cx="15" cy="6" r="1.7"/><circle cx="9" cy="12" r="1.7"/><circle cx="15" cy="12" r="1.7"/><circle cx="9" cy="18" r="1.7"/><circle cx="15" cy="18" r="1.7"/></svg>';
    const row = el("li", { "data-i": i }, el("div", { class: isLine ? "entry-row entry-row-line" : "entry-row" }, input, ENTRY_KINDS[kind].shared ? handle : null, del));
    if (ENTRY_KINDS[kind].shared) handle.addEventListener("pointerdown", e => startEntryDrag(e, row, kind));
    list.append(row);
    if (!isLine) fitEntryInput(input);
  });
}


/* Mistakes: each row shows the mistake with its opposite on the same line. Rectify strikes every mistake off
   (faded) and leaves the opposites bright; Revert brings them back. Edit writes the opposite beside each mistake. */
function renderMistakes() {
  const s = entryState.mistake;
  const list = els.entryList.mistake;
  const items = currentEntries("mistake");
  const open = s.openFor === viewKey;
  // A rectified list stays open, so the opposites show.
  const collapsed = !s.editing && !open && !s.rectified && items.length > 0;
  // On laptops a closed Mistakes box shows every entry as a preview. On phones it shows one line, like Gratitude.
  const previewAll = collapsed && !window.matchMedia("(max-width: 899px)").matches;
  // The strike and reveal animate only on the press that made them (see toggleMistakesRectified).
  const animate = !!s.animateNext;
  s.animateNext = false;
  list.innerHTML = "";
  list.classList.toggle("is-preview-all", previewAll);
  list.classList.toggle("is-rectified", s.rectified && !s.editing);
  list.classList.toggle("is-animate", animate && s.rectified && !s.editing);
  (collapsed && !previewAll ? items.slice(0, 1) : items).forEach((m, i) => {
    if (!s.editing) {
      if (collapsed) {
        list.append(el("li", { text: m.text, class: "is-preview" }));
        return;
      }
      const li = el("li", { class: "mk-row" }, el("span", { class: "mk-text", text: m.text }));
      if (m.opp) li.append(el("span", { class: "mk-opp", text: m.opp }));
      list.append(li);
      return;
    }
    // Editing: the mistake, its opposite on the same line, then the drag handle and delete button.
    const text = el("textarea", {
      class: "input entry-input mk-edit-text", rows: 1, maxlength: 500, "aria-label": "Mistake " + (i + 1),
      oninput: e => { s.draft[i].text = e.target.value; fitEntryInput(e.target); },
      onkeydown: e => { if (e.key === "Enter") e.preventDefault(); }
    });
    text.value = m.text;
    const opp = el("input", {
      class: "input mk-edit-opp", type: "text", maxlength: 300, placeholder: "Opposite", "aria-label": "Opposite of mistake " + (i + 1),
      oninput: e => { s.draft[i].opp = e.target.value; },
      onkeydown: e => { if (e.key === "Enter") e.preventDefault(); }
    });
    opp.value = m.opp;
    const del = el("button", {
      type: "button", class: "m-del", "aria-label": "Delete entry", title: "Delete",
      onclick: () => { s.draft.splice(i, 1); renderEntries("mistake"); }
    });
    del.innerHTML = TRASH_SVG;
    const handle = el("button", {
      type: "button", class: "m-handle", "aria-label": "Drag to reorder", title: "Drag to reorder"
    });
    handle.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="9" cy="6" r="1.7"/><circle cx="15" cy="6" r="1.7"/><circle cx="9" cy="12" r="1.7"/><circle cx="15" cy="12" r="1.7"/><circle cx="9" cy="18" r="1.7"/><circle cx="15" cy="18" r="1.7"/></svg>';
    const row = el("li", { "data-i": i }, el("div", { class: "entry-row mk-edit-row" }, text, opp, handle, del));
    handle.addEventListener("pointerdown", e => startEntryDrag(e, row, "mistake"));
    list.append(row);
    fitEntryInput(text);
  });
  updateRectifyButtons();
}

// The Rectify button is greyed out when it cannot be used: no mistakes yet, the list is being edited, or it is a past day.
function updateRectifyButtons() {
  const s = entryState.mistake;
  const btn = $("#mistake-rectify");
  btn.disabled = !s.items.length || s.editing || isLockedDay();
  btn.setAttribute("aria-pressed", String(!!s.rectified));
}

// One button, two presses: the first strikes off every mistake and shows its opposite, the second brings them back.
// The state is saved with the list, so it stays the same on every device.
async function toggleMistakesRectified() {
  const s = entryState.mistake;
  if (isLockedDay() || s.editing || !s.items.length) return;
  s.rectified = !s.rectified;
  s.animateNext = s.rectified;   // play the strike and reveal once, on this press
  if (s.rectified) s.openFor = viewKey;   // open the list, so the opposites can be seen
  renderMistakes();
  await saveEntries("mistake", s.items);
}
$("#mistake-rectify").addEventListener("click", toggleMistakesRectified);

// Clicking anywhere in a closed or open list's area (not on its buttons or editor) opens or closes it.
for (const kind of COLLAPSIBLE_KINDS) {
  els.entryList[kind].closest(".numbered-wrap").addEventListener("click", e => {
    const s = entryState[kind];
    if (s.editing || !s.items.length || e.target.closest("button, input, textarea, a")) return;
    s.openFor = s.openFor === viewKey ? null : viewKey;
    renderEntries(kind);
  });
}

// Sizes an entry's edit box to its full text, so nothing is hidden behind a scroll.
function fitEntryInput(box) {
  box.style.height = "auto";
  box.style.height = box.scrollHeight + "px";
}

function setEntryButton(kind) {
  const editing = entryState[kind].editing;
  const btn = els.entryEdit[kind];
  btn.classList.toggle("is-editing", editing);
  btn.innerHTML = editing ? CHECK_SVG : PENCIL_SVG;
  btn.setAttribute("aria-label", editing ? "Save entries" : "Edit entries");
  btn.title = editing ? "Save entries" : "Edit entries";
}

async function toggleEntryEdit(kind) {
  if (!entryState[kind].editing && isLockedDay()) return;
  if (!entryState[kind].editing) {
    const s = entryState[kind];
    s.editing = true;
    s.draft = s.items.map(x => (typeof x === "object" && x !== null ? { ...x } : x));   // copies, so the saved list is not changed until Save
    renderEntries(kind);
    setEntryButton(kind);
    return;
  }
  await finishEntryEdit(kind);
}

async function finishEntryEdit(kind) {
  const s = entryState[kind];
  const cleaned = kind === "mistake" ? cleanMistakes(s.draft) : cleanEntries(kind, s.draft);
  s.editing = false;
  s.items = cleaned;
  renderEntries(kind);
  setEntryButton(kind);
  await saveEntries(kind, cleaned);
}

// Adds what is in the input box (typed or spoken) as one or more tidied entries.
async function addEntryFromInput(kind) {
  const input = els.entryInput[kind];
  if (isLockedDay()) { input.value = ""; return; }
  // A new mistake starts with no opposite; the opposite is written later with Edit.
  const parts = kind === "mistake" ? cleanEntries(kind, [input.value]).map(text => ({ text, opp: "" })) : cleanEntries(kind, [input.value]);
  input.value = "";
  if (input.tagName === "TEXTAREA") fitEntryInput(input);
  if (!parts.length) return;
  const s = entryState[kind];
  if (s.editing) {
    s.draft.push(...parts);
    s.openFor = viewKey;
    renderEntries(kind);
    return;
  }
  s.items = [...s.items, ...parts];
  s.openFor = viewKey;
  renderEntries(kind);
  await saveEntries(kind, s.items);
}

async function saveEntries(kind, items) {
  if (!user) return;
  const key = viewKey;   // captured now, before any await
  setStatus("Saving...", "saving");
  // Affirmations are one list for all days. Gratitude and letting go are saved on the day's page.
  const shared = ENTRY_KINDS[kind].shared;
  const ref = shared ? sharedRef(user.uid, kind) : dayRef(user.uid, key);
  // Mistakes also keep whether they are struck off (Rectify), so it is the same on every device.
  const data = shared ? { items, ...(kind === "mistake" ? { rectified: !!entryState.mistake.rectified } : {}) } : { [ENTRY_KINDS[kind].field]: items };
  try {
    await setDoc(ref, { ...data, updatedAt: serverTimestamp() }, { merge: true });
    setStatus("All changes saved");
  } catch (err) {
    setStatus("Not saved yet", "error");
    toast("Could not save entries: " + err.message);
  }
}

// Static text boxes: the phone's Enter key says "Enter" (not "Next"), so it saves rather than jumping on.
document.querySelectorAll('input[type="text"]').forEach(box => { box.enterKeyHint = "enter"; });

// Wires one entry box (built-in or custom): its form, Enter key, and edit button.
function wireEntryKind(kind) {
  const input = els.entryInput[kind];
  // Each box sits in a form, so the phone keyboard's Enter (or Done) key submits it and saves the entry.
  const form = el("form", { class: "entry-form", autocomplete: "off", onsubmit: e => { e.preventDefault(); addEntryFromInput(kind); } });
  input.replaceWith(form);
  form.append(input);
  input.addEventListener("keydown", e => {
    if (e.key === "Enter") { e.preventDefault(); addEntryFromInput(kind); }
  });
  // Phone keyboards often send Enter as a line-break input rather than a key press. Treat it the same way.
  input.addEventListener("beforeinput", e => {
    if (e.inputType === "insertLineBreak" || e.inputType === "insertParagraph") { e.preventDefault(); form.requestSubmit(); }
  });
  els.entryEdit[kind].addEventListener("click", () => toggleEntryEdit(kind));
}
for (const kind of Object.keys(ENTRY_KINDS)) wireEntryKind(kind);

/* ==========================================================================
   Date navigation
   ========================================================================== */

// The app was started on this day. Earlier days have no data, so they show "No data available".
const START_KEY = "2026-11-18";

// Only today's page can be written. Earlier days are read only; later days show just the blueprint.
const isLockedDay = () => viewKey !== today;

function renderDate() {
  const isToday = viewKey === today;
  els.dateLong.textContent = longDate(viewKey);
  // Under the date: "Today" on today's page, otherwise the "Back to today" button.
  els.todayLabel.hidden = !isToday;
  els.jumpToday.hidden = isToday;
  const beforeStart = viewKey < START_KEY;
  els.noData.hidden = !beforeStart;
  els.page.classList.toggle("before-start", beforeStart);
  // Gratitude, letting go, the rating and submit are locked on every day except today.
  els.page.classList.toggle("day-locked", isLockedDay());
  // Sundays only: the weekly wins celebration shows below Reflection, with its divider.
  const isSunday = parseKey(viewKey).getDay() === 0;
  els.winsCard.hidden = !isSunday;
  els.winsDivider.hidden = !isSunday;
  els.dayLockNote.hidden = !isLockedDay();
  els.dayLockNote.textContent = viewKey > today
    ? "Locked until this day arrives. Only the blueprint is open for it."
    : "Read only. Past days can be viewed but not changed.";
  // Nothing exists before the app was started, so stop at its first day.
  els.prev.disabled = viewKey <= START_KEY;
  renderSubmitState();   // the note under the page depends on the day shown
}

function goToDay(key) {
  flushSave();
  document.activeElement?.blur?.();
  viewKey = key;
  renderDate();
  renderQuote();
  if (user) subscribeDay();
  renderBlueprint();
}

function rolloverIfNewDay() {
  const now = dateKey(new Date());
  if (now !== today) {
    const wasViewingToday = viewKey === today;
    today = now;
    if (wasViewingToday) viewKey = today;
    renderDate();
    if (wasViewingToday && user) subscribeDay();
    renderBlueprint();
  }
}

els.prev.addEventListener("click", () => { if (viewKey > START_KEY) goToDay(addDays(viewKey, -1)); });
els.next.addEventListener("click", () => goToDay(addDays(viewKey, 1)));
els.jumpToday.addEventListener("click", () => goToDay(today));
setInterval(rolloverIfNewDay, 60_000);

/* ==========================================================================
   Quote of the day (one per day, cycling through 365)
   ========================================================================== */

function renderQuote() {
  const idx = (dayOfYear(viewKey) - 1) % QUOTES.length;
  const q = QUOTES[idx];
  els.quoteText.textContent = "“" + q.text + "”";
  els.quoteAuthor.textContent = "— " + q.author;
}

/* ==========================================================================
   Voice input
   The mic stays on until the user taps it again. The browser may end a
   session on its own after silence, so we restart it while the user still
   wants it on. Returns a controller so the caller can clear the dictation
   buffer after saving (for example, when Enter saves a task).
   ========================================================================== */

function attachSpeech(btn, field, onEnd) {
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SR) {
    btn.disabled = true;
    btn.title = "Voice input works in Chrome, Edge and Safari";
    return { reset() {}, stop() {} };
  }

  let rec = null;
  let active = false;
  let wantListening = false;
  let base = "";
  let committed = "";
  let lastSet = "";

  const setUI = on => {
    btn.classList.toggle("recording", on);
    btn.setAttribute("aria-pressed", String(on));
  };
  setUI(false);

  function startSession() {
    rec = new SR();
    rec.continuous = true;
    rec.interimResults = true;
    // Indian English: the browser hears Indian-accented English, Hinglish and Telugu-English loan words better than en-US.
    rec.lang = "en-IN";

    base = field.value;
    if (base && !/\s$/.test(base)) base += " ";
    committed = "";
    lastSet = field.value;

    rec.onresult = e => {
      // If the user typed while listening, treat their text as the new base.
      if (field.value !== lastSet) {
        base = field.value && !/\s$/.test(field.value) ? field.value + " " : field.value;
        committed = "";
      }
      let interim = "";
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const r = e.results[i];
        if (r.isFinal) committed += r[0].transcript.trim() + " ";
        else interim += r[0].transcript;
      }
      lastSet = base + committed + interim;
      field.value = lastSet;
      field.dispatchEvent(new Event("input", { bubbles: true }));
    };

    rec.onerror = e => {
      if (e.error === "not-allowed" || e.error === "service-not-allowed") {
        wantListening = false;
        toast("Microphone access is blocked. Allow it in the browser settings.", 4000);
      } else if (e.error !== "no-speech" && e.error !== "aborted") {
        toast("Voice input: " + e.error);
      }
    };

    rec.onend = () => {
      active = false;
      if (wantListening) {
        setTimeout(() => { if (wantListening) startSessionSafe(); }, 200);
      } else {
        setUI(false);
        if (onEnd) onEnd();
      }
    };

    rec.start();
    active = true;
  }

  function startSessionSafe() {
    try { startSession(); }
    catch {
      wantListening = false;
      setUI(false);
      toast("Could not start the microphone.");
    }
  }

  const stopMe = () => {
    if (!wantListening) return;
    wantListening = false;
    if (active) rec.stop();
    setUI(false);
  };

  btn.addEventListener("click", () => {
    if (wantListening) { stopMe(); return; }
    // Only one microphone runs at a time: stop whichever one is on.
    if (activeMicStop && activeMicStop !== stopMe) activeMicStop();
    activeMicStop = stopMe;
    // Start writing into this box right away, with the caret at the end.
    field.focus();
    field.setSelectionRange(field.value.length, field.value.length);
    wantListening = true;
    setUI(true);
    startSessionSafe();
  });

  return {
    reset() { base = ""; committed = ""; lastSet = ""; },
    stop: stopMe
  };
}

taskSpeech = attachSpeech($('[data-speech="task"]'), els.taskInput);
// Stopping the mic adds what was said as an entry (tidied up first).
attachSpeech($('[data-speech="gratitude"]'), els.entryInput.gratitude, () => addEntryFromInput("gratitude"));
attachSpeech($('[data-speech="release"]'), els.entryInput.release, () => addEntryFromInput("release"));
attachSpeech($('[data-speech="live"]'), els.entryInput.live, () => addEntryFromInput("live"));
attachSpeech($('[data-speech="goal"]'), els.entryInput.goal, () => addEntryFromInput("goal"));
attachSpeech($('[data-speech="why"]'), els.entryInput.why, () => addEntryFromInput("why"));
attachSpeech($('[data-speech="affirmation"]'), els.entryInput.affirmation, () => addEntryFromInput("affirmation"));
attachSpeech($('[data-speech="pray"]'), els.entryInput.pray, () => addEntryFromInput("pray"));
attachSpeech($('[data-speech="imprint"]'), els.entryInput.imprint, () => addEntryFromInput("imprint"));
attachSpeech($('[data-speech="mistake"]'), els.entryInput.mistake, () => addEntryFromInput("mistake"));
attachSpeech($('[data-speech="priorities"]'), els.entryInput.priorities, () => addEntryFromInput("priorities"));
attachSpeech($('[data-speech="question"]'), els.entryInput.question, () => addEntryFromInput("question"));
attachSpeech($('[data-speech="win"]'), els.entryInput.win, () => addEntryFromInput("win"));

/* ==========================================================================
   Rating (medal names, original names underneath)
   ========================================================================== */

// Press feedback for the rating cards. Tracked in script, because phone browsers do not always
// apply the :active style to a touch. The class is removed when the finger lifts or the touch is cancelled.
els.ratings.addEventListener("pointerdown", e => {
  const card = e.target.closest(".rating");
  if (card) card.classList.add("is-pressed");
});
const releasePressed = () => { els.ratings.querySelectorAll(".is-pressed").forEach(c => c.classList.remove("is-pressed")); };
window.addEventListener("pointerup", releasePressed);
window.addEventListener("pointercancel", releasePressed);

function renderRatings() {
  // Build the medal cards once. Later renders only update their state, so the medals
  // are not recreated on every save (which restarted their animations and made the screen blink).
  if (!els.ratings.children.length) {
    for (const r of RATINGS) {
      const toggle = () => setRating(dayData.rating === r.key ? null : r.key);
      els.ratings.append(el("div", {
        class: "rating", "data-key": r.key, style: { "--c": r.color },
        role: "button", tabindex: "0",
        onclick: toggle,
        onkeydown: e => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); toggle(); } }
      },
        badgeIcon(r),
        el("span", { class: "r-name", text: r.metal }),
        el("span", { class: "r-sub", text: r.title }),
        el("span", { class: "r-desc", text: r.desc })
      ));
    }
  }
  for (const card of els.ratings.children) {
    const r = RATINGS.find(x => x.key === card.dataset.key);
    const selected = dayData.rating === r.key;
    card.classList.toggle("is-selected", selected);
    card.setAttribute("aria-pressed", String(selected));
    card.setAttribute("aria-label", `${r.metal}, ${r.title}. ${selected ? "Selected. Tap to clear." : "Tap to select."}`);
  }
}

// A past day with no star yet: only its star is open, so it can be rated. Once rated, the day locks again.
const starOpen = () => viewKey < today && !dayData.rating;

async function setRating(key) {
  if (!user || (isLockedDay() && !starOpen())) return;
  try {
    await setDoc(dayRef(user.uid, viewKey), { rating: key, updatedAt: serverTimestamp() }, { merge: true });
  } catch (err) {
    toast("Could not save rating: " + err.message);
  }
}

/* ==========================================================================
   Submit / reopen the page
   ========================================================================== */

function renderSubmitState() {
  const submitted = !!dayData.submitted;
  const locked = isLockedDay();
  // Keeps the star open on an unrated past day; re-checked on every save, so it locks again once rated.
  els.page.classList.toggle("star-open", starOpen());
  els.submittedBadge.hidden = !submitted;
  // Only today's page can be submitted or reopened. Earlier days are records; later days are not open yet.
  els.submitBtn.hidden = locked;
  els.clearBtn.hidden = locked;
  els.submitBtn.textContent = submitted ? "Reopen this page" : "Submit today's page";
  if (viewKey > today) {
    els.submitNote.textContent = "This day has not arrived yet. Tasks you add for it are saved straight away and show on this day.";
  } else if (locked) {
    els.submitNote.textContent = submitted
      ? "This page was submitted. It is a record and cannot be changed."
      : "This page was not submitted. It is a record and cannot be changed.";
  } else {
    els.submitNote.textContent = submitted
      ? "This page is submitted. You can still edit it, and reopen to change its status."
      : "Submit when the day is done. Your page is saved as you type either way.";
  }
}

// Clears only this day's gratitude, letting go and rating. Nothing else is touched.
els.clearBtn.addEventListener("click", async () => {
  if (!user || isLockedDay()) return;
  if (!window.confirm("Clear? Only Gratitude, Let It Go and the rating will be removed. Everything else is kept.")) return;
  const clearedKinds = ["gratitude", "release"];
  for (const kind of clearedKinds) {
    const s = entryState[kind];
    s.editing = false;
    s.items = [];
    renderEntries(kind);
    setEntryButton(kind);
  }
  try {
    await setDoc(dayRef(user.uid, viewKey), {
      gratitudeItems: [],
      frustrationItems: [],
      rating: null,
      updatedAt: serverTimestamp()
    }, { merge: true });
    toast("Cleared.", 2200);
  } catch (err) {
    toast("Could not clear: " + err.message);
  }
});

els.submitBtn.addEventListener("click", async () => {
  if (!user || isLockedDay()) return;
  await flushSave();
  const submitted = !!dayData.submitted;
  try {
    await setDoc(dayRef(user.uid, viewKey), {
      submitted: !submitted,
      submittedAt: submitted ? null : serverTimestamp(),
      updatedAt: serverTimestamp()
    }, { merge: true });
    if (!submitted) {
      toast(dayData.rating ? "Page submitted. Rest well." : "Page submitted. Tip: rate the day too.", 3200);
    }
  } catch (err) {
    toast("Could not submit: " + err.message);
  }
});

/* ==========================================================================
   Blueprint views: dump -> prioritise -> buckets
   ========================================================================== */

function showView(name) {
  view = name;
  // Going back to the prioritise step (even after a trip to the dump) shows the tasks from this round too.
  // Showing the buckets (Done) ends the round.
  if (name === "prioritize") dumpTasks().forEach(t => prepSession.add(t.id));
  if (name === "buckets") prepSession = new Set();
  preparing = name === "prioritize" ? new Set(prepSession) : new Set();
  els.viewDump.hidden = name !== "dump";
  els.viewPrioritize.hidden = name !== "prioritize";
  els.viewBuckets.hidden = name !== "buckets";
  renderBlueprint();
}

// When the user moves between steps, bring the blueprint card to the top of the screen. On a phone the
// page can be scrolled down to the rating card, and a step change would otherwise happen off screen.
// Text still in the add box (not sent with Enter) is saved as a task when the user moves on.
function commitPendingTask() {
  const text = els.taskInput.value.trim();
  if (!text) return;
  els.taskInput.value = "";
  taskSpeech?.reset();
  addTask(text).catch(() => { els.taskInput.value = text; });
}

function goView(name) {
  commitPendingTask();
  showView(name);
  const card = els.blueprintCard;
  const bar = document.querySelector(".topbar");
  const offset = (bar ? bar.offsetHeight : 0) + 12;
  window.scrollTo({ top: card.getBoundingClientRect().top + window.scrollY - offset, behavior: "smooth" });
}

els.goPrioritize.addEventListener("click", () => goView("prioritize"));
els.backDump.addEventListener("click", () => goView("dump"));
els.showBuckets.addEventListener("click", () => goView("buckets"));
els.addMore.addEventListener("click", () => goView("dump"));
els.backBuckets.addEventListener("click", () => goView("buckets"));
// The "N tasks are not prioritised yet" note opens the prioritise step with those tasks.
els.unsortedNote.addEventListener("click", () => goView("prioritize"));

// "Show all buckets" switches between one bucket at a time and all four at once.
// "Lock buckets" freezes that choice; it is saved, so it holds on every device.
function applyBucketMode(on) {
  showAllBuckets = on;
  els.blueprintCard.classList.toggle("show-all-buckets", on);
  els.toggleBuckets.setAttribute("aria-pressed", String(on));
  renderToggleLabel();
  renderBucketNav();
}

// View button icons: 1C (one bucket with task lines) and 2B (four buckets in a grid).
const BUCKET_SHAPE = '<path d="M4 10h16l-1.8 9.4a1.6 1.6 0 0 1-1.6 1.3H7.4a1.6 1.6 0 0 1-1.6-1.3L4 10z"/><path d="M7.5 10a4.5 4.5 0 0 1 9 0"/>';
const VIEW_ICON_ONE = BUCKET_SHAPE + '<path d="M8.5 13.5h7M8.5 16.5h5"/>';
const VIEW_ICON_ALL = [[0, 0], [12.5, 0], [0, 12.5], [12.5, 12.5]]
  .map(([x, y]) => `<g transform="translate(${x} ${y}) scale(0.4583)">${BUCKET_SHAPE}</g>`).join("");

// Updates both buttons: the view button and the lock button.
function renderToggleLabel() {
  // Each label names the view the button switches to.
  els.toggleBuckets.querySelector(".btn-text").textContent = showAllBuckets ? "One" : "All";
  // Icon 1C (one bucket with task lines) or 2B (four buckets), placed after the text.
  els.toggleBuckets.querySelector(".btn-icon").innerHTML = showAllBuckets ? VIEW_ICON_ONE : VIEW_ICON_ALL;
  els.lockBuckets.querySelector(".btn-text").textContent = bucketLock ? "Unlock" : "Lock";
  els.lockBuckets.querySelector(".btn-icon").innerHTML = bucketLock
    ? '<rect x="5" y="10.5" width="14" height="10" rx="2"/><path d="M8 10.5V7.5a4 4 0 0 1 8 0v3"/>'
    : '<rect x="5" y="10.5" width="14" height="10" rx="2"/><path d="M8 10.5V7.5a4 4 0 0 1 7.8-1.2"/>';
  els.lockBuckets.setAttribute("aria-pressed", String(bucketLock));
  els.lockBuckets.classList.toggle("is-locked", bucketLock);
}

function saveBucketPrefs() {
  if (!user) return;
  setDoc(prefsRef(user.uid), { showAll: showAllBuckets, locked: bucketLock, updatedAt: serverTimestamp() }, { merge: true })
    .catch(err => toast("Could not save the view: " + err.message));
}

els.toggleBuckets.addEventListener("click", () => {
  if (bucketLock) { toast("Buckets are locked. Press Unlock buckets first.", 2400); return; }
  applyBucketMode(!showAllBuckets);
  saveBucketPrefs();
});

els.lockBuckets.addEventListener("click", () => {
  bucketLock = !bucketLock;
  renderToggleLabel();
  saveBucketPrefs();
  toast(bucketLock ? "Buckets locked on all your devices." : "Buckets unlocked.", 2000);
});

function renderBlueprint() {
  // Only earlier days are read only. Future days show the same blueprint as today, for their own tasks.
  const past = isReadOnlyDay();
  // Always shown, so a past day keeps its priority buckets even when no tasks were pending.
  els.blueprintCard.hidden = false;
  els.openManager.hidden = past;
  els.pastNote.hidden = !past;
  els.pastNote.textContent = "Read only. These are the tasks added on this day.";
  els.addMore.hidden = past;
  if (past) {
    els.viewDump.hidden = true;
    els.viewPrioritize.hidden = true;
    els.viewBuckets.hidden = false;
  } else if (view) {
    els.viewDump.hidden = view !== "dump";
    els.viewPrioritize.hidden = view !== "prioritize";
    els.viewBuckets.hidden = view !== "buckets";
    renderDump();
    renderPrioritize();
  }
  renderBoard();
  renderCompleted();
}

// A single tap on a task's text opens it for editing. This is handled on the list itself (which is
// never redrawn), so a redraw that lands between press and release cannot swallow the tap.
// Anywhere on a row (except the delete button and an open editor) starts editing that row's text.
// Mouse and pen open on press, straight away. Touch waits for the finger to lift, so a scroll does not open it.
let dumpPress = null;
function openDumpEdit(li) {
  const t = tasks.find(x => x.id === li?.dataset.id);
  const span = li?.querySelector(".dump-text");
  if (t && span) editTaskText(span, t);
}
els.dumpList.addEventListener("pointerdown", e => {
  dumpPress = null;
  if (e.button > 0 || e.target.closest(".m-del, input")) return;
  const li = e.target.closest(".dump-item");
  if (!li) return;
  if (e.pointerType === "touch") {
    dumpPress = { id: e.pointerId, x: e.clientX, y: e.clientY, li };
  } else {
    e.preventDefault();   // keep focus from bouncing off the new box straight away
    openDumpEdit(li);
  }
});
els.dumpList.addEventListener("pointerup", e => {
  const press = dumpPress;
  dumpPress = null;
  if (!press || e.pointerId !== press.id || e.button > 0) return;
  if (Math.hypot(e.clientX - press.x, e.clientY - press.y) > 8) return;   // a scroll or a drag, not a tap
  if (e.target.closest(".m-del, input")) return;
  openDumpEdit(press.li);
});

function renderDump() {
  const dump = dumpTasks();
  els.dumpList.innerHTML = "";
  for (const t of dump) {
    const del = el("button", {
      type: "button", class: "m-del", "aria-label": "Delete task", title: "Delete",
      onclick: () => deleteTask(t)
    });
    del.innerHTML = TRASH_SVG;
    const text = el("span", { class: "dump-text", text: t.text, title: "Tap to edit" });
    els.dumpList.append(el("li", { class: "dump-item", "data-id": t.id }, text, del));
  }
  els.dumpEmpty.hidden = dump.length > 0;
  els.dumpCount.textContent = dump.length ? `${dump.length} to prioritise` : "";
  // Always available, so the prioritise step can be reopened even when the dump is empty.
  els.goPrioritize.disabled = false;
}

// Tasks shown on the prioritise step: the ones in this step, plus any task added since it opened
// (such as from the manager) that has no colour yet.
const prioritizeTargets = () => dayScopeTasks().filter(t => preparing.has(t.id) || !t.priority);

function renderPrioritize() {
  if (view !== "prioritize" || isEditingTaskText()) return;
  const list = prioritizeTargets();
  els.prioritizeList.innerHTML = "";
  list.forEach(t => els.prioritizeList.append(managerItem(t)));
  setQuickSortEnabled(els.prioQuickSort, list.length);
}

function renderBoard() {
  renderBucketNav();
  const sorted = boardTasks();
  const readOnly = isReadOnlyDay();
  els.buckets.innerHTML = "";
  els.buckets.classList.toggle("is-readonly", readOnly);
  els.bucketsEmpty.hidden = sorted.length > 0 || readOnly;

  // Quiet reminder: tasks still waiting to be put in a priority bucket.
  const unsorted = dumpTasks().length;
  els.unsortedNote.hidden = isReadOnlyDay() || unsorted === 0;
  els.unsortedNote.textContent = `${unsorted} Task${unsorted === 1 ? " Is" : "s Are"} Not Prioritised Yet`;

  for (const p of PRIORITIES) {
    const items = sorted.filter(t => t.priority === p.key);
    const hidden = PRIORITIES.indexOf(p) !== bucketIndex;
    els.buckets.append(el("section", { class: "bucket bucket-" + p.key + (hidden ? " is-hidden" : ""), style: { "--c": p.color }, "aria-label": p.label },
      el("div", { class: "bucket-head" },
        el("span", { class: "bucket-title", text: p.label }),
        el("span", { class: "bucket-count", text: String(items.length) })
      ),
      el("p", { class: "bucket-hint", text: p.hint }),
      el("ul", { class: "bucket-list", "data-priority": p.key },
        items.length ? items.map(t => taskItem(t, readOnly)) : [el("li", { class: "bucket-empty", text: "Nothing here" })]
      )
    ));
  }
  renderBucketSummary(sorted);
}

// One line above "Completed": how many tasks sit in each bucket on the day shown.
function renderBucketSummary(sorted) {
  els.bucketSummary.innerHTML = "";
  for (const [i, p] of PRIORITIES.entries()) {
    const n = sorted.filter(t => t.priority === p.key).length;
    // Tapping a pill shows that bucket.
    const pick = () => pickBucket(i);
    els.bucketSummary.append(el("span", { class: "bs-item" + (n ? " has-tasks" : ""), style: { "--c": p.color }, title: p.label + ": show this bucket", role: "button", tabindex: "0", onclick: pick, onkeydown: e => { if (e.key === "Enter") pick(); } },
      el("i", { class: "bs-dot", "aria-hidden": "true" }),
      el("span", { class: "bs-name", text: p.key === "normal" ? "Med" : SHORT_LABEL[p.key] }),
      el("b", { class: "bs-count", text: String(n) })
    ));
  }
}

function taskItem(t, readOnly = false) {
  const color = (PRIORITY_BY_KEY[t.priority] || UNSORTED).color;
  // A task for a future day cannot be ticked off before that day arrives. Everything else is the same as today.
  const check = (readOnly || isFutureView()) ? null : el("button", {
    type: "button", class: "check", "aria-label": "Mark as done", title: "Done",
    onclick: e => completeTask(t.id, e.currentTarget.closest("li"))
  }, checkSvg());
  const label = carriedLabel(t, viewKey);
  // Tapping the task (not the tick) edits its text in place. Not on a past day, which is read only.
  const onTap = readOnly ? null : e => {
    if (e.target.closest(".check, input") || Date.now() - dragEndedAt < 400) return;
    const holder = e.currentTarget.querySelector(".task-text");
    if (holder) editTaskText(holder, t);
  };
  return el("li", { class: "task", "data-id": t.id, style: { "--c": color }, onclick: onTap },
    check,
    el("div", { class: "task-text" },
      t.text,
      el("span", { class: "task-meta" }, el("span", { class: t.createdOn < viewKey ? "carry" : "", text: label }))
    )
  );
}

// Edits a task's text where it is shown. Enter or leaving the box saves; Escape cancels.
function editTaskText(holder, t) {
  if (!user || isReadOnlyDay() || !holder.isConnected) return;
  const input = el("input", { type: "text", class: "m-text task-edit", value: t.text, maxlength: 300, "aria-label": "Task text" });
  let cancelled = false, finished = false;
  input.addEventListener("keydown", e => {
    if (e.key === "Enter") { e.preventDefault(); input.blur(); }
    else if (e.key === "Escape") { cancelled = true; input.blur(); }
  });
  input.addEventListener("blur", () => {
    if (finished) return;
    finished = true;
    const v = capitalizeWords(input.value);
    if (!cancelled && v && v !== t.text) {
      t.text = v;   // optimistic, so the new text shows at once
      updateDoc(taskRef(user.uid, t.id), { text: v }).catch(() => toast("Could not save text"));
    }
    // Put the same element back with the saved text. The list is not redrawn here, so a tap on
    // another task at this moment still lands on the first try (a redraw would swallow it).
    holder.firstChild.nodeValue = t.text;
    input.replaceWith(holder);
  });
  holder.replaceWith(input);
  // Focus straight away with the cursor at the end of the text, so typing continues from there.
  input.focus();
  const end = input.value.length;
  input.setSelectionRange(end, end);
}

// Carried tasks say how long ago they were added, relative to the page being shown.
// Tasks added on that same day show no label.
function carriedLabel(t, refKey = today) {
  const days = t.createdOn ? daysBetween(t.createdOn, refKey) : 0;
  if (days <= 0) return "";
  return `${days} day${days === 1 ? "" : "s"}`;
}

async function completeTask(id, li) {
  if (!user || viewKey !== today) return;   // ticking off is only for today's tasks
  li?.classList.add("leaving");
  await sleep(230);
  try {
    await updateDoc(taskRef(user.uid, id), { status: "done", doneOn: today, completedAt: serverTimestamp() });
    toast("Task completed. Nice.", 1800);
  } catch (err) {
    li?.classList.remove("leaving");
    toast("Could not complete task: " + err.message);
  }
}

function renderCompleted() {
  // Newest first: the task completed most recently sits at the top.
  // A task just completed has no server time yet, so it counts as now.
  const doneAt = t => t.completedAt?.toMillis?.() ?? Date.now();
  const done = tasks
    .filter(t => t.status === "done" && t.doneOn === viewKey)
    .sort((a, b) => doneAt(b) - doneAt(a));
  els.completed.hidden = done.length === 0;
  els.completedCount.textContent = String(done.length);
  els.completedList.innerHTML = "";
  for (const t of done) {
    // An earlier day is a record: its completed tasks cannot be restored from it.
    els.completedList.append(el("li", {},
      el("span", { text: t.text }),
      isReadOnlyDay() ? null : el("button", { type: "button", class: "link-btn", onclick: () => restoreTask(t.id) }, "Restore")
    ));
  }
}

async function restoreTask(id) {
  if (!user) return;
  try {
    await updateDoc(taskRef(user.uid, id), { status: "open", doneOn: null, order: nextOrder() });
  } catch (err) { toast("Could not restore: " + err.message); }
}

/* ==========================================================================
   Adding, editing and deleting tasks
   ========================================================================== */

async function addTask(text) {
  if (!user || !text.trim() || isReadOnlyDay()) return;
  try {
    await addDoc(tasksCol(user.uid), {
      text: capitalizeWords(text).slice(0, 300),
      priority: null,            // starts in the dump, colour comes later
      order: nextOrder(),
      status: "open",
      createdOn: viewKey,        // the day on screen: today, or a future day
      doneOn: null,
      createdAt: serverTimestamp()
    });
  } catch (err) {
    toast("Could not add task: " + err.message);
    throw err;
  }
}

// Enter saves the task. The mic keeps listening for the next one.
// Phone keyboards often send Enter as a line-break input rather than a key press: submit the task the same way.
els.taskInput.addEventListener("beforeinput", e => {
  if (e.inputType === "insertLineBreak" || e.inputType === "insertParagraph") { e.preventDefault(); els.taskForm.requestSubmit(); }
});
els.taskForm.addEventListener("submit", async e => {
  e.preventDefault();
  const text = els.taskInput.value.trim();
  if (!text) return;
  els.taskInput.value = "";
  taskSpeech.reset();
  els.taskInput.focus();
  try { await addTask(text); }
  catch { els.taskInput.value = text; }
});

async function setTaskPriority(id, key) {
  if (!user) return;
  const t = tasks.find(x => x.id === id);
  if (t && (t.priority ?? null) !== key) pushPriorityHistory([{ id, priority: t.priority ?? null }]);
  if (t) t.priority = key;   // optimistic
  refreshTasksUI();
  try { await updateDoc(taskRef(user.uid, id), { priority: key }); }
  catch (err) { toast("Could not set priority: " + err.message); }
}

async function deleteTask(t) {
  if (!user) return;
  try { await deleteDoc(taskRef(user.uid, t.id)); toast("Task deleted", 1800); }
  catch (err) { toast("Could not delete: " + err.message); }
}

/* Shared task row: check, text, colours, delete. Used by prioritise and manager. */
function renderMiniColors(container, task) {
  container.innerHTML = "";
  for (const p of PRIORITIES) {
    const selected = (task.priority ?? null) === p.key;
    container.append(el("button", {
      type: "button", class: "m-color",
      role: "radio", "aria-checked": String(selected),
      "aria-label": p.label, title: `${p.label}: ${p.hint}`,
      style: { "--c": p.color },
      onclick: () => setTaskPriority(task.id, p.key)
    }));
  }
}

function managerItem(t) {
  const item = el("div", { class: "m-item", "data-id": t.id });

  const check = el("button", {
    type: "button", class: "check", "aria-label": "Mark as done", title: "Done",
    style: { "--c": (PRIORITY_BY_KEY[t.priority] || UNSORTED).color },
    onclick: () => completeTask(t.id, null)
  }, checkSvg());

  const text = el("input", { type: "text", class: "m-text", value: t.text, maxlength: 300, "aria-label": "Task text" });
  text.addEventListener("keydown", e => { if (e.key === "Enter") text.blur(); });
  text.addEventListener("change", () => {
    const v = capitalizeWords(text.value);
    if (!v) { text.value = t.text; return; }
    updateDoc(taskRef(user.uid, t.id), { text: v }).catch(() => toast("Could not save text"));
  });

  const colors = el("div", { class: "m-colors", role: "radiogroup", "aria-label": "Priority" });
  renderMiniColors(colors, t);

  const del = el("button", {
    type: "button", class: "m-del", "aria-label": "Delete task", title: "Delete",
    onclick: () => deleteTask(t)
  });
  del.innerHTML = TRASH_SVG;

  item.append(check, el("div", { class: "m-item-main" }, text, colors), del);
  return item;
}

/* Re-render after data changes, but never while the user is typing in a task. */
function refreshTasksUI() {
  if (isEditingTaskText() || dragging) { pendingRender = true; return; }
  pendingRender = false;
  renderBlueprint();
  if (!els.manager.hidden) renderManager();
}

function isEditingTaskText() {
  const a = document.activeElement;
  return !!a && a.classList.contains("m-text");
}

document.addEventListener("focusout", () => {
  setTimeout(() => { if (pendingRender && !dragging) refreshTasksUI(); }, 0);
});

function renderManager() {
  const open = dayScopeTasks();
  els.managerList.innerHTML = "";
  open.forEach(t => els.managerList.append(managerItem(t)));
  els.managerEmpty.hidden = open.length > 0;
  els.managerCount.textContent = `${open.length} open task${open.length === 1 ? "" : "s"}`;
  setQuickSortEnabled(els.managerQuickSort, open.length);
}

/* "All High / All Medium / All Low / All Whenever" buttons: put every task in the list into one priority.
   Prioritise step: the tasks shown there. Manage all tasks: only the tasks that still have no priority,
   so tasks already sorted are never changed by accident. */
// Even shorter names for the one-row buttons on phones.
const PHONE_SHORT = { urgent: "High", normal: "Mid", okay: "Low", whenever: "Least" };
function buildQuickSort(container, label, targets) {
  container.append(el("span", { class: "qs-label", text: label }));
  for (const p of PRIORITIES) {
    container.append(el("button", {
      type: "button", class: "btn btn-ghost btn-sm qs-btn", style: { "--c": p.color },
      title: `${p.label}: ${p.hint}`, "aria-label": `All tasks to ${p.label}`,
      onclick: () => setPriorityForAll(targets(), p.key)
    }, el("i", { class: "qs-dot", "aria-hidden": "true" }), el("span", { class: "qs-all", text: "All " }),
       el("span", { class: "qs-full", text: SHORT_LABEL[p.key] }), el("span", { class: "qs-short", text: PHONE_SHORT[p.key] })));
  }
}

function setQuickSortEnabled(container, count) {
  container.querySelectorAll("button:not(.qs-revert)").forEach(b => { b.disabled = count === 0; });
}

// Every priority change (one task, a drag between buckets, or an All button) is remembered here, so
// Revert can put them back one step at a time. Each entry: the priority each task had before the change.
const priorityHistory = [];
function pushPriorityHistory(entry) {
  if (!entry.length) return;
  priorityHistory.push(entry);
  if (priorityHistory.length > 30) priorityHistory.shift();
  updateRevertButtons();
}
function updateRevertButtons() {
  document.querySelectorAll(".qs-revert").forEach(b => { b.disabled = !priorityHistory.length; });
}
async function revertPriorities() {
  if (!user || !priorityHistory.length) return;
  const undo = priorityHistory.pop().filter(u => tasks.some(x => x.id === u.id));
  updateRevertButtons();
  for (const u of undo) tasks.find(x => x.id === u.id).priority = u.priority;   // optimistic
  refreshTasksUI();
  const batch = writeBatch(db);
  undo.forEach(u => batch.update(taskRef(user.uid, u.id), { priority: u.priority }));
  try {
    await batch.commit();
    toast("Priorities reverted", 2200);
  } catch (err) {
    toast("Could not revert: " + err.message);
  }
}

async function setPriorityForAll(list, key) {
  if (!user || !list.length) return;
  pushPriorityHistory(list.filter(t => (t.priority ?? null) !== key).map(t => ({ id: t.id, priority: t.priority ?? null })));
  for (const t of list) t.priority = key;   // optimistic
  refreshTasksUI();
  const batch = writeBatch(db);
  list.forEach(t => batch.update(taskRef(user.uid, t.id), { priority: key }));
  try {
    await batch.commit();
    toast(`${list.length} task${list.length === 1 ? "" : "s"} set to ${PRIORITY_BY_KEY[key].label}`, 2200);
  } catch (err) {
    toast("Could not set priority: " + err.message);
  }
}

/* Drag a task by its row (no handle): mouse press and move, or on touch press and hold.
   Text fields, the tick and the colour dots keep their normal behaviour. */
function enableDragReorder(container, onDrop) {
  const HOLD_MS = 220;

  container.addEventListener("pointerdown", e => {
    if (e.button > 0) return;
    const item = e.target.closest(".m-item");
    if (!item || !container.contains(item)) return;
    if (e.target.closest("button, input, .m-colors")) return;

    const pid = e.pointerId;
    const sx = e.clientX, sy = e.clientY;
    const touch = e.pointerType === "touch";
    let timer = null;
    let drag = null;

    const stopListening = () => {
      clearTimeout(timer);
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
    };
    const start = () => {
      clearTimeout(timer);
      if (!drag) drag = beginRowDrag(container, item, sx, sy, onDrop);
    };
    const onMove = ev => {
      if (ev.pointerId !== pid) return;
      if (drag) { drag.move(ev); return; }
      const d = Math.hypot(ev.clientX - sx, ev.clientY - sy);
      if (touch) { if (d > 8) stopListening(); }   // finger moved before the hold: a scroll
      else if (d > 4) start();
    };
    const onUp = ev => {
      if (ev.pointerId !== pid) return;
      stopListening();
      if (drag) { drag.end(); drag = null; }
    };

    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
    if (touch) timer = setTimeout(start, HOLD_MS);
  });
}

function beginRowDrag(container, item, sx, sy, onDrop) {
  const rect = item.getBoundingClientRect();
  const offsetX = sx - rect.left;
  const offsetY = sy - rect.top;
  const placeholder = el("div", { class: "drag-placeholder" });
  placeholder.style.height = rect.height + "px";
  item.after(placeholder);

  Object.assign(item.style, {
    position: "fixed", top: rect.top + "px", left: rect.left + "px",
    width: rect.width + "px", zIndex: "200"
  });
  item.classList.add("dragging");
  dragging = true;
  document.body.style.userSelect = "none";

  const preventScroll = ev => { if (ev.cancelable) ev.preventDefault(); };
  const preventMenu = ev => ev.preventDefault();
  document.addEventListener("touchmove", preventScroll, { passive: false });
  window.addEventListener("contextmenu", preventMenu);

  return {
    move(ev) {
      item.style.left = (ev.clientX - offsetX) + "px";
      item.style.top = (ev.clientY - offsetY) + "px";
      const siblings = [...container.querySelectorAll(".m-item:not(.dragging)")];
      const target = siblings.find(s => {
        const r = s.getBoundingClientRect();
        return ev.clientY < r.top + r.height / 2;
      });
      if (target) {
        if (placeholder.nextElementSibling !== target) container.insertBefore(placeholder, target);
      } else if (container.lastElementChild !== placeholder) {
        container.appendChild(placeholder);
      }
    },
    end() {
      document.removeEventListener("touchmove", preventScroll);
      window.removeEventListener("contextmenu", preventMenu);
      placeholder.replaceWith(item);
      item.classList.remove("dragging");
      item.removeAttribute("style");
      document.body.style.userSelect = "";
      dragging = false;
      onDrop([...container.querySelectorAll(".m-item")].map(n => n.dataset.id));
    }
  };
}

// Reorders a list of tasks by reusing the slots they already occupy, so the
// global order of other tasks is not disturbed.
async function reorderTasks(ids) {
  if (!user) return;
  const moved = ids.map(id => tasks.find(t => t.id === id)).filter(Boolean);
  const slots = moved.map(t => t.order ?? 0).sort((a, b) => a - b);
  const updates = [];
  moved.forEach((t, i) => {
    if (t.order !== slots[i]) { t.order = slots[i]; updates.push([t.id, slots[i]]); }
  });
  refreshTasksUI();
  if (!updates.length) return;
  const batch = writeBatch(db);
  updates.forEach(([id, order]) => batch.update(taskRef(user.uid, id), { order }));
  try { await batch.commit(); }
  catch (err) { toast("Could not save new order: " + err.message); }
}

enableDragReorder(els.managerList, reorderTasks);
enableDragReorder(els.prioritizeList, reorderTasks);

/* Drag tasks freely by the row itself (no handle):
   mouse: press and move. Touch: press and hold, then drag; a normal swipe still scrolls. */
function enableBucketDrag() {
  const board = els.buckets;
  const HOLD_MS = 220;

  board.addEventListener("pointerdown", e => {
    if (e.button > 0 || isReadOnlyDay()) return;
    const item = e.target.closest("li.task");
    if (!item || e.target.closest(".check, input")) return;

    const pid = e.pointerId;
    const sx = e.clientX, sy = e.clientY;
    const touch = e.pointerType === "touch";
    let timer = null;
    let drag = null;

    const stopListening = () => {
      clearTimeout(timer);
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
    };
    const start = () => {
      clearTimeout(timer);
      if (!drag) drag = beginBucketDrag(item, sx, sy);
    };
    const onMove = ev => {
      if (ev.pointerId !== pid) return;
      if (drag) { drag.move(ev); return; }
      const d = Math.hypot(ev.clientX - sx, ev.clientY - sy);
      if (touch) { if (d > 8) stopListening(); }   // finger moved before the hold: a scroll
      else if (d > 4) start();
    };
    const onUp = ev => {
      if (ev.pointerId !== pid) return;
      stopListening();
      if (drag) { drag.end(); drag = null; }
    };

    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
    if (touch) timer = setTimeout(start, HOLD_MS);
  });
}

function beginBucketDrag(item, sx, sy) {
  const rect = item.getBoundingClientRect();
  const offsetX = sx - rect.left;
  const offsetY = sy - rect.top;
  const originalStyle = item.getAttribute("style");
  const placeholder = el("li", { class: "drag-placeholder" });
  placeholder.style.height = rect.height + "px";
  let currentList = item.parentElement;
  item.after(placeholder);

  Object.assign(item.style, {
    position: "fixed", top: rect.top + "px", left: rect.left + "px",
    width: rect.width + "px", zIndex: "200"
  });
  item.classList.add("dragging");
  dragging = true;
  document.body.style.userSelect = "none";

  const board = els.buckets;
  // Phones with all buckets showing stack them top to bottom, so the drag moves up and down the page.
  // Otherwise (one bucket, or four columns on a wide screen) the buckets run across the row.
  const stacked = showAllBuckets && !matchMedia("(min-width: 900px)").matches;
  const sideways = !showAllBuckets;
  if (sideways) board.classList.add("dragging-all");   // show every bucket in a row while dragging

  // One bucket view: open the row on the bucket the task came from, so the buckets beside it are in view.
  const source = item.closest(".bucket");
  if (sideways && source) {
    const b = source.getBoundingClientRect(), br = board.getBoundingClientRect();
    board.scrollLeft += (b.left - br.left) - (br.width - b.width) / 2;
  }

  // Stop the page scrolling and the long-press menu while a task is being dragged.
  const preventScroll = ev => { if (ev.cancelable) ev.preventDefault(); };
  const preventMenu = ev => ev.preventDefault();
  document.addEventListener("touchmove", preventScroll, { passive: false });
  window.addEventListener("contextmenu", preventMenu);

  // The bucket under the pointer (or the nearest one), going down the page when stacked, across otherwise.
  const listAt = (x, y) => {
    let best = null, bestDist = Infinity;
    for (const list of board.querySelectorAll(".bucket-list")) {
      const r = list.closest(".bucket").getBoundingClientRect();
      const p = stacked ? y : x, lo = stacked ? r.top : r.left, hi = stacked ? r.bottom : r.right;
      const d = p < lo ? lo - p : p > hi ? p - hi : 0;
      if (d < bestDist) { bestDist = d; best = list; }
      if (d === 0) break;
    }
    return best;
  };

  // Moves the placeholder to where the pointer is.
  const place = (x, y) => {
    const list = listAt(x, y);
    if (!list) return;
    if (list !== currentList) {
      list.querySelectorAll(".bucket-empty").forEach(n => n.remove());
      currentList = list;
    }
    const siblings = [...list.querySelectorAll("li.task:not(.dragging)")];
    const target = siblings.find(s => {
      const r = s.getBoundingClientRect();
      return y < r.top + r.height / 2;
    });
    if (target) {
      if (placeholder.nextElementSibling !== target) list.insertBefore(placeholder, target);
    } else if (list.lastElementChild !== placeholder) {
      list.appendChild(placeholder);
    }
  };

  // Scrolls by itself when the pointer nears an edge: the page up or down when the buckets are stacked,
  // or the bucket row sideways in one-bucket view. Without this a task cannot reach what is off screen.
  let lastX = sx, lastY = sy;
  const EDGE = 56, EDGE_Y = 90, MAX_STEP = 18, SIDE_STEP = 12;
  let edgeFrame = 0;
  const edgeScroll = () => {
    if (stacked) {
      let step = 0;
      if (lastY > innerHeight - EDGE_Y) step = Math.min(MAX_STEP, Math.ceil((lastY - (innerHeight - EDGE_Y)) / 4));
      else if (lastY < EDGE_Y) step = -Math.min(MAX_STEP, Math.ceil((EDGE_Y - lastY) / 4));
      if (step) {
        const before = scrollY;
        window.scrollBy(0, step);
        if (scrollY !== before) place(lastX, lastY);
      }
    } else if (sideways) {
      const r = board.getBoundingClientRect();
      let step = 0;
      if (lastX > r.right - EDGE) step = Math.min(SIDE_STEP, Math.ceil((lastX - (r.right - EDGE)) / 6));
      else if (lastX < r.left + EDGE) step = -Math.min(SIDE_STEP, Math.ceil((r.left + EDGE - lastX) / 6));
      const gap = parseFloat(getComputedStyle(board).columnGap) || 0;
      const W = board.firstElementChild ? board.firstElementChild.getBoundingClientRect().width + gap : 0;
      if (step && W > 0) {
        // The row loops: a bucket that scrolls off one end moves to the other end, so nothing jumps on screen.
        if (step > 0) {
          while (board.scrollLeft >= W) { board.appendChild(board.firstElementChild); board.scrollLeft -= W; }
        } else {
          while (board.scrollLeft < W) {
            const last = board.lastElementChild;
            const lw = last.getBoundingClientRect().width + gap;
            board.insertBefore(last, board.firstElementChild);
            board.scrollLeft += lw;
          }
        }
        const before = board.scrollLeft;
        board.scrollLeft += step;
        if (board.scrollLeft !== before) place(lastX, lastY);
      }
    }
    edgeFrame = requestAnimationFrame(edgeScroll);
  };
  edgeFrame = requestAnimationFrame(edgeScroll);

  return {
    move(ev) {
      lastX = ev.clientX; lastY = ev.clientY;
      item.style.left = (lastX - offsetX) + "px";
      item.style.top = (lastY - offsetY) + "px";
      place(lastX, lastY);
    },
    end() {
      cancelAnimationFrame(edgeFrame);
      document.removeEventListener("touchmove", preventScroll);
      window.removeEventListener("contextmenu", preventMenu);
      // The bucket the task was dropped into (in one-bucket view, that bucket is shown next).
      const destIndex = PRIORITIES.findIndex(p => p.key === placeholder.parentElement?.dataset.priority);
      placeholder.replaceWith(item);
      // Put the buckets back in their own order (the drag may have looped them round).
      const byKey = Object.fromEntries([...board.children].map(b => [b.querySelector(".bucket-list").dataset.priority, b]));
      for (const p of PRIORITIES) if (byKey[p.key]) board.appendChild(byKey[p.key]);
      item.classList.remove("dragging");
      if (originalStyle === null) item.removeAttribute("style");
      else item.setAttribute("style", originalStyle);
      document.body.style.userSelect = "";
      dragging = false;
      board.classList.remove("dragging-all");
      if (sideways && destIndex >= 0) {
        bucketIndex = destIndex;
        showBucketPanel();
      }
      dragEndedAt = Date.now();
      saveBucketOrder();
    }
  };
}

/* One priority bucket at a time: arrows (laptop) and sideways swipes (phone). */
function renderBucketNav() {
  const p = PRIORITIES[bucketIndex];
  els.bucketCurrent.textContent = "";
  els.bucketCurrent.style.setProperty("--c", p.color);
  els.bucketCurrent.append(p.label, el("small", { text: `${bucketIndex + 1} of ${PRIORITIES.length}` }));
}

function shiftBucket(step) {
  if (showAllBuckets) return;   // all buckets are visible, so there is nothing to move between
  // Circular: past the last bucket comes the first, and before the first comes the last.
  const n = PRIORITIES.length;
  bucketIndex = (bucketIndex + step + n) % n;
  showBucketPanel();
}

// Shows one priority bucket, from the summary pills. Leaves the all-buckets view first, unless it is locked.
function pickBucket(i) {
  bucketIndex = i;
  if (showAllBuckets && !bucketLock) {
    applyBucketMode(false);
    saveBucketPrefs();
  }
  if (showAllBuckets) {
    // Locked on all buckets: bring that bucket into view instead.
    els.buckets.querySelectorAll(":scope > .bucket")[i]?.scrollIntoView({ behavior: "smooth", block: "start" });
  } else {
    showBucketPanel();
  }
}

// Swiping only changes which bucket is visible. The tasks are not rebuilt.
function showBucketPanel() {
  renderBucketNav();
  els.buckets.querySelectorAll(":scope > .bucket").forEach((b, i) => b.classList.toggle("is-hidden", i !== bucketIndex));
}

els.bucketPrev.addEventListener("click", () => shiftBucket(-1));
els.bucketNext.addEventListener("click", () => shiftBucket(1));

// Sideways swipe on a phone or tablet. Vertical swipes still scroll the page.
function enableBucketSwipe() {
  let pid = null, sx = 0, sy = 0;
  els.buckets.addEventListener("pointerdown", e => {
    if (e.pointerType !== "touch") return;
    pid = e.pointerId; sx = e.clientX; sy = e.clientY;
  });
  window.addEventListener("pointerup", e => {
    if (pid === null || e.pointerId !== pid) return;
    pid = null;
    if (dragging) return;   // a task drag, not a swipe
    const dx = e.clientX - sx, dy = e.clientY - sy;
    if (Math.abs(dx) > 50 && Math.abs(dx) > Math.abs(dy) * 1.5) shiftBucket(dx < 0 ? 1 : -1);
  });
}

// Writes the new order and priorities from what is now on the board.
async function saveBucketOrder() {
  if (!user) return;
  const updates = [];
  const prevPriorities = [];
  let index = 0;
  for (const list of els.buckets.querySelectorAll(".bucket-list")) {
    const priority = list.dataset.priority;
    for (const li of list.querySelectorAll("li.task")) {
      const t = tasks.find(x => x.id === li.dataset.id);
      if (!t) continue;
      const change = {};
      if (t.order !== index) change.order = index;
      if ((t.priority ?? null) !== priority) {
        change.priority = priority;
        prevPriorities.push({ id: t.id, priority: t.priority ?? null });
      }
      t.order = index;
      t.priority = priority;
      if (Object.keys(change).length) updates.push([t.id, change]);
      index++;
    }
  }
  pushPriorityHistory(prevPriorities);
  refreshTasksUI();
  if (!updates.length) return;
  const batch = writeBatch(db);
  updates.forEach(([id, change]) => batch.update(taskRef(user.uid, id), change));
  try { await batch.commit(); }
  catch (err) { toast("Could not save the new order: " + err.message); }
}

enableBucketDrag();
enableBucketSwipe();

/* Manager add row: text or voice, Enter saves, mic stays on until closed. */
function buildManagerAddRow() {
  const input = el("input", { type: "text", class: "input", placeholder: "Add a task, by text or voice...", maxlength: 300, "aria-label": "New task" });
  const mic = el("button", { type: "button", class: "mic-btn", "aria-label": "Voice input for a new task", title: "Speak tasks" });
  mic.innerHTML = `<svg viewBox="0 0 24 24"><rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5 11a7 7 0 0 0 14 0M12 18v3"/></svg>`;
  const addBtn = el("button", { type: "button", class: "btn btn-primary", disabled: true }, "Add");

  const refresh = () => { addBtn.disabled = !input.value.trim(); };
  const submit = async () => {
    const text = input.value.trim();
    if (!text) return;
    input.value = "";
    managerSpeech?.reset();
    refresh();
    input.focus();
    try { await addTask(text); } catch { input.value = text; refresh(); }
  };

  input.addEventListener("input", refresh);
  input.addEventListener("keydown", e => { if (e.key === "Enter") { e.preventDefault(); submit(); } });
  addBtn.addEventListener("click", submit);
  managerSpeech = attachSpeech(mic, input);
  // A form, so the phone keyboard's Enter (or Done) key adds the task.
  const form = el("form", { class: "m-add", autocomplete: "off", onsubmit: e => { e.preventDefault(); submit(); } }, input, mic, addBtn);
  return el("div", { class: "m-add-wrap" }, form);
}

function openManager() {
  els.manager.hidden = false;
  document.body.style.overflow = "hidden";
  renderManager();
  $(".m-add-wrap", els.manager)?.remove();
  els.manager.querySelector(".modal-foot").before(buildManagerAddRow());
  setTimeout(() => $(".m-add input", els.manager)?.focus(), 50);
}

function closeManager() {
  managerSpeech?.stop();
  els.manager.hidden = true;
  document.body.style.overflow = "";
}

els.openManager.addEventListener("click", openManager);
els.manager.querySelectorAll("[data-close]").forEach(b => b.addEventListener("click", closeManager));
document.addEventListener("keydown", e => { if (e.key === "Escape" && !els.manager.hidden) closeManager(); });

/* ==========================================================================
   My stars: the medal for every rated day, and how many tasks are done
   ========================================================================== */

// Rated days as "yyyy-mm-dd" -> rating key, and the month the calendar is showing ({y, m}, m from 0).
let starRatings = new Map();
let starsMonth = null;

// Jumps straight to a box (by its selector), below the sticky top bar, and closes the account menu.
// It does not focus any input, so the phone keyboard does not pop up.
function scrollToCard(selector) {
  els.userMenuPop.hidden = true;
  els.userMenuBtn.setAttribute("aria-expanded", "false");
  const card = $(selector);
  if (!card) return;
  const bar = document.querySelector(".topbar");
  const offset = (bar ? bar.offsetHeight : 0) + 12;
  window.scrollTo({ top: window.scrollY + card.getBoundingClientRect().top - offset, behavior: "smooth" });
}

els.openPriorities.addEventListener("click", () => scrollToCard("#priorities-card"));
els.openReflection.addEventListener("click", () => scrollToCard("#reflection-card"));
$("#open-mistakes").addEventListener("click", () => scrollToCard("#mistake-card"));

function openStars() {
  if (!user) return;
  els.userMenuPop.hidden = true;
  els.userMenuBtn.setAttribute("aria-expanded", "false");
  els.stars.hidden = false;
  document.body.style.overflow = "hidden";
  // Completed tasks are counted from the task list, which already holds every task since the start.
  els.starsDone.textContent = String(tasks.filter(t => t.status === "done").length);
  els.starsRated.textContent = "…";
  const now = parseKey(today);
  starsMonth = { y: now.getFullYear(), m: now.getMonth() };
  renderStarCalendar();
  loadStars();
}

async function loadStars() {
  try {
    const snap = await getDocs(collection(db, "users", user.uid, "days"));
    starRatings = new Map(snap.docs
      .map(d => [d.id, d.data().rating])
      .filter(([key, rating]) => key >= START_KEY && key <= today && RATINGS.some(r => r.key === rating)));
    els.starsRated.textContent = String(starRatings.size);
    renderStarCalendar();
  } catch (err) {
    els.starsRated.textContent = "0";
    toast("Could not load your stars: " + err.message, 4000);
  }
}

// Names shown for each medal on the calendar and its legend.
const STAR_NAME = { gold: "Diamond", best: "Gold", average: "Silver", wasted: "Rusty Iron" };

// One month as a calendar: each day shows its medal, if a rating was given on it.
function renderStarCalendar() {
  if (!starsMonth) return;
  const { y, m } = starsMonth;
  const first = new Date(y, m, 1);
  const daysInMonth = new Date(y, m + 1, 0).getDate();
  const startMonth = START_KEY.slice(0, 7), todayMonth = today.slice(0, 7);
  const thisMonth = `${y}-${pad(m + 1)}`;

  els.calTitle.textContent = first.toLocaleDateString(undefined, { month: "long", year: "numeric" });
  els.calPrev.disabled = thisMonth <= startMonth;
  els.calNext.disabled = thisMonth >= todayMonth;

  els.calGrid.innerHTML = "";
  // Weeks start on Monday.
  for (const name of ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"]) {
    els.calGrid.append(el("div", { class: "cal-wd", "aria-hidden": "true", text: name }));
  }
  const offset = (first.getDay() + 6) % 7;
  for (let i = 0; i < offset; i++) els.calGrid.append(el("div", { class: "cal-cell is-blank", "aria-hidden": "true" }));
  for (let d = 1; d <= daysInMonth; d++) {
    const key = `${thisMonth}-${pad(d)}`;
    const inRange = key >= START_KEY && key <= today;
    const r = RATINGS.find(item => item.key === starRatings.get(key));
    const cell = el("div", {
      class: "cal-cell" + (inRange ? "" : " is-off") + (key === today ? " is-today" : ""),
      title: r ? `${longDate(key)}: ${STAR_NAME[r.key]}` : longDate(key)
    }, el("span", { class: "cal-day", text: String(d) }));
    if (r) {
      const icon = badgeIcon(r);
      icon.classList.add("cal-badge");
      cell.append(icon);
    }
    els.calGrid.append(cell);
  }

  els.calLegend.innerHTML = "";
  for (const r of RATINGS) {
    const icon = badgeIcon(r);
    icon.classList.add("cal-badge");
    els.calLegend.append(el("li", {}, icon, el("span", { text: STAR_NAME[r.key] })));
  }
}

els.calPrev.addEventListener("click", () => {
  starsMonth = starsMonth.m === 0 ? { y: starsMonth.y - 1, m: 11 } : { y: starsMonth.y, m: starsMonth.m - 1 };
  renderStarCalendar();
});
els.calNext.addEventListener("click", () => {
  starsMonth = starsMonth.m === 11 ? { y: starsMonth.y + 1, m: 0 } : { y: starsMonth.y, m: starsMonth.m + 1 };
  renderStarCalendar();
});


/* ==========================================================================
   Custom boxes: the user adds their own from the account menu ("Add a box").
   Each box is one document (users/{uid}/boxes/{id}) with its name, line,
   colour and saved list. It works like Imprint: edit, drag to reorder, delete.
   ========================================================================== */

// Colours and background patterns for new boxes. They are picked for each box when it is added (the least used so far),
// and saved with the box, so a box keeps its look.
const BOX_PALETTE = ["#F5C26B", "#2DD4BF", "#86EFAC", "#93C5FD", "#A5B4FC", "#C4B5FD", "#F9A8D4", "#FB923C", "#F87171",
  "#FDE047", "#6EE7B7", "#67E8F9", "#E879F9", "#BEF264", "#FCA5A5", "#7DD3FC", "#D8B4FE", "#5EEAD4"];
const BOX_PATTERNS = ["dots", "diamonds", "waves", "crosses", "triangles", "rings"];
const boxKind = id => "box:" + id;
let boxesUnsub = null;

const pickRandom = arr => arr[Math.floor(Math.random() * arr.length)];
// The option used least in usedList (ties broken at random), so repeats are as few as possible.
function leastUsed(options, usedList) {
  const count = o => usedList.filter(u => u === o).length;
  const min = Math.min(...options.map(count));
  return pickRandom(options.filter(o => count(o) === min));
}
// Colours already on screen, lower case, so a new box avoids the ones in use.
const usedCardColors = () => [...document.querySelectorAll(".card")]
  .map(c => c.style.getPropertyValue("--card-c").trim().toLowerCase()).filter(Boolean);
// A stable pick for a box saved before colours and patterns were chosen for each one.
const hashId = s => [...String(s)].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7);
// The colour and pattern for a new box: the least used of each.
function pickNewBoxStyle() {
  return {
    color: leastUsed(BOX_PALETTE.map(c => c.toLowerCase()), usedCardColors()),
    pattern: leastUsed(BOX_PATTERNS, [...document.querySelectorAll(".box-card")].map(c => c.dataset.pattern))
  };
}

// Keeps the boxes on screen in step with the account: new ones appear, removed ones go, and each list shows its saved entries.
function startBoxes() {
  boxesUnsub = onSnapshot(collection(db, "users", user.uid, "boxes"), snap => {
    const docs = snap.docs.slice().sort((a, b) => (a.data().createdAt ?? 0) - (b.data().createdAt ?? 0));
    const ids = new Set(docs.map(d => boxKind(d.id)));
    for (const kind of Object.keys(ENTRY_KINDS)) {
      if (ENTRY_KINDS[kind].customId && !ids.has(kind)) removeCustomBox(kind);
    }
    for (const d of docs) {
      const kind = boxKind(d.id);
      if (ENTRY_KINDS[kind]) updateCustomBox(kind, d.data());
      else addCustomBox(d.id, d.data());
    }
  }, err => toast("Could not load your boxes: " + err.message, 4000));
}

// Builds one box and wires it the same way as the built-in lists.
function addCustomBox(id, data) {
  const kind = boxKind(id);
  ENTRY_KINDS[kind] = { field: "items", shared: true, customId: id, keepOnClear: true, legacy: () => [] };
  entryState[kind] = { items: [], editing: false, draft: [] };
  const card = buildCustomCard(id, data);
  els.boxGrid.append(card);
  els.entryInput[kind] = card.querySelector("input");
  els.entryList[kind] = card.querySelector(".numbered-list");
  els.entryEdit[kind] = card.querySelector(".entry-edit-btn:not(.box-remove)");
  wireEntryKind(kind);
  attachSpeech(card.querySelector(".mic-btn"), els.entryInput[kind], () => addEntryFromInput(kind));
  updateCustomBox(kind, data);
}

// Takes the saved entries for a box, unless its editor is open (its draft is kept).
function updateCustomBox(kind, data) {
  const s = entryState[kind];
  if (!s || s.editing) return;
  s.items = Array.isArray(data.items) ? data.items : [];
  renderEntries(kind);
  setEntryButton(kind);
}

function removeCustomBox(kind) {
  els.entryList[kind].closest(".card").remove();
  delete els.entryInput[kind];
  delete els.entryList[kind];
  delete els.entryEdit[kind];
  delete entryState[kind];
  delete ENTRY_KINDS[kind];
}

// The same card as Imprint: header with edit and remove, the entry box, and the list.
function buildCustomCard(id, data) {
  const title = data.title || "Untitled box";
  const color = data.color || BOX_PALETTE[hashId(id) % BOX_PALETTE.length];
  const pattern = data.pattern || BOX_PATTERNS[hashId(id) % BOX_PATTERNS.length];
  const titleId = "box-title-" + id;
  const titleEl = el("h2", { id: titleId, class: "card-title", text: title });
  const editBtn = el("button", { type: "button", class: "icon-btn entry-edit-btn", "aria-label": "Edit " + title, title: "Edit" });
  editBtn.innerHTML = PENCIL_SVG;
  const micBtn = el("button", { type: "button", class: "mic-btn", "aria-label": "Start voice input for " + title, title: "Speak" });
  micBtn.innerHTML = MIC_SVG;
  const removeBtn = el("button", {
    type: "button", class: "icon-btn entry-edit-btn box-remove", "aria-label": "Remove box " + title, title: "Remove box",
    onclick: () => removeBox(id, title)
  });
  removeBtn.innerHTML = TRASH_SVG;
  const input = el("input", { class: "input", type: "text", maxlength: 500, placeholder: "Write an entry, then press Enter", "aria-label": "New entry in " + title });
  const list = el("ul", { class: "numbered-list star-list" });
  return el("section", {
    class: "card day-lockable entry-card box-card", "aria-labelledby": titleId, "data-pattern": pattern,
    style: { "--card-c": color, "--title-c": `color-mix(in srgb, ${color} 45%, white)` }
  },
    el("div", { class: "card-head" },
      el("div", {},
        el("div", { class: "card-title-row" }, titleEl, el("div", { class: "card-tools" }, editBtn, micBtn, removeBtn)),
        data.sub ? el("p", { class: "card-sub", text: data.sub }) : null)),
    el("div", { class: "entry-input-row" }, input),
    el("div", { class: "numbered-wrap" }, el("h3", { class: "mini-title", text: "Your entries" }), list)
  );
}

async function removeBox(id, title) {
  if (!user) return;
  if (!window.confirm(`Remove the box "${title}" and every entry in it?`)) return;
  try {
    await deleteDoc(doc(db, "users", user.uid, "boxes", id));
    toast("Box removed.", 2200);
  } catch (err) {
    toast("Could not remove the box: " + err.message);
  }
}

function openNewBox() {
  if (!user) return;
  els.userMenuPop.hidden = true;
  els.boxForm.reset();
  els.boxError.hidden = true;
  els.newBox.hidden = false;
  els.boxTitle.focus();
}

function closeNewBox() { els.newBox.hidden = true; }

els.openAddBox.addEventListener("click", openNewBox);
els.newBox.querySelectorAll("[data-close]").forEach(b => b.addEventListener("click", closeNewBox));
document.addEventListener("keydown", e => { if (e.key === "Escape" && !els.newBox.hidden) closeNewBox(); });

els.boxForm.addEventListener("submit", async e => {
  e.preventDefault();
  if (!user) return;
  const title = els.boxTitle.value.replace(/\s+/g, " ").trim();
  if (!title) { els.boxError.textContent = "Give the box a name."; els.boxError.hidden = false; return; }
  const sub = els.boxSub.value.replace(/\s+/g, " ").trim();
  const style = pickNewBoxStyle();
  try {
    await setDoc(doc(collection(db, "users", user.uid, "boxes")), {
      title, sub, color: style.color, pattern: style.pattern, items: [], createdAt: Date.now(), updatedAt: serverTimestamp()
    });
    closeNewBox();
    toast(`"${title}" added.`, 2400);
  } catch (err) {
    els.boxError.textContent = "Could not add the box: " + err.message;
    els.boxError.hidden = false;
  }
});

/* ==========================================================================
   Forgiveness Workshop: a checklist of names, saved to the account and opened from the account menu.
   Type a name, then press Enter (or speak it). Tap a name to edit it; an empty name is removed.
   Swipe a name to the left to delete it. Press and hold, then drag, to move it.
   Tick the circle once a name is done: it leaves the list.
   ========================================================================== */

const fg = { items: [], editing: false, dragging: false };
let forgivenessUnsub = null;
let forgivenessSpeech = null;
let fgMoved = false;   // true once a name was swiped or dragged, so the click that ends that gesture does not open the editor

const forgivenessRef = uid => doc(db, "users", uid, "settings", "forgiveness");

function startForgiveness() {
  forgivenessUnsub = onSnapshot(forgivenessRef(user.uid), snap => {
    const saved = snap.data()?.items;
    fg.items = Array.isArray(saved) ? saved : [];
    // Do not redraw under a finger or an open editor. The list is redrawn when that ends.
    if (!els.forgiveness.hidden && !fg.editing && !fg.dragging) renderForgiveness();
  }, () => {});
}

// Saves the whole list (its order matters) and redraws it at once.
function saveForgiveness(items) {
  fg.items = items;
  renderForgiveness();
  if (!user) return;
  setDoc(forgivenessRef(user.uid), { items, updatedAt: serverTimestamp() }, { merge: true })
    .catch(err => toast("Could not save names: " + err.message, 4000));
}

function renderForgiveness() {
  const list = els.forgivenessList;
  list.innerHTML = "";
  fg.items.forEach((name, i) => {
    // The circle is the only control: ticking it means the name is done, so it leaves the list.
    const check = el("button", {
      type: "button", class: "fg-check", role: "checkbox", "aria-checked": "false",
      "aria-label": `${name}: done, remove from the list`, title: "Done: remove from the list",
      onclick: () => removeName(i)
    });
    const text = el("span", { class: "fg-name", tabindex: 0, title: "Tap to edit", text: name });
    list.append(el("li", { class: "fg-item", "data-id": String(i) }, el("div", { class: "fg-card" }, check, text)));
  });
  els.forgivenessEmpty.hidden = fg.items.length > 0;
  els.forgivenessCount.textContent = fg.items.length ? `${fg.items.length} to work on` : "";
}

function removeName(i) {
  saveForgiveness(fg.items.filter((_, k) => k !== i));
}

// Adds what is in the name box (typed or spoken) as the last name in the list.
function commitNameInput() {
  const input = els.forgivenessInput;
  const name = capitalizeWords(input.value);
  if (!name) return;
  input.value = "";
  saveForgiveness([...fg.items, name]);
}

// Turns one name into an editor. Enter, or leaving the box, saves it. Escape cancels. An empty name is removed.
function editName(row) {
  if (!row || fg.editing || fg.dragging) return;
  const i = Number(row.dataset.id);
  const text = row.querySelector(".fg-name");
  const input = el("input", { class: "input fg-edit", type: "text", maxlength: 120, "aria-label": "Edit name" });
  input.value = fg.items[i];
  fg.editing = true;
  let settled = false;
  const settle = save => {
    if (settled) return;
    settled = true;
    fg.editing = false;
    if (!save) { renderForgiveness(); return; }
    const name = capitalizeWords(input.value);
    if (!name) { removeName(i); return; }
    const items = fg.items.slice();
    items[i] = name;
    saveForgiveness(items);
  };
  input.addEventListener("keydown", e => {
    if (e.key === "Enter") { e.preventDefault(); settle(true); }
    else if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); settle(false); }
  });
  input.addEventListener("blur", () => settle(true));
  text.replaceWith(input);
  input.focus();
  input.select();
}

// Drags one name up or down the list. The others move aside, and letting go saves the new order.
function beginFgDrag(row, sx, sy) {
  const list = row.parentElement;
  const rect = row.getBoundingClientRect();
  const offsetX = sx - rect.left;
  const offsetY = sy - rect.top;
  const placeholder = el("li", { class: "drag-placeholder" });
  placeholder.style.height = rect.height + "px";
  row.after(placeholder);
  Object.assign(row.style, { position: "fixed", top: rect.top + "px", left: rect.left + "px", width: rect.width + "px", zIndex: "200" });
  row.classList.add("dragging");
  fg.dragging = true;
  document.body.style.userSelect = "none";
  const preventScroll = ev => { if (ev.cancelable) ev.preventDefault(); };
  document.addEventListener("touchmove", preventScroll, { passive: false });
  return {
    move(ev) {
      row.style.left = (ev.clientX - offsetX) + "px";
      row.style.top = (ev.clientY - offsetY) + "px";
      const target = [...list.querySelectorAll(".fg-item:not(.dragging)")].find(s => {
        const r = s.getBoundingClientRect();
        return ev.clientY < r.top + r.height / 2;
      });
      if (target) { if (placeholder.nextElementSibling !== target) list.insertBefore(placeholder, target); }
      else if (list.lastElementChild !== placeholder) list.appendChild(placeholder);
    },
    end() {
      document.removeEventListener("touchmove", preventScroll);
      placeholder.replaceWith(row);
      row.classList.remove("dragging");
      row.removeAttribute("style");
      document.body.style.userSelect = "";
      fg.dragging = false;
      const order = [...list.querySelectorAll(".fg-item")].map(n => Number(n.dataset.id));
      if (order.every((id, k) => id === k)) renderForgiveness();
      else saveForgiveness(order.map(id => fg.items[id]));
    }
  };
}

// One pointer gesture on a name. Touch: a sideways swipe works at once, a press and hold starts a drag,
// and an up-or-down movement scrolls the list. Mouse: a sideways swipe deletes, an up-or-down drag moves the name.
function enableForgivenessGestures(list) {
  const HOLD_MS = 220;
  list.addEventListener("pointerdown", e => {
    if (e.button > 0 || fg.editing || e.target.closest(".fg-check, .fg-edit")) return;
    const row = e.target.closest(".fg-item");
    if (!row || !list.contains(row)) return;
    const card = row.querySelector(".fg-card");
    const touch = e.pointerType === "touch";
    const pid = e.pointerId;
    const sx = e.clientX, sy = e.clientY;
    const width = row.offsetWidth;
    let mode = null;      // "swipe" or "drag" once decided
    let dx = 0;
    let drag = null;
    let timer = 0;
    fgMoved = false;

    const stop = () => {
      clearTimeout(timer);
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
    };
    const startDrag = () => { mode = "drag"; fgMoved = true; drag = beginFgDrag(row, sx, sy); };
    const onMove = ev => {
      if (ev.pointerId !== pid) return;
      if (mode === "drag") { drag.move(ev); return; }
      const mx = ev.clientX - sx, my = ev.clientY - sy;
      if (mode !== "swipe") {
        if (Math.abs(mx) < 8 && Math.abs(my) < 8) return;
        fgMoved = true;
        clearTimeout(timer);
        if (Math.abs(mx) <= Math.abs(my)) {          // up or down
          if (touch) { stop(); return; }              // touch: the list scrolls
          startDrag();                                // mouse: drag the name
          drag.move(ev);
          return;
        }
        if (mx > 0) { stop(); return; }              // sideways to the right does nothing
        mode = "swipe";
        card.style.transition = "none";
      }
      dx = Math.min(0, mx);
      card.style.transform = `translateX(${dx}px)`;
      row.classList.toggle("is-swiping", dx < -4);
    };
    const onUp = ev => {
      if (ev.pointerId !== pid) return;
      stop();
      if (mode === "drag") { drag.end(); return; }
      if (mode !== "swipe") return;
      card.style.transition = "";
      if (-dx > width * 0.4) {
        // Far enough: the name slides off and is removed.
        card.style.transform = `translateX(-${width}px)`;
        const i = Number(row.dataset.id);
        setTimeout(() => removeName(i), 150);
      } else {
        card.style.transform = "";
        row.classList.remove("is-swiping");
      }
    };

    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
    if (touch) timer = setTimeout(() => { if (!mode) startDrag(); }, HOLD_MS);
  });
}

function openForgiveness() {
  if (!user) return;
  els.userMenuPop.hidden = true;
  els.userMenuBtn.setAttribute("aria-expanded", "false");
  els.forgiveness.hidden = false;
  document.body.style.overflow = "hidden";
  renderForgiveness();
}

function closeForgiveness() {
  document.activeElement?.blur?.();   // a name still being edited is saved first
  forgivenessSpeech?.stop();
  els.forgiveness.hidden = true;
  document.body.style.overflow = "";
}

els.openForgiveness.addEventListener("click", openForgiveness);
els.forgiveness.querySelectorAll("[data-close]").forEach(b => b.addEventListener("click", closeForgiveness));
document.addEventListener("keydown", e => { if (e.key === "Escape" && !els.forgiveness.hidden) closeForgiveness(); });
els.forgivenessForm.addEventListener("submit", e => { e.preventDefault(); commitNameInput(); });
// Tapping a name opens its editor (not after a swipe or drag). Enter on a focused name does the same.
els.forgivenessList.addEventListener("click", e => {
  const name = e.target.closest(".fg-name");
  if (name && !fgMoved) editName(name.closest(".fg-item"));
});
els.forgivenessList.addEventListener("keydown", e => {
  if (e.key === "Enter" && e.target.classList.contains("fg-name")) editName(e.target.closest(".fg-item"));
});
enableForgivenessGestures(els.forgivenessList);
forgivenessSpeech = attachSpeech($('[data-speech="forgive"]'), els.forgivenessInput, commitNameInput);

function closeStars() {
  els.stars.hidden = true;
  document.body.style.overflow = "";
}

// Clears every completed task, on every day, so the count starts again at 0. Only tasks are removed:
// diary entries, ratings and submitted pages are kept.
async function clearCompletedTasks() {
  if (!user) return;
  const done = tasks.filter(t => t.status === "done");
  if (!done.length) { toast("No completed tasks to clear.", 2200); return; }
  try {
    // Firestore batches hold at most 500 writes, so delete in chunks.
    for (let i = 0; i < done.length; i += 450) {
      const batch = writeBatch(db);
      done.slice(i, i + 450).forEach(t => batch.delete(taskRef(user.uid, t.id)));
      await batch.commit();
    }
    els.starsDone.textContent = "0";
    toast(`Cleared ${done.length} completed task${done.length === 1 ? "" : "s"}.`, 2600);
  } catch (err) {
    toast("Could not clear completed tasks: " + err.message, 4000);
  }
}

els.openStars.addEventListener("click", openStars);
$("#clear-completed").addEventListener("click", clearCompletedTasks);
els.stars.querySelectorAll("[data-close]").forEach(b => b.addEventListener("click", closeStars));
document.addEventListener("keydown", e => { if (e.key === "Escape" && !els.stars.hidden) closeStars(); });

/* ==========================================================================
   Boot (runs after every function and constant above is defined)
   ========================================================================== */

/* Phones: hide the top bar while scrolling down, show it again on the way up or at the top. */
(() => {
  const topbar = document.querySelector(".topbar");
  let lastY = window.scrollY;
  let ticking = false;

  const update = () => {
    ticking = false;
    const y = Math.max(0, window.scrollY);
    const delta = y - lastY;
    if (y <= 40) topbar.classList.remove("is-hidden");
    else if (delta > 6) topbar.classList.add("is-hidden");
    else if (delta < -6) topbar.classList.remove("is-hidden");
    if (Math.abs(delta) > 6) lastY = y;
  };

  window.addEventListener("scroll", () => {
    if (!ticking) { ticking = true; requestAnimationFrame(update); }
  }, { passive: true });
})();

/* Scroll position: kept in this page's history entry (not in storage), so a refresh returns to the same place.
   The boxes load from the cloud after the page opens, so the position is re-applied for a few seconds,
   until the page is tall enough. Any touch, wheel, key or click by the user stops it at once. */
(() => {
  if ("scrollRestoration" in history) history.scrollRestoration = "manual";
  let saveTimer = 0;
  window.addEventListener("scroll", () => {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      try { history.replaceState({ ...(history.state || {}), scrollY: Math.round(window.scrollY) }, ""); } catch {}
    }, 150);
  }, { passive: true });

  const saved = Number(history.state?.scrollY) || 0;
  let restoring = saved > 0;
  const stop = () => { restoring = false; };
  ["wheel", "touchstart", "keydown", "pointerdown"].forEach(t => window.addEventListener(t, stop, { passive: true, once: true }));
  const started = Date.now();
  const tryRestore = () => {
    if (!restoring) return;
    window.scrollTo(0, saved);
    if (Math.abs(window.scrollY - saved) < 2 || Date.now() - started > 8000) { restoring = false; return; }
    setTimeout(tryRestore, 120);
  };
  if (restoring) setTimeout(tryRestore, 0);
})();

/* Bioluminescent abyss: small rising spores drifting behind the page. */
(() => {
  const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
  const abyss = document.querySelector(".abyss");
  const palette = ["0,245,212", "241,91,181", "0,187,249"];

  if (abyss && !reduceMotion.matches) {
    for (let i = 0; i < 70; i++) {
      const spore = document.createElement("span");
      spore.className = "abyss-spore";
      spore.style.cssText =
        `--x:${(Math.random() * 100).toFixed(1)}%;` +
        `--s:${(4 + Math.random() * 8).toFixed(1)}px;` +
        `--c:${palette[i % palette.length]};` +
        `--dur:${(12 + Math.random() * 14).toFixed(1)}s;` +
        `--delay:${(-Math.random() * 26).toFixed(1)}s;` +
        `--drift:${((Math.random() * 2 - 1) * 80).toFixed(0)}px;` +
        `--o:${(0.7 + Math.random() * 0.3).toFixed(2)}`;
      abyss.appendChild(spore);
    }
  }

})();

buildQuickSort(els.prioQuickSort, "Put all of these in:", prioritizeTargets);
buildQuickSort(els.managerQuickSort, "All open tasks:", dayScopeTasks);
els.managerQuickSort.append(el("button", {
  type: "button", class: "btn btn-ghost btn-sm qs-btn qs-revert", title: "Revert priorities", "aria-label": "Revert priorities",
  onclick: revertPriorities
}));
els.managerQuickSort.querySelector(".qs-revert").innerHTML =
  '<svg class="btn-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M9 14L4 9l5-5"/><path d="M4 9h10.5a5.5 5.5 0 0 1 0 11H11"/></svg><span class="qs-full">Revert priorities</span>';
updateRevertButtons();

renderDate();
renderQuote();
renderRatings();
renderSubmitState();
renderAllEntries();
renderBlueprint();
renderToggleLabel();

/* ==========================================================================
   Goal timeline: tap "smart goal" in Top priorities. Each step is a date and what happens then.
   Saved to the account, and matched to the goal by its priority text.
   ========================================================================== */
const goalTimelinesRef = uid => doc(db, "users", uid, "settings", "goalTimelines");
let goalTimelines = [];          // [{ title, steps: [{ date, text, done }] }]
let goalTitleOpen = null;        // the goal whose timeline is open (null = closed)
let goalEditing = false;         // false: the timeline is fixed (only ticks). true: dates, text, move and delete show.

// "January 12": the month in full, then the day. The year is not shown.
function formatStepDate(key) {
  if (!key) return "";
  const [y, m, d] = key.split("-").map(Number);
  return new Date(y, m - 1, d).toLocaleDateString("en-US", { month: "long", day: "numeric" });
}

// The pencil (edit) button: turns edit mode on and off. Off means the timeline is fixed.
function toggleGoalEdit() {
  goalEditing = !goalEditing;
  setGoalEditing();
  renderGoalSteps();
}
function setGoalEditing() {
  els.goalTimeline.classList.toggle("is-editing", goalEditing);
  const btn = $("#goal-edit-toggle");
  btn.innerHTML = goalEditing ? CHECK_SVG : PENCIL_SVG;
  btn.setAttribute("aria-label", goalEditing ? "Finish editing" : "Edit timeline");
  btn.title = goalEditing ? "Finish editing" : "Edit timeline";
}
let goalTimelinesUnsub = null;

// Steps without a date go last.
const byStepDate = (a, b) => (a.date || "\uffff").localeCompare(b.date || "\uffff");
const goalEntry = title => goalTimelines.find(g => g.title === title);
const ensureGoal = title => {
  let g = goalEntry(title);
  if (!g) { g = { title, steps: [] }; goalTimelines.push(g); }
  return g;
};

function startGoalTimelines() {
  goalTimelinesUnsub = onSnapshot(goalTimelinesRef(user.uid), snap => {
    const g = snap.data()?.goals;
    goalTimelines = Array.isArray(g) ? g : [];
    // Do not redraw under a finger that is typing in a step.
    if (goalTitleOpen !== null && !els.goalTimeline.contains(document.activeElement)) renderGoalSteps();
  }, () => {});
}

// Saves every goal that has steps. A goal with no steps left is removed from the account.
function saveGoalTimelines() {
  if (!user) return;
  const goals = goalTimelines
    .filter(g => g.steps.length)
    .map(g => ({ title: g.title, steps: g.steps.slice().sort(byStepDate) }));
  setDoc(goalTimelinesRef(user.uid), { goals, updatedAt: serverTimestamp() }, { merge: true })
    .catch(err => toast("Could not save the timeline: " + err.message, 4000));
}

function openGoalTimeline(title) {
  if (!user) return;
  goalTitleOpen = title;
  goalEditing = false;                // a timeline always opens fixed
  setGoalEditing();
  els.goalTimelineGoal.textContent = title;
  els.goalTimeline.hidden = false;
  document.body.style.overflow = "hidden";
  renderGoalSteps();
}

function closeGoalTimeline() {
  document.activeElement?.blur?.();   // a step still being typed in is saved first
  els.goalTimeline.hidden = true;
  goalTitleOpen = null;
  goalEditing = false;
  setGoalEditing();
  document.body.style.overflow = "";
}

// With no steps, the pop-up shows one way to start (a finish date). With steps, it shows the timeline and progress.
function renderGoalSteps() {
  const steps = (goalEntry(goalTitleOpen)?.steps ?? []).slice().sort(byStepDate);
  const nextStep = steps.find(s => !s.done);   // the first step not yet done is the one to focus on
  els.goalSteps.innerHTML = "";
  steps.forEach(step => els.goalSteps.append(goalStepRow(step, step === nextStep)));
  els.goalSteps.hidden = steps.length === 0;
  els.goalEmpty.hidden = steps.length > 0;
  renderGoalProgress(steps);
}

// Leading or lagging: how many steps are done, compared with how many should be done by today.
// Lagging: some steps have passed their date without being ticked. Leading: steps were ticked ahead of their dates.
function goalStatus(steps) {
  const total = steps.length;
  const done = steps.filter(s => s.done).length;
  const due = steps.filter(s => s.date && s.date <= today).length;
  return { total, done, diff: done - due };
}

// "2 of 5 done" and whether you are on track, leading or lagging. The copy icon follows this (see copyGoalPrompt).
function renderGoalProgress(steps) {
  const { total, done, diff } = goalStatus(steps);
  els.goalProgressBar.style.width = (total ? Math.round((done / total) * 100) : 0) + "%";
  let label = total ? `${done} of ${total} done` : "No steps yet";
  if (total) {
    if (diff < 0) label += ` · Lagging by ${-diff} step${-diff === 1 ? "" : "s"}`;
    else if (diff > 0) label += ` · Leading by ${diff} step${diff === 1 ? "" : "s"}`;
    else label += " · On track";
  }
  els.goalProgressText.textContent = label;
  els.goalProgressText.classList.toggle("is-lagging", diff < 0);
  els.goalProgressText.classList.toggle("is-leading", diff > 0);
  $("#goal-ai-copy").title = diff === 0 ? "Copy the prompt to make a timeline" : "Copy the prompt to re-plan from where I am";
}

// One step: a tick, the date and what happens, with its state shown as Next or Overdue.
function goalStepRow(step, isNext) {
  const overdue = !step.done && !!step.date && step.date < today;
  const state = step.done ? "is-done" : overdue ? "is-overdue" : isNext ? "is-next" : "";
  // Fixed view shows "January 12" as text. Edit mode shows the date box instead.
  const dateLabel = el("span", { class: "tl-date-label" }, formatStepDate(step.date) || "No date");
  const date = el("input", { class: "tl-date tl-edit-only tl-date-input", type: "date", "aria-label": "Step date",
    onchange: e => { step.date = e.target.value; saveGoalTimelines(); renderGoalSteps(); } });
  date.value = step.date || "";
  const text = el("input", { class: "tl-text", type: "text", maxlength: 200, placeholder: "What happens on this date", "aria-label": "What happens",
    readonly: !goalEditing,
    onchange: e => { step.text = e.target.value.trim(); saveGoalTimelines(); } });
  text.value = step.text || "";
  const tick = el("button", { type: "button", class: "tl-tick", role: "checkbox", "aria-checked": String(!!step.done),
    "aria-label": step.done ? "Mark as not done" : "Mark as done",
    onclick: () => { step.done = !step.done; saveGoalTimelines(); renderGoalSteps(); } });
  tick.innerHTML = CHECK_SVG;
  const del = el("button", { type: "button", class: "tl-del tl-edit-only", "aria-label": "Delete step", title: "Delete",
    onclick: () => {
      const g = goalEntry(goalTitleOpen);
      if (g) g.steps = g.steps.filter(s => s !== step);
      saveGoalTimelines();
      renderGoalSteps();
    } });
  del.innerHTML = TRASH_SVG;

  // Move from here: this step moves to a new date, and every later step moves by the same number of days.
  const shiftPanel = el("div", { class: "tl-shift", hidden: true });
  const shiftDate = el("input", { class: "tl-date tl-shift-date", type: "date", "aria-label": "New date for this step" });
  shiftDate.value = step.date || "";
  const shiftApply = el("button", { type: "button", class: "btn btn-primary btn-sm", onclick: () => {
      if (!step.date || !shiftDate.value) { toast("Pick a new date for this step.", 2600); return; }
      const delta = daysBetween(step.date, shiftDate.value);
      const g = goalEntry(goalTitleOpen);
      if (!g || !delta) { shiftPanel.hidden = true; return; }
      const sorted = g.steps.slice().sort(byStepDate);
      const later = sorted.slice(sorted.indexOf(step));
      later.forEach(s => { if (s.date) s.date = addDays(s.date, delta); });
      saveGoalTimelines();
      renderGoalSteps();
      toast(`Moved ${later.length} step${later.length === 1 ? "" : "s"}.`, 2400);
    } }, "Move steps");
  const shiftCancel = el("button", { type: "button", class: "btn btn-ghost btn-sm", onclick: () => { shiftPanel.hidden = true; } }, "Cancel");
  shiftPanel.append(el("p", { class: "tl-shift-help" }, "This step and every step after it move by the same number of days."), shiftDate, el("div", { class: "tl-shift-actions" }, shiftApply, shiftCancel));
  const shiftBtn = el("button", { type: "button", class: "tl-action tl-edit-only", "aria-expanded": "false", onclick: () => {
      shiftPanel.hidden = !shiftPanel.hidden;
      shiftBtn.setAttribute("aria-expanded", String(!shiftPanel.hidden));
    } }, "Move from here");
  if (!step.date) shiftBtn.disabled = true;

  const meta = el("div", { class: "tl-meta" }, dateLabel, date,
    state === "is-next" ? el("span", { class: "tl-chip" }, "Next") : null,
    state === "is-overdue" ? el("span", { class: "tl-chip is-overdue" }, "Overdue") : null);

  return el("li", { class: `tl-step ${state}` },
    el("span", { class: "tl-node", "aria-hidden": "true" }),
    el("div", { class: "tl-body" }, meta, text, el("div", { class: "tl-actions tl-edit-only" }, shiftBtn, del)),
    tick, shiftPanel);
}

function addGoalStep() {
  if (goalTitleOpen === null) return;
  ensureGoal(goalTitleOpen).steps.push({ date: "", text: "", done: false });
  saveGoalTimelines();
  renderGoalSteps();
  els.goalSteps.querySelector(".tl-step:last-child .tl-text")?.focus();
}

// Helps build a timeline: five steps spread evenly from today to the finish date. Each one can be reworded or moved.
function suggestGoalSteps() {
  const finish = $("#goal-deadline").value;
  if (!finish) { toast("Pick a finish date first.", 2600); return; }
  const days = daysBetween(today, finish);
  if (days < 1) { toast("Pick a finish date after today.", 2600); return; }
  const plan = [
    "Start: take the first small action",
    "Quarter way: check progress and adjust",
    "Halfway: review what is working",
    "Three quarters: push to finish",
    "Finish: the goal is done"
  ];
  const g = ensureGoal(goalTitleOpen);
  plan.forEach((text, i) => g.steps.push({ date: addDays(today, Math.round((days * i) / (plan.length - 1))), text, done: false }));
  saveGoalTimelines();
  renderGoalSteps();
}

// Reads steps pasted from an AI: one per line, the date first, then what happens. Lines without a readable date are kept with no date.
const MONTH_NUMBER = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
const pad2 = n => String(n).padStart(2, "0");
function parseStepLine(line) {
  const src = line.trim();
  if (!src) return null;
  let date = "", m, match = null;
  if ((m = src.match(/\b(\d{4})-(\d{1,2})-(\d{1,2})\b/))) { date = `${m[1]}-${pad2(m[2])}-${pad2(m[3])}`; match = m[0]; }
  else if ((m = src.match(/\b(\d{1,2})\/(\d{1,2})\/(\d{4})\b/))) { date = `${m[3]}-${pad2(m[2])}-${pad2(m[1])}`; match = m[0]; }   // day/month/year
  else if ((m = src.match(/\b(\d{1,2})(?:st|nd|rd|th)?\s+([A-Za-z]{3,})\.?,?\s+(\d{4})\b/)) && MONTH_NUMBER[m[2].slice(0, 3).toLowerCase()]) {
    date = `${m[3]}-${pad2(MONTH_NUMBER[m[2].slice(0, 3).toLowerCase()])}-${pad2(m[1])}`; match = m[0];
  }
  else if ((m = src.match(/\b([A-Za-z]{3,})\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})\b/)) && MONTH_NUMBER[m[1].slice(0, 3).toLowerCase()]) {
    date = `${m[3]}-${pad2(MONTH_NUMBER[m[1].slice(0, 3).toLowerCase()])}-${pad2(m[2])}`; match = m[0];
  }
  // The text is what is left after the date, without the dash or colon that follows it.
  const rest = (match ? src.replace(match, "") : src).replace(/^[\s\-–—:|,.)]+/, "").replace(/\s+/g, " ").trim();
  if (!date && !rest) return null;
  return { date, text: rest.slice(0, 200), done: false };
}

// Add: the pasted steps are added to the timeline. Replace: only the steps not yet done are replaced; done steps stay.
function addPastedSteps(replaceUnfinished = false) {
  if (goalTitleOpen === null) return;
  const box = $("#goal-paste");
  const steps = box.value.split(/\r?\n/).map(parseStepLine).filter(Boolean);
  if (!steps.length) { toast("Paste at least one line first.", 2600); return; }
  const g = ensureGoal(goalTitleOpen);
  if (replaceUnfinished) g.steps = g.steps.filter(s => s.done);
  g.steps.push(...steps);
  box.value = "";
  $("#goal-paste").closest("details").open = false;
  saveGoalTimelines();
  renderGoalSteps();
  toast(replaceUnfinished ? "Unfinished steps replaced." : `${steps.length} step${steps.length === 1 ? "" : "s"} added.`, 2200);
}

// Start over: removes every step of this goal, after a confirmation. The goal can then get a new timeline.
function startOverGoal() {
  const g = goalEntry(goalTitleOpen);
  if (g) g.steps = [];
  $("#goal-confirm").hidden = true;
  saveGoalTimelines();
  renderGoalSteps();
  toast("Timeline deleted. You can start a new one.", 2600);
}

// The prompt to copy into an AI. It asks for lines in exactly the format the app reads (date first, then the step).
function goalAiPrompt(goal) {
  const finish = "";
  return [
    `Make me a timeline for this goal: "${goal}"`,
    `Today is ${today}. ${finish ? `I want to finish by ${finish}.` : "Choose a sensible finish date for it."}`,
    "",
    "Reply with only the timeline, one step per line, in this exact format:",
    "YYYY-MM-DD - what happens on that date",
    "",
    "Rules:",
    "- 6 to 10 steps, evenly spaced from today to the finish date.",
    "- The first step is a small action I can start today.",
    "- Each step is one short line, in plain English.",
    "- The last step is the finish.",
    "- No headings, no numbering, no bullets, no extra text.",
    "",
    "Example:",
    "2027-01-15 - Finish module 1 of the course",
    "2027-02-15 - Hold a 10 minute conversation"
  ].join("\n");
}

// The re-plan prompt, used when you are leading or lagging. It lists what is done and what is still to do.
function goalReplanPrompt(goal, steps) {
  const { diff } = goalStatus(steps);
  const n = Math.abs(diff);
  const sorted = steps.slice().sort(byStepDate);
  const line = s => `- ${s.date || "no date"} - ${s.text || "(no wording)"}`;
  const doneLines = sorted.filter(s => s.done).map(line);
  const todoLines = sorted.filter(s => !s.done).map(s => line(s) + (s.date && s.date < today ? " (date passed, not done)" : ""));
  const finish = sorted.map(s => s.date).filter(Boolean).pop() || "a date you choose";
  return [
    `Re-plan this goal: "${goal}"`,
    `Today is ${today}. I want to finish by ${finish}.`,
    diff < 0 ? `I am lagging by ${n} step${n === 1 ? "" : "s"}.` : `I am leading by ${n} step${n === 1 ? "" : "s"}.`,
    "",
    "Steps I have done:",
    ...(doneLines.length ? doneLines : ["- none yet"]),
    "",
    "Steps still to do:",
    ...(todoLines.length ? todoLines : ["- none"]),
    "",
    "Reply with only the new steps for what is still to do, one per line, in this exact format:",
    "YYYY-MM-DD - what happens on that date",
    "",
    "Rules:",
    "- Do not repeat the steps I have done.",
    diff < 0
      ? "- I am behind, so make the next steps smaller and realistic, so I can catch up without giving up."
      : "- I am ahead, so you may add a stretching step where it makes sense.",
    "- Space the steps evenly from today to the finish date.",
    "- 3 to 8 steps.",
    "- No headings, no numbering, no bullets, no extra text.",
    "",
    "Example:",
    "2027-03-01 - Book the first conversation session",
    "2027-04-01 - Hold a 15 minute conversation"
  ].join("\n");
}

// Copies the prompt for where you are: a new timeline when on track, a re-plan when leading or lagging.
// The icon briefly changes to a tick to confirm.
async function copyGoalPrompt() {
  if (goalTitleOpen === null) return;
  const btn = $("#goal-ai-copy");
  const steps = goalEntry(goalTitleOpen)?.steps ?? [];
  const useReplan = steps.length > 0 && goalStatus(steps).diff !== 0;
  const prompt = useReplan ? goalReplanPrompt(goalTitleOpen, steps) : goalAiPrompt(goalTitleOpen);
  try {
    await navigator.clipboard.writeText(prompt);
    btn.classList.add("is-copied");
    clearTimeout(btn._copiedTimer);
    btn._copiedTimer = setTimeout(() => btn.classList.remove("is-copied"), 1600);
  } catch {
    toast("Could not copy. Please try again.", 2600);
  }
}

els.goalTimelineGoal = $("#goal-timeline-goal");
els.goalTimeline = $("#goal-timeline");
els.goalSteps = $("#goal-steps");
els.goalEmpty = $("#goal-empty");
els.goalProgressBar = $("#goal-progress-bar");
els.goalProgressText = $("#goal-progress-text");
$("#goal-add-step").addEventListener("click", addGoalStep);
$("#goal-ai-copy").addEventListener("click", copyGoalPrompt);
$("#goal-edit-toggle").addEventListener("click", toggleGoalEdit);
$("#goal-empty-add").addEventListener("click", addGoalStep);
$("#goal-paste-add").addEventListener("click", () => addPastedSteps(false));
$("#goal-paste-replace").addEventListener("click", () => addPastedSteps(true));
$("#goal-reset").addEventListener("click", () => { $("#goal-confirm").hidden = false; });
$("#goal-reset-no").addEventListener("click", () => { $("#goal-confirm").hidden = true; });
$("#goal-reset-yes").addEventListener("click", startOverGoal);
els.goalTimeline.querySelectorAll("[data-close]").forEach(b => b.addEventListener("click", closeGoalTimeline));
document.addEventListener("keydown", e => { if (e.key === "Escape" && goalTitleOpen !== null) closeGoalTimeline(); });
