if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('./sw.js').catch(console.error);
}

// Полный список языков с поддержкой моделей Mozilla / Bergamot
const LANGUAGES = [
  { code: 'ru', name: 'Русский' },
  { code: 'en', name: 'Английский' },
  { code: 'de', name: 'Немецкий' },
  { code: 'fr', name: 'Французский' },
  { code: 'es', name: 'Испанский' },
  { code: 'it', name: 'Итальянский' },
  { code: 'pt', name: 'Португальский' },
  { code: 'zh', name: 'Китайский' },
  { code: 'ja', name: 'Японский' },
  { code: 'ko', name: 'Корейский' },
  { code: 'ar', name: 'Арабский' },
  { code: 'tr', name: 'Турецкий' },
  { code: 'pl', name: 'Польский' },
  { code: 'uk', name: 'Украинский' },
  { code: 'cs', name: 'Чешский' },
  { code: 'nl', name: 'Нидерландский' },
  { code: 'sv', name: 'Шведский' },
  { code: 'fi', name: 'Финский' },
  { code: 'no', name: 'Норвежский' },
  { code: 'da', name: 'Датский' },
  { code: 'el', name: 'Греческий' },
  { code: 'he', name: 'Иврит' },
  { code: 'hi', name: 'Хинди' },
  { code: 'vi', name: 'Вьетнамский' },
  { code: 'id', name: 'Индонезийский' },
  { code: 'bg', name: 'Болгарский' },
  { code: 'ro', name: 'Румынский' },
  { code: 'hu', name: 'Венгерский' },
  { code: 'sr', name: 'Сербский' },
  { code: 'hr', name: 'Хорватский' },
  { code: 'sk', name: 'Словацкий' },
  { code: 'sl', name: 'Словенский' },
  { code: 'lt', name: 'Литовский' },
  { code: 'lv', name: 'Латышский' },
  { code: 'et', name: 'Эстонский' },
  { code: 'ca', name: 'Каталанский' },
  { code: 'fa', name: 'Персидский' }
];

// Прямые пары в репозитории Bergamot (все языки в паре с 'en' + редкие прямые пары)
const DIRECT_BERGAMOT_PAIRS = new Set([
  'es-pt', 'pt-es',
  ...LANGUAGES.filter((l) => l.code !== 'en').flatMap((l) => [`${l.code}-en`, `en-${l.code}`])
]);

const srcLangSelect = document.getElementById('src-lang');
const tgtLangSelect = document.getElementById('tgt-lang');
const swapBtn = document.getElementById('swap-btn');
const engineModeSelect = document.getElementById('engine-mode');
const downloadBtn = document.getElementById('download-btn');
const translateBtn = document.getElementById('translate-btn');
const stopBtn = document.getElementById('stop-btn');
const inputText = document.getElementById('input-text');
const outputDiv = document.getElementById('output');
const statusDiv = document.getElementById('status');
const routeInfo = document.getElementById('route-info');

// Заполнение выпадающих списков
function populateSelects() {
  for (const lang of LANGUAGES) {
    srcLangSelect.add(new Option(`${lang.name} (${lang.code})`, lang.code));
    tgtLangSelect.add(new Option(`${lang.name} (${lang.code})`, lang.code));
  }
  srcLangSelect.value = 'ru';
  tgtLangSelect.value = 'fr'; // По умолчанию ставим ru -> fr для демонстрации моста
}
populateSelects();

// --- Клиент Bergamot Web Worker ---
class BergamotClient {
  constructor() {
    this.worker = null;
    this.pending = new Map();
    this.msgId = 0;
  }

  _ensureWorker() {
    if (this.worker) return;
    this.worker = new Worker('./bergamot.wrapper.js');
    this.worker.onmessage = (e) => {
      const { id, type, pair, file, percent, result, error } = e.data;
      if (type === 'progress') {
        statusDiv.textContent = `Скачивание модели [${pair}] (${file}): ${percent}%`;
        return;
      }
      const req = this.pending.get(id);
      if (!req) return;
      this.pending.delete(id);
      if (error) req.reject(new Error(error));
      else req.resolve(result);
    };
  }

  _call(type, payload) {
    this._ensureWorker();
    return new Promise((resolve, reject) => {
      const id = ++this.msgId;
      this.pending.set(id, { resolve, reject });
      this.worker.postMessage({ id, type, ...payload });
    });
  }

  loadModel(from, to) {
    return this._call('loadModel', { from, to });
  }

  translateSentences(from, to, texts) {
    return this._call('translate', { from, to, texts });
  }
}

const bergamot = new BergamotClient();
const nativeSessions = {};
let activeAbortController = null;

async function isNativePairAvailable(src, tgt) {
  if (!('Translator' in self)) return false;
  try {
    const status = await Translator.availability({ sourceLanguage: src, targetLanguage: tgt });
    return status !== 'unavailable';
  } catch {
    return false;
  }
}

/**
 * Построение маршрута перевода:
 * Возвращает массив шагов, например:
 * - прямой: [{ from: 'ru', to: 'en' }]
 * - через мост: [{ from: 'ru', to: 'en' }, { from: 'en', to: 'fr' }]
 */
async function buildTranslationPlan(src, tgt) {
  if (src === tgt) return { engine: 'same', steps: [] };

  const mode = engineModeSelect.value;

  // 1. Проверяем нативный API браузера
  if (mode === 'native' || mode === 'auto') {
    if (await isNativePairAvailable(src, tgt)) {
      return { engine: 'native', steps: [{ from: src, to: tgt }] };
    }
    // Проверяем мост через английский в нативном API
    if (src !== 'en' && tgt !== 'en' &&
        (await isNativePairAvailable(src, 'en')) &&
        (await isNativePairAvailable('en', tgt))) {
      return { engine: 'native', steps: [{ from: src, to: 'en' }, { from: 'en', to: tgt }] };
    }
    if (mode === 'native') {
      throw new Error(`Встроенный API браузера не поддерживает пару ${src} → ${tgt}`);
    }
  }

  // 2. Маршрут для Bergamot WASM
  const directKey = `${src}-${tgt}`;
  if (DIRECT_BERGAMOT_PAIRS.has(directKey)) {
    return { engine: 'bergamot', steps: [{ from: src, to: tgt }] };
  }

  // Собираем мост через английский (src -> en -> tgt)
  if (src !== 'en' && tgt !== 'en' &&
      DIRECT_BERGAMOT_PAIRS.has(`${src}-en`) &&
      DIRECT_BERGAMOT_PAIRS.has(`en-${tgt}`)) {
    return {
      engine: 'bergamot',
      steps: [
        { from: src, to: 'en' },
        { from: 'en', to: tgt }
      ]
    };
  }

  throw new Error(`Нет доступных моделей для построения маршрута ${src} → ${tgt}`);
}

// Обновление плашки с маршрутом при смене языков
async function updateRoutePreview() {
  const src = srcLangSelect.value;
  const tgt = tgtLangSelect.value;

  if (src === tgt) {
    routeInfo.textContent = 'Маршрут: исходный и целевой языки совпадают';
    return;
  }

  try {
    const plan = await buildTranslationPlan(src, tgt);
    const engineLabel = plan.engine === 'native' ? 'Встроенный API' : 'Bergamot WASM';
    const pathStr = plan.steps.length === 1
      ? `${src} → ${tgt} (прямой)`
      : `${src} → en → ${tgt} (через английский мост)`;
    routeInfo.textContent = `Маршрут: ${pathStr} | Движок: ${engineLabel}`;
  } catch (e) {
    routeInfo.textContent = `Маршрут недоступен: ${e.message}`;
  }
}

srcLangSelect.addEventListener('change', updateRoutePreview);
tgtLangSelect.addEventListener('change', updateRoutePreview);
engineModeSelect.addEventListener('change', updateRoutePreview);

swapBtn.addEventListener('click', () => {
  const temp = srcLangSelect.value;
  srcLangSelect.value = tgtLangSelect.value;
  tgtLangSelect.value = temp;
  updateRoutePreview();
});

updateRoutePreview();

// Разбивка длинного текста на абзацы и предложения
function parseTextBlocks(text, srcLang) {
  const segmenter = new Intl.Segmenter(srcLang, { granularity: 'sentence' });
  const parts = text.split(/(\r?\n+)/);

  return parts.map((part) => {
    if (/^\r?\n+$/.test(part) || part.trim() === '') {
      return { isSeparator: true, text: part };
    }
    const sentences = Array.from(segmenter.segment(part), (s) => s.segment.trim()).filter(Boolean);
    return { isSeparator: false, sentences };
  });
}

// --- 1. Автоскачивание всех моделей маршрута (1 или 2 модели для моста) ---
downloadBtn.addEventListener('click', async () => {
  const src = srcLangSelect.value;
  const tgt = tgtLangSelect.value;
  if (src === tgt) return;

  downloadBtn.disabled = true;
  translateBtn.disabled = true;

  try {
    const plan = await buildTranslationPlan(src, tgt);

    for (let i = 0; i < plan.steps.length; i++) {
      const step = plan.steps[i];
      const stepLabel = `Шаг ${i + 1}/${plan.steps.length} (${step.from} → ${step.to})`;

      if (plan.engine === 'native') {
        const key = `${step.from}-${step.to}`;
        nativeSessions[key] = await Translator.create({
          sourceLanguage: step.from,
          targetLanguage: step.to,
          monitor(m) {
            m.addEventListener('downloadprogress', (e) => {
              const pct = e.total ? Math.round((e.loaded / e.total) * 100) : Math.round(e.loaded * 100);
              statusDiv.textContent = `${stepLabel}: загрузка системного пакета ${pct}%`;
            });
          }
        });
      } else {
        statusDiv.textContent = `${stepLabel}: проверка и автозагрузка модели Bergamot...`;
        await bergamot.loadModel(step.from, step.to);
      }
    }

    statusDiv.textContent = `Готово! Все пакеты для маршрута (${plan.steps.map(s => `${s.from}→${s.to}`).join(', ')}) сохранены офлайн.`;
  } catch (err) {
    statusDiv.textContent = `Ошибка загрузки: ${err.message}`;
  } finally {
    downloadBtn.disabled = false;
    translateBtn.disabled = false;
  }
});

// Выполнение одного шага перевода для массива предложений
async function executeStep(engine, step, sentences, signal) {
  if (engine === 'native') {
    const key = `${step.from}-${step.to}`;
    if (!nativeSessions[key]) {
      nativeSessions[key] = await Translator.create({
        sourceLanguage: step.from,
        targetLanguage: step.to,
        signal
      });
    }
    const out = [];
    for (const sentence of sentences) {
      if (signal.aborted) break;
      out.push(await nativeSessions[key].translate(sentence, { signal }));
    }
    return out;
  } else {
    return await bergamot.translateSentences(step.from, step.to, sentences);
  }
}

// --- 2. Перевод длинных текстов (прямой или через мост) ---
translateBtn.addEventListener('click', async () => {
  const text = inputText.value;
  if (!text.trim()) return;

  const src = srcLangSelect.value;
  const tgt = tgtLangSelect.value;

  if (src === tgt) {
    outputDiv.textContent = text;
    return;
  }

  translateBtn.disabled = true;
  stopBtn.disabled = false;
  outputDiv.textContent = '';
  activeAbortController = new AbortController();
  const signal = activeAbortController.signal;

  try {
    const plan = await buildTranslationPlan(src, tgt);
    const blocks = parseTextBlocks(text, src);
    let completedText = '';

    for (const block of blocks) {
      if (signal.aborted) break;

      if (block.isSeparator) {
        completedText += block.text;
        outputDiv.textContent = completedText;
        continue;
      }

      // Прогоняем предложения абзаца через все шаги маршрута (например, ru -> en, затем en -> fr)
      let currentSentences = block.sentences;
      for (let sIdx = 0; sIdx < plan.steps.length; sIdx++) {
        if (signal.aborted) break;
        const step = plan.steps[sIdx];
        statusDiv.textContent = plan.steps.length > 1
          ? `Перевод через мост: шаг ${sIdx + 1}/${plan.steps.length} (${step.from} → ${step.to})...`
          : `Перевод (${step.from} → ${step.to})...`;

        currentSentences = await executeStep(plan.engine, step, currentSentences, signal);
      }

      const space = completedText && !completedText.endsWith('\n') ? ' ' : '';
      completedText += space + currentSentences.join(' ');
      outputDiv.textContent = completedText;
    }

    statusDiv.textContent = signal.aborted ? 'Перевод остановлен.' : 'Перевод завершён (100% офлайн).';
  } catch (err) {
    statusDiv.textContent = err.name === 'AbortError' ? 'Перевод остановлен.' : `Ошибка: ${err.message}`;
  } finally {
    translateBtn.disabled = false;
    stopBtn.disabled = true;
    activeAbortController = null;
  }
});

stopBtn.addEventListener('click', () => {
  if (activeAbortController) activeAbortController.abort();
});
