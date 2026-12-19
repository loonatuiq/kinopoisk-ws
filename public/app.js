"use strict";

/* ===== Настройки ===== */
// Ключ API в браузере не хранится: запросы идут на /api/search (см. src/worker.js).
const PAGE_SIZE = 10;
const CACHE_LIMIT = 30;
const RECENT_LIMIT = 6;
const MAX_FAVORITES = 1000;
const MAX_IMPORT_BYTES = 1024 * 1024;
const SORT_MODES = ["added", "name", "rating"];
const FAVORITES_KEY = "kinopoisk-ws-favorites";
const RECENT_KEY = "kinopoisk-ws-recent";
const SORT_KEY = "kinopoisk-ws-sort";
const IOS_HINT_KEY = "kinopoisk-ws-ios-hint-dismissed";

/* ===== Элементы ===== */
const $ = id => document.getElementById(id);
const searchForm = $("searchForm");
const searchInput = $("searchInput");
const clearBtn = $("clearBtn");
const recentEl = $("recent");
const recentChips = $("recentChips");
const recentClear = $("recentClear");
const tabsEl = $("tabs");
const searchTab = $("searchTab");
const favoritesTab = $("favoritesTab");
const favoriteCount = $("favoriteCount");
const toolbar = $("toolbar");
const sortSelect = $("sortSelect");
const exportBtn = $("exportBtn");
const importBtn = $("importBtn");
const importFile = $("importFile");
const statusEl = $("status");
const counterEl = $("counter");
const results = $("results");
const moreBtn = $("moreBtn");
const convertForm = $("convertForm");
const urlInput = $("urlInput");
const directResult = $("directResult");
const installBtn = $("installBtn");
const iosHint = $("iosHint");

/* ===== Хранилище (не падает в приватном режиме и при переполнении) ===== */
const storage = {
  read(key, fallback) {
    try {
      const raw = localStorage.getItem(key);
      return raw === null ? fallback : JSON.parse(raw);
    } catch {
      return fallback;
    }
  },
  write(key, value) {
    try {
      localStorage.setItem(key, JSON.stringify(value));
      return true;
    } catch {
      return false;
    }
  }
};

/* ===== Нормализация данных API ===== */
function pickTitle(raw) {
  const n = raw.name;
  const candidates = [typeof n === "string" ? n : n?.ru, n?.en, raw.alternativeName, raw.enName];
  const found = candidates.find(v => typeof v === "string" && v.trim());
  return found ? found.trim() : "Без названия";
}

// Постер грузим только по https: чужие ссылки из импортированного файла не должны уходить куда попало
function safeImageUrl(value) {
  const url = typeof value === "string" ? value.trim() : "";
  return /^https:\/\//i.test(url) ? url : "";
}

function pickPoster(raw) {
  const p = raw.poster;
  if (typeof p === "string") return safeImageUrl(p);
  return safeImageUrl(p?.previewUrl || p?.url || p?.preview);
}

function pickRating(raw) {
  const r = raw.rating;
  if (typeof r === "string") return r;
  if (r && typeof r === "object") {
    const kp = Number(r.kp);
    const imdb = Number(r.imdb);
    if (kp > 0) return `КП: ${kp.toFixed(1)}`;
    if (imdb > 0) return `IMDb: ${imdb.toFixed(1)}`;
    return "";
  }
  const n = Number(r);
  return n > 0 ? `КП: ${n.toFixed(1)}` : "";
}

// Числовая оценка для сортировки; 0 значит «нет оценки»
function pickScore(raw) {
  if (typeof raw.score === "number" && raw.score > 0) return raw.score;
  const r = raw.rating;
  if (r && typeof r === "object") {
    const kp = Number(r.kp);
    const imdb = Number(r.imdb);
    return kp > 0 ? kp : imdb > 0 ? imdb : 0;
  }
  if (typeof r === "number") return r > 0 ? r : 0;
  const m = typeof r === "string" ? r.match(/\d+(?:\.\d+)?/) : null;
  return m ? Number(m[0]) : 0;
}

const TYPE_LABELS = {
  movie: "Фильм",
  series: "Сериал",
  "tv-series": "Сериал",
  "animated-series": "Мультсериал",
  cartoon: "Мультфильм",
  anime: "Аниме",
  "tv-show": "Шоу"
};

function pickType(raw) {
  if (raw.isSeries === true) return "Сериал";
  const t = raw.type;
  if (typeof t !== "string") return "";
  return TYPE_LABELS[t] || t;
}

function normalize(raw) {
  if (!raw || typeof raw !== "object") return null;
  const id = String(raw.id ?? raw.kinopoiskId ?? raw.kinopoisk_id ?? raw.externalId?.kp ?? "");
  if (!/^\d{1,12}$/.test(id)) return null;
  return {
    id,
    name: pickTitle(raw),
    year: raw.year ?? raw.releaseYear ?? "",
    type: pickType(raw),
    rating: pickRating(raw),
    score: pickScore(raw),
    poster: pickPoster(raw)
  };
}

function wsUrl(id) {
  return `https://www.kinopoisk.ws/film/${encodeURIComponent(id)}/`;
}

/* ===== Состояние ===== */
const state = {
  view: "search",   // "search" | "favorites"
  query: "",
  items: [],        // результаты поиска (отдельно от избранного)
  page: 0,
  pages: 0,
  total: 0,
  loading: false,
  error: "",
  controller: null
};

let favorites = [];          // новые сверху: порядок и есть «по дате добавления»
let favIds = new Set();
let recent = [];             // недавние запросы, новые сверху
let sortMode = "added";
const pageCache = new Map(); // "запрос|страница" -> { items, pages, total }

function loadFavorites() {
  const raw = storage.read(FAVORITES_KEY, []);
  const seen = new Set();
  const list = [];
  for (const item of Array.isArray(raw) ? raw : []) {
    const m = normalize(item);
    if (m && !seen.has(m.id)) {
      seen.add(m.id);
      list.push(m);
    }
  }
  favorites = list;
  favIds = seen;
}

function saveFavorites() {
  return storage.write(FAVORITES_KEY, favorites);
}

function loadRecent() {
  const raw = storage.read(RECENT_KEY, []);
  recent = Array.isArray(raw)
    ? raw.filter(v => typeof v === "string" && v.trim()).slice(0, RECENT_LIMIT)
    : [];
}

function rememberQuery(q) {
  const lower = q.toLowerCase();
  recent = [q, ...recent.filter(v => v.toLowerCase() !== lower)].slice(0, RECENT_LIMIT);
  storage.write(RECENT_KEY, recent);
}

function loadSort() {
  const v = storage.read(SORT_KEY, "added");
  return SORT_MODES.includes(v) ? v : "added";
}

// Порядок показа избранного; сам массив favorites не меняем
function visibleFavorites() {
  if (sortMode === "name") return [...favorites].sort((a, b) => a.name.localeCompare(b.name, "ru"));
  if (sortMode === "rating") return [...favorites].sort((a, b) => b.score - a.score);
  return favorites;
}

function updateFavoriteCount() {
  favoriteCount.textContent = favorites.length ? String(favorites.length) : "";
}

function findMovie(id) {
  return state.items.find(m => m.id === id) || favorites.find(m => m.id === id);
}

/* ===== Вспомогательное для DOM ===== */
function h(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

// quiet: текст остаётся для скринридеров, но не дублирует счётчик в заголовке секции
function setStatus(text, isError = false, quiet = false) {
  if (statusEl.textContent !== text) statusEl.textContent = text;
  statusEl.classList.toggle("error", isError);
  statusEl.classList.toggle("quiet", quiet);
}

function createStarIcon(active) {
  const icon = h("span", "icon", active ? "★" : "☆");
  icon.setAttribute("aria-hidden", "true");
  return icon;
}

function createEmpty(mark, text) {
  const box = h("div", "empty");
  const symbol = h("span", "empty-mark", mark);
  symbol.setAttribute("aria-hidden", "true");
  box.append(symbol, h("span", null, text));
  return box;
}

function applyFavState(btn, active) {
  btn.classList.toggle("active", active);
  btn.setAttribute("aria-pressed", String(active));
  btn.replaceChildren(createStarIcon(active));
}

function placeholderText() {
  return h("div", "poster-empty", "Нет постера");
}

function createPoster(m) {
  const box = h("div", "poster");
  if (m.poster) {
    const img = document.createElement("img");
    img.src = m.poster;
    img.alt = "";
    img.loading = "lazy";
    img.decoding = "async";
    img.addEventListener("error", () => box.replaceChildren(placeholderText()), { once: true });
    box.append(img);
  } else {
    box.append(placeholderText());
  }
  return box;
}

function createCard(m) {
  const card = h("article", "tile");
  card.dataset.id = m.id;

  // Весь постер и название ведут на Kinopoisk.ws, звёздочка — отдельная кнопка в углу
  const link = h("a", "tile-link");
  link.href = wsUrl(m.id);
  link.target = "_blank";
  link.rel = "noopener noreferrer";
  link.setAttribute("aria-label", `${m.name}${m.year ? `, ${m.year}` : ""}. Открыть на Kinopoisk.ws`);
  link.append(createPoster(m));

  const info = h("div", "tile-info");
  const head = h("div", "tile-head");
  const arrow = h("span", "tile-arrow", "↗");
  arrow.setAttribute("aria-hidden", "true");
  head.append(h("div", "tile-title", m.name), arrow);
  info.append(head);
  const meta = [m.year, m.type].filter(Boolean).join(" · ");
  if (meta) info.append(h("div", "tile-meta", meta));
  if (m.rating) info.append(h("div", "tile-rating", m.rating));
  link.append(info);

  const fav = h("button", "fav");
  fav.type = "button";
  fav.dataset.action = "fav";
  fav.setAttribute("aria-label", `Избранное: ${m.name}`);
  applyFavState(fav, favIds.has(m.id));

  card.append(link, fav);
  return card;
}

function createSkeleton() {
  const card = h("div", "tile skeleton");
  card.setAttribute("aria-hidden", "true");
  card.append(h("div", "poster"));
  const info = h("div", "tile-info");
  for (const width of ["80%", "50%"]) {
    const line = h("div", "line");
    line.style.width = width;
    info.append(line);
  }
  card.append(info);
  return card;
}

/* ===== Отрисовка ===== */
function updateCounter() {
  if (state.view === "favorites") {
    counterEl.textContent = favorites.length ? String(favorites.length) : "";
    return;
  }
  counterEl.textContent = state.items.length
    ? `${state.items.length} / ${Math.max(state.total, state.items.length)}`
    : "";
}

function updateStatus() {
  updateCounter();
  if (state.view === "favorites") {
    setStatus(
      favorites.length ? `В избранном: ${favorites.length}` : "В избранном пока ничего нет.",
      false,
      favorites.length > 0
    );
    return;
  }
  if (state.loading) {
    setStatus(state.items.length ? "Загружаю ещё…" : "Ищу…");
    return;
  }
  if (state.error) {
    setStatus(state.error, true);
    return;
  }
  if (!state.query) {
    setStatus("");
    return;
  }
  setStatus(
    state.items.length
      ? `Показано ${state.items.length} из ${Math.max(state.total, state.items.length)}`
      : "Ничего не найдено. Проверь написание или попробуй другое название.",
    false,
    state.items.length > 0
  );
}

function updateMoreControls() {
  moreBtn.hidden = state.view !== "search" || state.loading || state.page >= state.pages;
  updateStatus();
}

// Недавние запросы показываем, когда поле поиска пустое
function renderRecent() {
  const show = state.view === "search" && !searchInput.value.trim() && recent.length > 0;
  recentEl.hidden = !show;
  recentChips.replaceChildren(...recent.map(q => {
    const chip = h("button", "chip", q);
    chip.type = "button";
    chip.addEventListener("click", () => {
      searchInput.value = q;
      clearBtn.hidden = false;
      searchMovies();
    });
    return chip;
  }));
}

function render() {
  const inFavorites = state.view === "favorites";
  const list = inFavorites ? visibleFavorites() : state.items;

  results.replaceChildren();

  if (!inFavorites && state.loading && !list.length) {
    for (let i = 0; i < 6; i++) results.append(createSkeleton());
  } else if (list.length) {
    const fragment = document.createDocumentFragment();
    for (const m of list) fragment.append(createCard(m));
    results.append(fragment);
  } else if (inFavorites) {
    results.append(createEmpty("☆", "Нажми на звёздочку в углу постера, и фильм появится здесь."));
  } else if (!state.query && !state.error) {
    results.append(createEmpty("⌗", "Введи название фильма или сериала, например «Интерстеллар»."));
  }

  toolbar.hidden = !inFavorites;
  sortSelect.disabled = favorites.length < 2;
  results.setAttribute("aria-busy", String(state.loading));
  renderRecent();
  updateMoreControls();
}

function showView(view) {
  state.view = view;
  const isSearch = view === "search";
  searchTab.setAttribute("aria-selected", String(isSearch));
  favoritesTab.setAttribute("aria-selected", String(!isSearch));
  results.setAttribute("aria-labelledby", isSearch ? "searchTab" : "favoritesTab");
}

/* ===== Избранное ===== */
function toggleFavorite(movie) {
  const id = movie.id;
  if (favIds.has(id)) {
    favorites = favorites.filter(m => m.id !== id);
    favIds.delete(id);
  } else {
    if (favorites.length >= MAX_FAVORITES) {
      setStatus(`В избранном уже ${MAX_FAVORITES} фильмов. Удали что-нибудь, чтобы добавить новое.`, true);
      return;
    }
    favorites.unshift({ ...movie });
    favIds.add(id);
  }
  const saved = saveFavorites();
  syncFavoriteUI(id);
  if (!saved) setStatus("Не удалось сохранить избранное: хранилище браузера недоступно.", true);
}

// Обновляем только затронутую кнопку, а не перерисовываем список целиком
function syncFavoriteUI(id) {
  updateFavoriteCount();
  if (sortSelect) sortSelect.disabled = favorites.length < 2;
  const card = [...results.children].find(c => c.dataset && c.dataset.id === id);
  if (!card) return;

  const active = favIds.has(id);
  if (state.view === "favorites" && !active) {
    const neighbour = card.nextElementSibling || card.previousElementSibling;
    card.remove();
    if (!favorites.length) {
      render();
      favoritesTab.focus();
    } else {
      updateStatus();
      (neighbour?.querySelector("[data-action='fav']") || favoritesTab).focus();
    }
    return;
  }
  applyFavState(card.querySelector("[data-action='fav']"), active);
}

function syncAllFavoriteButtons() {
  for (const card of results.children) {
    const btn = card.querySelector?.("[data-action='fav']");
    if (btn) applyFavState(btn, favIds.has(card.dataset.id));
  }
}

results.addEventListener("click", e => {
  const btn = e.target.closest("[data-action='fav']");
  if (!btn) return;
  const card = btn.closest(".tile");
  const movie = card && findMovie(card.dataset.id);
  if (movie) toggleFavorite(movie);
});

sortSelect.addEventListener("change", () => {
  sortMode = SORT_MODES.includes(sortSelect.value) ? sortSelect.value : "added";
  storage.write(SORT_KEY, sortMode);
  render();
});

exportBtn.addEventListener("click", () => {
  if (!favorites.length) {
    setStatus("В избранном пока нечего экспортировать.", true);
    return;
  }
  const blob = new Blob(
    [JSON.stringify({ app: "kinopoisk-ws", version: 2, favorites }, null, 2)],
    { type: "application/json" }
  );
  const url = URL.createObjectURL(blob);
  const a = h("a");
  a.href = url;
  a.download = "kinopoisk-ws-favorites.json";
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  setStatus(`Экспортировано фильмов: ${favorites.length}`);
});

importBtn.addEventListener("click", () => importFile.click());

importFile.addEventListener("change", async () => {
  const file = importFile.files?.[0];
  importFile.value = "";
  if (!file) return;

  if (file.size > MAX_IMPORT_BYTES) {
    setStatus("Файл слишком большой для избранного.", true);
    return;
  }

  let data;
  try {
    data = JSON.parse(await file.text());
  } catch {
    setStatus("Не удалось прочитать файл. Нужен JSON, сохранённый через «Экспорт».", true);
    return;
  }

  const list = Array.isArray(data) ? data : data?.favorites;
  if (!Array.isArray(list)) {
    setStatus("В файле не нашлось списка избранного.", true);
    return;
  }

  const seen = new Set(favIds);
  const incoming = [];
  for (const item of list.slice(0, MAX_FAVORITES)) {
    const m = normalize(item);
    if (!m || seen.has(m.id)) continue;
    seen.add(m.id);
    incoming.push(m);
  }
  if (!incoming.length) {
    setStatus("Новых фильмов в файле нет: все уже в избранном.");
    return;
  }

  const prev = { favorites, favIds };
  favorites = [...incoming, ...favorites].slice(0, MAX_FAVORITES);
  favIds = new Set(favorites.map(m => m.id));
  if (!saveFavorites()) {
    ({ favorites, favIds } = prev);
    setStatus("Не удалось сохранить: в хранилище браузера не хватает места.", true);
    return;
  }

  updateFavoriteCount();
  render();
  setStatus(`Добавлено из файла: ${incoming.length}`);
});

/* ===== Запросы к API ===== */
async function fetchPage(q, page, signal) {
  const key = `${q.toLowerCase()}|${page}`;
  if (pageCache.has(key)) return pageCache.get(key);

  const url = new URL("/api/search", location.origin);
  url.searchParams.set("query", q);
  url.searchParams.set("page", String(page));
  url.searchParams.set("limit", String(PAGE_SIZE));

  let response;
  try {
    response = await fetch(url, { signal });
  } catch (e) {
    if (e.name === "AbortError") throw e;
    throw new Error(navigator.onLine
      ? "Не удалось связаться с сервером. Попробуй ещё раз."
      : "Нет соединения с интернетом.");
  }

  if (!response.ok) {
    let detail = "";
    try { detail = (await response.json()).error || ""; } catch { /* тело не JSON */ }
    if (response.status === 429) throw new Error("Превышен лимит запросов API. Попробуй чуть позже.");
    throw new Error(detail ? `Ошибка сервера: ${detail}` : `Ошибка сервера: HTTP ${response.status}`);
  }

  let data;
  try {
    data = await response.json();
  } catch {
    throw new Error("Сервер вернул некорректный ответ.");
  }

  const isArray = Array.isArray(data);
  const docs = isArray ? data : (data.docs ?? data.results ?? []);
  const items = docs.map(normalize).filter(Boolean);
  const total = isArray ? items.length : (Number(data.total) || items.length);
  const pages = isArray ? 1 : (Number(data.pages) || Math.ceil(total / PAGE_SIZE) || 1);

  const entry = { items, pages, total };
  pageCache.set(key, entry);
  if (pageCache.size > CACHE_LIMIT) pageCache.delete(pageCache.keys().next().value);
  return entry;
}

async function searchMovies() {
  const q = searchInput.value.trim();
  showView("search");

  if (state.controller) state.controller.abort();

  if (!q) {
    Object.assign(state, {
      controller: null, loading: false, query: "", items: [],
      page: 0, pages: 0, total: 0, error: "Введи название фильма или сериала."
    });
    render();
    searchInput.focus();
    return;
  }

  const controller = new AbortController();
  Object.assign(state, {
    controller, loading: true, query: q, items: [],
    page: 0, pages: 0, total: 0, error: ""
  });
  render();

  try {
    const data = await fetchPage(q, 1, controller.signal);
    if (controller !== state.controller) return;
    state.items = [...data.items];
    state.page = 1;
    state.pages = data.pages;
    state.total = data.total;
    rememberQuery(q);
  } catch (e) {
    if (controller.signal.aborted || controller !== state.controller) return;
    state.error = e.message || "Не удалось выполнить поиск.";
  }

  if (controller !== state.controller) return;
  state.loading = false;
  state.controller = null;
  render();
}

async function loadMore() {
  if (state.loading || state.view !== "search" || state.page >= state.pages) return;

  const controller = new AbortController();
  const nextPage = state.page + 1;
  state.controller = controller;
  state.loading = true;
  state.error = "";
  updateMoreControls();

  try {
    const data = await fetchPage(state.query, nextPage, controller.signal);
    if (controller !== state.controller) return;
    const known = new Set(state.items.map(m => m.id));
    const fresh = data.items.filter(m => !known.has(m.id));
    state.items.push(...fresh);
    state.page = nextPage;
    state.pages = data.pages;
    state.total = data.total;
    if (state.view === "search") results.append(...fresh.map(m => createCard(m)));
  } catch (e) {
    if (controller.signal.aborted || controller !== state.controller) return;
    state.error = e.message || "Не удалось загрузить продолжение.";
  }

  if (controller !== state.controller) return;
  state.loading = false;
  state.controller = null;
  updateMoreControls();
}

/* ===== События интерфейса ===== */
searchForm.addEventListener("submit", e => {
  e.preventDefault();
  searchMovies();
});

searchInput.addEventListener("input", () => {
  clearBtn.hidden = !searchInput.value;
  renderRecent();
});

clearBtn.addEventListener("click", () => {
  searchInput.value = "";
  clearBtn.hidden = true;
  renderRecent();
  searchInput.focus();
});

recentClear.addEventListener("click", () => {
  recent = [];
  storage.write(RECENT_KEY, recent);
  renderRecent();
});

searchTab.addEventListener("click", () => {
  if (state.view === "search") return;
  showView("search");
  render();
});

favoritesTab.addEventListener("click", () => {
  if (state.view === "favorites") return;
  showView("favorites");
  render();
});

tabsEl.addEventListener("keydown", e => {
  if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
  const next = state.view === "search" ? favoritesTab : searchTab;
  next.focus();
  next.click();
});

moreBtn.addEventListener("click", loadMore);

// Избранное изменили в другой вкладке браузера
window.addEventListener("storage", e => {
  if (e.key !== FAVORITES_KEY) return;
  loadFavorites();
  updateFavoriteCount();
  if (state.view === "favorites") render();
  else syncAllFavoriteButtons();
});

/* ===== Конвертер ссылок ===== */
const KP_HOST = /(^|\.)kinopoisk\.ru$/i;
const KP_PATH = /\/(?:film|series|movie)\/(\d+)/;

function convertUrl(input) {
  let value = input.trim();
  if (!value) throw new Error("Вставь ссылку на фильм с kinopoisk.ru");
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) value = "https://" + value;

  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error("Это не похоже на ссылку. Вставь адрес целиком.");
  }
  if (!/^https?:$/.test(url.protocol) || !KP_HOST.test(url.hostname)) {
    throw new Error("Нужна ссылка на kinopoisk.ru");
  }
  const match = url.pathname.match(KP_PATH);
  if (!match) {
    throw new Error("В ссылке нет номера фильма. Она должна выглядеть так: kinopoisk.ru/film/123456/");
  }
  return wsUrl(match[1]);
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch { /* пробуем запасной вариант */ }
  try {
    const area = document.createElement("textarea");
    area.value = text;
    area.setAttribute("readonly", "");
    area.style.cssText = "position:fixed;opacity:0;top:0;left:0";
    document.body.append(area);
    area.select();
    const ok = document.execCommand("copy");
    area.remove();
    return ok;
  } catch {
    return false;
  }
}

convertForm.addEventListener("submit", e => {
  e.preventDefault();
  directResult.replaceChildren();
  directResult.classList.remove("error");

  try {
    const link = convertUrl(urlInput.value);

    const text = h("div", null, link);
    const actions = h("div", "result-actions");

    const open = h("a", "btn btn-primary", "Открыть");
    open.href = link;
    open.target = "_blank";
    open.rel = "noopener noreferrer";

    const copy = h("button", "btn btn-secondary", "Копировать");
    copy.type = "button";
    copy.addEventListener("click", async () => {
      const ok = await copyText(link);
      copy.textContent = ok ? "Скопировано" : "Не удалось скопировать";
      setTimeout(() => { copy.textContent = "Копировать"; }, 1600);
    });

    actions.append(open, copy);
    directResult.append(text, actions);
  } catch (err) {
    directResult.classList.add("error");
    directResult.textContent = err.message || "Некорректная ссылка.";
  }
  directResult.hidden = false;
});

/* ===== Установка PWA ===== */
const isStandalone = matchMedia("(display-mode: standalone)").matches || navigator.standalone === true;
const isIOS = /iphone|ipad|ipod/i.test(navigator.userAgent) ||
  (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);

let deferredPrompt = null;

window.addEventListener("beforeinstallprompt", e => {
  e.preventDefault();
  deferredPrompt = e;
  installBtn.hidden = false;
});

installBtn.addEventListener("click", async () => {
  if (!deferredPrompt) return;
  deferredPrompt.prompt();
  await deferredPrompt.userChoice;
  deferredPrompt = null;
  installBtn.hidden = true;
});

window.addEventListener("appinstalled", () => {
  installBtn.hidden = true;
  iosHint.hidden = true;
});

// В iOS нет beforeinstallprompt, поэтому показываем подсказку
if (isIOS && !isStandalone && !storage.read(IOS_HINT_KEY, false)) {
  iosHint.hidden = false;
}
$("iosHintClose").addEventListener("click", () => {
  iosHint.hidden = true;
  storage.write(IOS_HINT_KEY, true);
});

/* ===== Service Worker ===== */
if ("serviceWorker" in navigator) {
  const hadController = Boolean(navigator.serviceWorker.controller);
  let reloading = false;

  // Новая версия воркера активировалась: перезагружаем страницу, чтобы взять свежий код
  navigator.serviceWorker.addEventListener("controllerchange", () => {
    if (!hadController || reloading) return;
    reloading = true;
    location.reload();
  });

  window.addEventListener("load", () => {
    navigator.serviceWorker
      .register("./sw.js", { updateViaCache: "none" })
      .then(registration => registration.update())
      .catch(console.error);
  });
}

/* ===== Старт ===== */
loadFavorites();
loadRecent();
sortMode = loadSort();
sortSelect.value = sortMode;
updateFavoriteCount();
showView("search");
render();
